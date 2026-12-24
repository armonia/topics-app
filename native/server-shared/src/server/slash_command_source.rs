//! `server/lib/slash-command-source.ts`: where a slash command is written, what
//! is inside it, and the lists the engines report. The name comes from the
//! client: it is admitted only if plain, and the resolved file must land inside
//! a known folder.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use topics_server_core::paths;

use crate::ports::CliCommandReader;
use crate::shared::views_util::{utf16_head, utf16_len};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SlashCommandKind {
    Command,
    Skill,
}

#[derive(Debug, Clone, Serialize)]
pub struct SlashCommandSource {
    pub name: String,
    pub kind: SlashCommandKind,
    /// The file the body comes from.
    pub path: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SlashCommandFile {
    pub name: String,
    pub file: String,
    pub kind: SlashCommandKind,
}

pub fn is_valid_slash_command_name(name: &str) -> bool {
    let mut chars = name.chars();
    name.len() <= 128
        && chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '-'))
}

/// `path.join` of node: relative parts stay relative, and the text is normalized.
fn join(parts: &[&str]) -> String {
    let joined = parts.iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join("/");
    let absolute = joined.starts_with('/');
    let mut out: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." if out.last().is_some_and(|l| *l != "..") => {
                out.pop();
            }
            ".." if absolute => {}
            other => out.push(other),
        }
    }
    let text = out.join("/");
    match (absolute, text.is_empty()) {
        (true, _) => format!("/{text}"),
        (false, true) => ".".into(),
        (false, false) => text,
    }
}

fn exists(path: &str) -> bool {
    !path.is_empty() && PathBuf::from(path).exists()
}

/// The command folders, in order of precedence.
pub fn command_dirs(home: &str, cwd: &str) -> Vec<String> {
    vec![join(&[home, ".claude", "commands"]), join(&[cwd, ".claude", "commands"])]
}

/// The skill folders: the hub alone when present, the two older ones otherwise.
pub fn skill_dirs(home: &str) -> Vec<String> {
    let hub = join(&[home, ".agents", "skills"]);
    if exists(&hub) {
        return vec![hub];
    }
    vec![join(&[home, ".claude", "skills"]), join(&[home, "jarvis", "skills-marketplace", "skills"])]
}

fn real(path: &str) -> Option<String> {
    fs::canonicalize(path).ok().map(|p| p.to_string_lossy().into_owned())
}

/// A skill folder linked out of the root: the real file must be a `SKILL.md`
/// in a folder named as the skill.
fn linked_skill(file: &str, name: &str) -> bool {
    let Some(real) = fs::canonicalize(file).ok() else { return false };
    real.file_name().is_some_and(|f| f == "SKILL.md") && real.parent().and_then(|p| p.file_name()).is_some_and(|d| d == name)
}

/// Is the resolved path really inside one of the admitted roots?
fn contained(file: &str, roots: &[String]) -> bool {
    let Some(file) = real(file) else { return false };
    // Bun joins with "/", on Windows too: there only an exact match passes.
    roots.iter().filter_map(|r| real(r)).any(|root| file == root || file.starts_with(&format!("{}/", root.trim_end_matches('/'))))
}

/// The source of a command: commands before skills, each in folder order.
pub fn read_slash_command_source(name: &str, home: &str, cwd: &str, max_bytes: Option<usize>) -> Option<SlashCommandSource> {
    if !is_valid_slash_command_name(name) {
        return None;
    }
    let max = max_bytes.unwrap_or(256 * 1024);
    let commands = command_dirs(home, cwd);
    let skills = skill_dirs(home);
    let candidates = commands
        .iter()
        .map(|dir| (join(&[dir, &format!("{name}.md")]), SlashCommandKind::Command, &commands))
        .chain(skills.iter().map(|dir| (join(&[dir, name, "SKILL.md"]), SlashCommandKind::Skill, &skills)));
    for (file, kind, roots) in candidates {
        let file = paths::text(&paths::resolve(&file));
        if !exists(&file) || !(contained(&file, roots) || (kind == SlashCommandKind::Skill && linked_skill(&file, name))) {
            continue;
        }
        let Ok(bytes) = fs::read(&file) else { continue };
        let text = String::from_utf8_lossy(&bytes);
        // The limit counts characters, not bytes, despite its name.
        let body = if utf16_len(&text) > max { utf16_head(&text, max) } else { text.into_owned() };
        return Some(SlashCommandSource { name: name.to_string(), kind, path: file, body });
    }
    None
}

