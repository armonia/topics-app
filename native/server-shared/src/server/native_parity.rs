//! `server/lib/native-parity.ts`: what the native runtime adds to a turn so it
//! matches the CLI: the user's rules, the skill listing, Claude Code's memory,
//! and the thinking and output parameters.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::Value;

use crate::api::{env_value, Env};
use crate::ports::{BoundedRun, SkillSources, ThinkingGenerations};
use crate::server::agent_profiles::{locale_key, utf16_order};
use crate::server::data_dir::node_join;
use crate::services::app_settings::{js_space, js_trim};

/// Past this, a rules file is an attachment.
const MAX_RULES_BYTES: u64 = 64 * 1024;
const MAX_DESCRIPTION_CHARS: usize = 180;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct UserRules {
    /// The file they come from, shown as the source.
    pub path: String,
    pub content: String,
}

fn read_lossy(file: &str) -> Option<String> {
    Some(String::from_utf8_lossy(&std::fs::read(file).ok()?).into_owned())
}

fn read_small(file: &str) -> Option<String> {
    (std::fs::metadata(file).ok()?.len() <= MAX_RULES_BYTES).then(|| read_lossy(file)).flatten()
}

/// `path.resolve(dirname(file), p)`.
fn beside(file: &str, p: &str) -> String {
    let dir = Path::new(file).parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default();
    let path = if Path::new(p).is_absolute() { node_join(&[p]) } else { node_join(&[&dir, p]) };
    if path.len() > 1 {
        path.trim_end_matches('/').to_string()
    } else {
        path
    }
}

/// `CLAUDE.md` with one pass of `@path` imports expanded.
fn read_claude_md(file: &str, home: &str) -> Option<String> {
    let raw = read_small(file)?;
    let line_end = ['\n', '\r', '\u{2028}', '\u{2029}'];
    let mut out = String::with_capacity(raw.len());
    for part in raw.split_inclusive(line_end) {
        let line = part.trim_end_matches(line_end);
        let import = line.strip_prefix('@').filter(|p| !p.is_empty() && !p.contains(js_space)).and_then(|p| {
            let abs = match p.strip_prefix("~/") {
                Some(rest) => node_join(&[home, rest]),
                None => beside(file, p),
            };
            read_small(&abs)
        });
        match import {
            Some(text) => {
                out.push_str(&text);
                out.push_str(&part[line.len()..]);
            }
            None => out.push_str(part),
        }
    }
    Some(out)
}

/// The user's global rules: the generated hub, else `~/.claude/CLAUDE.md`.
pub fn read_user_rules_source(home: &str) -> Option<UserRules> {
    let hub = node_join(&[home, ".agents", "AGENTS.md"]);
    if let Some(content) = read_small(&hub).filter(|c| !js_trim(c).is_empty()) {
        return Some(UserRules { path: hub, content });
    }
    let file = node_join(&[home, ".claude", "CLAUDE.md"]);
    let content = read_claude_md(&file, home)?;
    Some(UserRules { path: file, content })
}

fn auto_memory_disabled(env: &Env) -> bool {
    env.get("CLAUDE_CODE_DISABLE_AUTO_MEMORY").is_some_and(|v| matches!(v.to_lowercase().as_str(), "1" | "true"))
}

/// The folder a native turn runs in.
pub fn native_working_dir(topic_cwd: Option<&str>, env: &Env, home: &str) -> String {
    topic_cwd.filter(|c| !c.is_empty()).or_else(|| env_value(env, "TOPICS_WORKSPACE")).unwrap_or(home).to_string()
}

/// Claude Code truncates the index it injects past these.
pub const MEMORY_INDEX_MAX_LINES: usize = 200;
pub const MEMORY_INDEX_MAX_CHARS: usize = 25_000;

/// How long an answer about a folder's git root stands.
pub const GIT_ROOT_TTL_MS: u64 = 5 * 60_000;
const GIT_ROOTS_MAX: usize = 500;

struct GitRoot {
    root: String,
    checked_at: Instant,
    asking: bool,
}

#[derive(Default)]
struct GitRoots {
    known: HashMap<String, GitRoot>,
    order: VecDeque<String>,
}

static ROOTS: LazyLock<Arc<Mutex<GitRoots>>> = LazyLock::new(Arc::default);

fn roots(of: &Mutex<GitRoots>) -> MutexGuard<'_, GitRoots> {
    of.lock().unwrap_or_else(|e| e.into_inner())
}

/// The exit code (`None`: no answer) and stdout of `git rev-parse` within 1 s.
fn rev_parse(cwd: &str) -> (Option<i32>, String) {
    let child = Command::new("git")
        .args(["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();
    let Ok(mut child) = child else { return (None, String::new()) };
    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(2)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return (None, String::new());
            }
        }
    }
    match child.wait_with_output() {
        Ok(out) => (out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned()),
        Err(_) => (None, String::new()),
    }
}

fn root_from_common_dir(cwd: &str, status: Option<i32>, stdout: &str) -> String {
    let common = if status == Some(0) { js_trim(stdout) } else { "" };
    match common.strip_suffix("/.git") {
        Some(root) if !root.is_empty() => root.to_string(),
        Some(_) => "/".into(),
        None => cwd.to_string(),
    }
}

/// The git root of a folder, remembered; a stale answer is returned at once and
/// asked again behind it.
fn git_root_of(cwd: &str) -> String {
    {
        let mut all = roots(&ROOTS);
        if let Some(entry) = all.known.get_mut(cwd) {
            if entry.checked_at.elapsed() >= Duration::from_millis(GIT_ROOT_TTL_MS) && !entry.asking {
                entry.asking = true;
                let (shared, cwd) = (ROOTS.clone(), cwd.to_string());
                std::thread::spawn(move || {
                    let started = Instant::now();
                    let (status, stdout) = rev_parse(&cwd);
                    let mut all = roots(&shared);
                    let Some(entry) = all.known.get_mut(&cwd) else { return };
                    entry.asking = false;
                    // No answer is not "not a repo": the last one stands.
                    if status.is_some() {
                        entry.root = root_from_common_dir(&cwd, status, &stdout);
                        entry.checked_at = started;
                    }
                });
            }
            return entry.root.clone();
        }
    }
    let (status, stdout) = rev_parse(cwd);
    let root = root_from_common_dir(cwd, status, &stdout);
    let mut all = roots(&ROOTS);
    if all.known.len() >= GIT_ROOTS_MAX {
        if let Some(oldest) = all.order.pop_front() {
            all.known.remove(&oldest);
        }
    }
    all.order.push_back(cwd.to_string());
    all.known.insert(cwd.to_string(), GitRoot { root: root.clone(), checked_at: Instant::now(), asking: false });
    root
}

/// Where Claude Code keeps the auto-memory for `cwd`.
pub fn claude_memory_dir(cwd: &str, home: &str) -> String {
    let project: String = git_root_of(cwd).chars().map(|c| if matches!(c, '/' | '.') { '-' } else { c }).collect();
    node_join(&[home, ".claude", "projects", &project, "memory"])
}

/// At most `max` UTF-16 units; a character cut in half becomes U+FFFD.
fn slice_utf16(text: &str, max: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(max).collect();
    String::from_utf16_lossy(&units)
}

/// The memory index Claude Code injects in a session started in `cwd`.
pub fn read_claude_memory_index(cwd: &str, home: &str, env: &Env) -> Option<UserRules> {
    if auto_memory_disabled(env) {
        return None;
    }
    let path = node_join(&[&claude_memory_dir(cwd, home), "MEMORY.md"]);
    let raw = read_small(&path).filter(|r| !js_trim(r).is_empty())?;
    let head = raw.split('\n').take(MEMORY_INDEX_MAX_LINES).collect::<Vec<_>>().join("\n");
    Some(UserRules { path, content: slice_utf16(&head, MEMORY_INDEX_MAX_CHARS) })
}

/// The server's PATH comes from launchd: the user's bin folders are looked in too.
fn find_on_path(name: &str, home: &str, env: &Env) -> Option<String> {
    let path = env.get("PATH").map(String::as_str).unwrap_or("");
    let own = [node_join(&[home, "bin"]), node_join(&[home, ".local", "bin"])];
    path.split(':')
        .map(str::to_string)
        .chain(own)
        .filter(|d| !d.is_empty())
        .map(|d| node_join(&[&d, name]))
        .find(|f| std::fs::metadata(f).is_ok_and(|m| m.is_file()))
}