/// The skills switched off (`skillOverrides: { name: "off" }`), later files
/// winning. A set in Bun: here sorted.
pub fn disabled_skill_names(home: &str, cwd: &str) -> Vec<String> {
    let mut merged: Map<String, Value> = Map::new();
    let files = [
        join(&[home, ".claude", "settings.json"]),
        join(&[cwd, ".claude", "settings.json"]),
        join(&[cwd, ".claude", "settings.local.json"]),
    ];
    for file in files {
        let Ok(bytes) = fs::read(&file) else { continue };
        let Ok(settings) = serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)) else { continue };
        match settings.get("skillOverrides") {
            Some(Value::Object(map)) => merged.extend(map.clone()),
            Some(Value::Array(items)) => merged.extend(items.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone()))),
            _ => {}
        }
    }
    let mut off: Vec<String> = merged.into_iter().filter(|(_, v)| v.as_str() == Some("off")).map(|(k, _)| k).collect();
    off.sort();
    off
}

/// A command as an engine lists it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineCommand {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub argument_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builtin: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
}

/// Where a list came from: only the session's and the project's may be trusted whole.
#[derive(Debug, Clone, Serialize)]
pub struct EngineCommandList {
    pub commands: Vec<EngineCommand>,
    pub from: &'static str,
}

#[derive(Default)]
struct Recorded {
    cli_by_session: HashMap<String, HashSet<String>>,
    latest_cli: Option<HashSet<String>>,
    by_session: HashMap<String, Vec<EngineCommand>>,
    by_project: BTreeMap<(String, String), Vec<EngineCommand>>,
    by_provider: HashMap<String, Vec<EngineCommand>>,
}

/// In memory only, as in Bun: the first turns after a restart rebuild it.
static RECORDED: LazyLock<Mutex<Recorded>> = LazyLock::new(Mutex::default);

fn recorded() -> MutexGuard<'static, Recorded> {
    RECORDED.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Store an engine's list; a list without descriptions keeps the earlier ones.
pub fn record_engine_commands(session_key: &str, commands: &[EngineCommand], provider: &str, project_path: Option<&str>) {
    let valid: Vec<&EngineCommand> = commands.iter().filter(|c| is_valid_slash_command_name(&c.name)).collect();
    if valid.is_empty() {
        return;
    }
    let mut state = recorded();
    let before: HashMap<String, EngineCommand> =
        state.by_session.get(session_key).into_iter().flatten().map(|c| (c.name.clone(), c.clone())).collect();
    let merged: Vec<EngineCommand> = valid
        .into_iter()
        .map(|c| match before.get(&c.name) {
            Some(old) if c.description.as_deref().unwrap_or_default().is_empty() => EngineCommand {
                name: c.name.clone(),
                description: old.description.clone(),
                argument_hint: c.argument_hint.clone().or_else(|| old.argument_hint.clone()),
                builtin: c.builtin.or(old.builtin),
                aliases: c.aliases.clone().or_else(|| old.aliases.clone()),
            },
            _ => c.clone(),
        })
        .collect();
    state.by_session.insert(session_key.to_string(), merged.clone());
    if let Some(project) = project_path.filter(|p| !p.is_empty()) {
        state.by_project.insert((provider.to_string(), project.to_string()), merged.clone());
    }
    state.by_provider.insert(provider.to_string(), merged);
}