/// The cards `memrecall` answers for `prompt`; `None` on any failure.
pub fn recall_memory_context(run: &dyn BoundedRun, prompt: &str, cwd: &str, home: &str, env: &Env) -> Option<String> {
    if auto_memory_disabled(env) {
        return None;
    }
    let bin = find_on_path("memrecall", home, env)?;
    let stdin = topics_server_core::js::stringify(&serde_json::json!({ "prompt": prompt, "cwd": cwd }));
    let found = run.run_bounded(&[&bin, "--hook"], Some(&stdin), 3000, Some(500)).ok()?;
    if found.exit_code != Some(0) || js_trim(&found.stdout).is_empty() {
        return None;
    }
    let answer: Value = serde_json::from_str(&found.stdout).ok()?;
    let context = answer.get("hookSpecificOutput")?.get("additionalContext")?.as_str()?;
    (!js_trim(context).is_empty()).then(|| context.to_string())
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct SkillEntry {
    pub name: String,
    pub description: String,
}

static DESCRIPTION: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new("description:[ \t]*([^\n\r\u{2028}\u{2029}]*)").ok());

/// The description of the frontmatter, even when it is a YAML block.
pub fn description_from_front_matter(head: &str) -> String {
    let Some(regex) = DESCRIPTION.as_ref() else { return String::new() };
    let line_start = |at: usize| head[..at].chars().next_back().is_none_or(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'));
    let Some(found) = regex.captures_iter(head).find(|c| c.get(0).is_some_and(|m| line_start(m.start()))) else { return String::new() };
    let (Some(whole), Some(value)) = (found.get(0), found.get(1)) else { return String::new() };
    let first = js_trim(value.as_str());
    if !matches!(first, "" | "|" | ">" | "|-" | ">-") {
        let first = first.strip_prefix(['"', '\'']).unwrap_or(first);
        return first.strip_suffix(['"', '\'']).unwrap_or(first).to_string();
    }
    let mut lines: Vec<&str> = Vec::new();
    for line in head[whole.end()..].split('\n').skip(1) {
        if js_trim(line).is_empty() {
            if !lines.is_empty() {
                break;
            }
            continue;
        }
        if !line.starts_with(js_space) {
            break;
        }
        lines.push(js_trim(line));
    }
    lines.join(" ")
}

/// Name and description of every installed skill that is not switched off.
pub fn list_skills(sources: &dyn SkillSources, home: &str, cwd: &str) -> Vec<SkillEntry> {
    let off = sources.disabled_skill_names(home, cwd);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for dir in sources.skill_dirs(home) {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut names: Vec<String> = entries.filter_map(|e| Some(e.ok()?.file_name().to_string_lossy().into_owned())).collect();
        names.sort_by(|a, b| utf16_order(a, b));
        for name in names {
            if seen.contains(&name) || off.contains(&name) {
                continue;
            }
            let file = node_join(&[&dir, &name, "SKILL.md"]);
            if !Path::new(&file).exists() {
                continue;
            }
            seen.insert(name.clone());
            let mut description = read_lossy(&file).map(|t| description_from_front_matter(&slice_utf16(&t, 8192))).unwrap_or_default();
            if description.encode_utf16().count() > MAX_DESCRIPTION_CHARS {
                description = slice_utf16(&description, MAX_DESCRIPTION_CHARS) + "…";
            }
            out.push(SkillEntry { name, description });
        }
    }
    out.sort_by_cached_key(|s| locale_key(&s.name));
    out
}

/// The system block that presents the listing; empty without skills.
pub fn skills_block(sources: &dyn SkillSources, home: &str) -> String {
    let skills = list_skills(sources, home, home);
    if skills.is_empty() {
        return String::new();
    }
    // The Italian text is what the model is sent today.
    let mut lines: Vec<String> = [
        "## Skill disponibili",
        "",
        "Procedure già scritte per compiti ricorrenti. Quando il compito corrisponde a una",
        "di queste, chiama il tool `skill` con il suo nome PRIMA di improvvisare: quello che",
        "torna sono le istruzioni da seguire al posto del tuo approccio di default.",
        "Se l'utente scrive `/<nome>`, è una richiesta esplicita di invocarla.",
        "",
    ]
    .map(str::to_string)
    .to_vec();
    lines.extend(skills.iter().map(|s| {
        let tail = if s.description.is_empty() { String::new() } else { format!(": {}", s.description) };
        format!("- {}{tail}", s.name)
    }));
    lines.join("\n")
}

/// Token budgets of the models that take a fixed one.
pub const THINKING_BUDGET: &[(&str, u64)] = &[("low", 0), ("medium", 4_000), ("high", 10_000), ("xhigh", 24_000), ("max", 32_000)];

fn tier_of(effort: Option<&str>) -> String {
    js_trim(effort.unwrap_or("")).to_lowercase()
}

pub fn thinking_budget_for(effort: Option<&str>) -> u64 {
    let tier = tier_of(effort);
    THINKING_BUDGET.iter().find(|(t, _)| *t == tier).map_or(0, |(_, n)| *n)
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct ThinkingConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_config: Option<Value>,
    /// The floor for `max_tokens`.
    #[serde(rename = "minMaxTokens")]
    pub min_max_tokens: u64,
}

pub fn thinking_config_for(models: &dyn ThinkingGenerations, model: &str, effort: Option<&str>) -> ThinkingConfig {
    let tier = tier_of(effort);
    let generation = models.thinking_generation_of(model);
    if generation == "legacy" {
        let budget = thinking_budget_for(Some(&tier));
        let thinking = (budget > 0).then(|| serde_json::json!({ "type": "enabled", "budget_tokens": budget }));
        return ThinkingConfig { thinking, output_config: None, min_max_tokens: if budget > 0 { budget + 4096 } else { 0 } };
    }
    // `summarized` so the reasoning is streamed.
    let output_config = THINKING_BUDGET.iter().any(|(t, _)| *t == tier).then(|| {
        let effort = if generation == "adaptive-4-6" && tier == "xhigh" { "high" } else { tier.as_str() };
        serde_json::json!({ "effort": effort })
    });
    ThinkingConfig { thinking: Some(serde_json::json!({ "type": "adaptive", "display": "summarized" })), output_config, min_max_tokens: 0 }
}

pub const DEFAULT_MAX_TOKENS: u64 = 64_000;
const MIN_MAX_TOKENS: f64 = 1_024.0;
const MAX_MAX_TOKENS: u64 = 128_000;

/// `bare` without a final `-YYYYMMDD`.
fn undated(bare: &str) -> &str {
    let cut = bare.len().saturating_sub(9);
    match bare.as_bytes().get(cut..) {
        Some([b'-', digits @ ..]) if digits.len() == 8 && digits.iter().all(u8::is_ascii_digit) => &bare[..cut],
        _ => bare,
    }
}

/// Max output of the synchronous Messages API.
pub fn model_max_output_tokens(model: &str) -> u64 {
    let mut bare = js_trim(model).to_lowercase();
    // `\[[^\]]*\]$`.
    if bare.ends_with(']') {
        let inside = &bare[..bare.len() - 1];
        let from = inside.rfind(']').map_or(0, |at| at + 1);
        if let Some(open) = inside[from..].find('[') {
            bare.truncate(from + open);
        }
    }
    let four_five = ["opus-4-5", "sonnet-4-5", "haiku-4-5"]
        .iter()
        .any(|n| bare.match_indices(n).any(|(at, _)| !bare[at + n.len()..].starts_with(|c: char| c.is_ascii_digit())));
    let base = undated(&bare);
    if four_five || base.ends_with("sonnet-4") || base.ends_with("sonnet-4-0") || bare.contains("3-7-sonnet") {
        64_000
    } else if ["opus-4", "opus-4-0", "opus-4-1"].iter().any(|n| base.ends_with(n)) {
        32_000
    } else if bare.contains("3-5-haiku") {
        8_192
    } else {
        MAX_MAX_TOKENS
    }
}

/// A user-set cap, kept inside what the API accepts.
pub fn clamp_max_tokens(n: Option<f64>) -> u64 {
    match n {
        Some(n) if n.is_finite() && n > 0.0 => n.floor().clamp(MIN_MAX_TOKENS, MAX_MAX_TOKENS as f64) as u64,
        _ => DEFAULT_MAX_TOKENS,
    }
}