/// The list the menu shows for a chat: session, else project, else engine.
pub fn engine_commands_for(session_key: Option<&str>, provider: &str, project_path: Option<&str>) -> Option<EngineCommandList> {
    let state = recorded();
    if let Some(own) = session_key.filter(|k| !k.is_empty()).and_then(|k| state.by_session.get(k)) {
        return Some(EngineCommandList { commands: own.clone(), from: "session" });
    }
    let key = |p: &str| (provider.to_string(), p.to_string());
    if let Some(list) = project_path.filter(|p| !p.is_empty()).and_then(|p| state.by_project.get(&key(p))) {
        return Some(EngineCommandList { commands: list.clone(), from: "project" });
    }
    state.by_provider.get(provider).map(|list| EngineCommandList { commands: list.clone(), from: "engine" })
}

/// Store a Claude CLI line: the names of its `init` or `commands_changed`.
pub fn record_cli_slash_commands(reader: &dyn CliCommandReader, session_key: &str, line: &Value) {
    let Some(list) = reader.read_cli_command_list(line) else { return };
    let names: HashSet<String> = list.iter().map(|c| c.name.clone()).filter(|n| is_valid_slash_command_name(n)).collect();
    if names.is_empty() {
        return;
    }
    {
        let mut state = recorded();
        state.cli_by_session.insert(session_key.to_string(), names.clone());
        state.latest_cli = Some(names);
    }
    record_engine_commands(session_key, &list, "claude-code", line.get("cwd").and_then(Value::as_str));
}

/// Forget every recorded list. For tests.
pub fn reset_cli_slash_commands() {
    *recorded() = Recorded::default();
}

/// Will the Claude CLI expand `/name`: its own word first, then the disk.
pub fn is_known_slash_command(name: &str, home: &str, cwd: Option<&str>, cli_session_key: Option<&str>) -> bool {
    if !is_valid_slash_command_name(name) {
        return false;
    }
    if disabled_skill_names(home, cwd.unwrap_or(home)).iter().any(|n| n == name) {
        return false;
    }
    if name.contains(':') {
        return true;
    }
    if let Some(key) = cli_session_key.filter(|k| !k.is_empty()) {
        let state = recorded();
        let reported = state.cli_by_session.get(key).or(state.latest_cli.as_ref());
        if reported.is_some_and(|r| r.contains(name)) {
            return true;
        }
    }
    let file = format!("{name}.md");
    let mut files = vec![join(&[home, ".claude", "commands", &file])];
    files.extend(skill_dirs(home).iter().map(|dir| join(&[dir, name, "SKILL.md"])));
    if let Some(cwd) = cwd.filter(|c| !c.is_empty()) {
        files.push(join(&[cwd, ".claude", "commands", &file]));
        files.push(join(&[cwd, ".claude", "skills", name, "SKILL.md"]));
    }
    files.iter().any(|f| exists(f))
}

/// The entries of a folder in the order the system lists them.
fn read_dir(dir: &str) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect()
}

/// The names available, for the listing.
pub fn list_slash_command_files(home: &str, cwd: &str) -> Vec<SlashCommandFile> {
    let mut out: Vec<SlashCommandFile> = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |name: &str, file: String, kind| {
        if !name.is_empty() && seen.insert(name.to_string()) {
            out.push(SlashCommandFile { name: name.to_string(), file, kind });
        }
    };
    for dir in command_dirs(home, cwd) {
        for f in read_dir(&dir) {
            if let Some(name) = f.strip_suffix(".md") {
                add(name, join(&[&dir, &f]), SlashCommandKind::Command);
            }
        }
    }
    let off = disabled_skill_names(home, cwd);
    for dir in skill_dirs(home) {
        // No `is_dir`: a skill may be a link; the question is its SKILL.md.
        for d in read_dir(&dir) {
            let md = join(&[&dir, &d, "SKILL.md"]);
            if exists(&md) && !off.contains(&d) {
                add(&d, md, SlashCommandKind::Skill);
            }
        }
    }
    out
}
