//! `gateway/builtins.ts`: the on-demand skills and the distilled workflows the
//! gateway serves itself.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use regex::Regex;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use topics_server_core::paths;

use super::answer;
use super::config::{expand_text, process_env, Settings};
use crate::js;

const DEFAULT_TIMEOUT_MS: f64 = 60_000.0;
const MAX_TIMEOUT_MS: f64 = 300_000.0;
const MAX_OUTPUT_BYTES: usize = 1_000_000;
const MAX_FILE_BYTES: u64 = 400_000;
pub const DISTILLED_PREFIX: &str = "distilled__";

fn read(path: &Path) -> Result<String, String> {
    std::fs::read(path).map(|b| String::from_utf8_lossy(&b).into_owned()).map_err(|e| e.to_string())
}

fn names_in(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    // The disk's own order differs from one machine to the next.
    names.sort();
    names
}

struct Skill {
    name: String,
    path: PathBuf,
    doc: Option<PathBuf>,
    is_dir: bool,
}

/// The order of `localeCompare` for the characters a skill's name has:
/// punctuation, digits, letters; capitals after their small letter.
fn collation(name: &str) -> (Vec<u32>, Vec<bool>) {
    const PUNCT: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    let weight = |c: char| match PUNCT.find(c) {
        Some(at) => 0x100 + at as u32,
        None if c.is_ascii_digit() => 0x1000 + u32::from(c),
        None if c.is_whitespace() => u32::from(c) & 0xff,
        None => 0x0100_0000 + u32::from(c.to_lowercase().next().unwrap_or(c)),
    };
    (name.chars().map(weight).collect(), name.chars().map(char::is_uppercase).collect())
}

fn skill_entries(dir: &str) -> Vec<Skill> {
    let root = PathBuf::from(expand_text(dir, &process_env));
    let mut out: Vec<Skill> = names_in(&root)
        .into_iter()
        .filter(|n| !n.starts_with('.') && n != "attic.json")
        .filter_map(|n| {
            let path = paths::join(&root, &n);
            let is_dir = std::fs::metadata(&path).ok()?.is_dir();
            if !is_dir && !n.ends_with(".md") {
                return None;
            }
            let doc = if is_dir { path.join("SKILL.md") } else { path.clone() };
            let name = if is_dir { n } else { n.strip_suffix(".md").unwrap_or(&n).to_string() };
            Some(Skill { name, doc: doc.exists().then_some(doc), path, is_dir })
        })
        .collect();
    out.sort_by_cached_key(|s| collation(&s.name));
    out
}

/// The `description:` of a skill's front matter, else its first line of prose.
fn one_liner(doc: Option<&Path>) -> Result<String, String> {
    let Some(doc) = doc else { return Ok("(no SKILL.md)".into()) };
    let text = read(doc)?;
    let re = |p: &str| Regex::new(p).map_err(|e| e.to_string());
    let front = re(r"(?s)^---\n(.*?)\n---")?.captures(&text).and_then(|c| c.get(1)).map(|m| m.as_str());
    if let Some(front) = front {
        if let Some(start) = re(r"description:\s*(?:\|[^\n]*\n)?")?.find(front) {
            let rest = &front[start.end()..];
            let end = re(r"\n[a-zA-Z-]+:\s")?.find(rest).map_or(rest.len(), |m| m.start());
            let line = re(r"\s+")?.replace_all(&rest[..end], " ").into_owned();
            let line = line.strip_prefix(['"', '\'']).unwrap_or(&line);
            let line = line.strip_suffix(['"', '\'']).unwrap_or(line);
            return Ok(js::trim(line).to_string());
        }
    }
    let body = re(r"(?s)^---.*?---")?.replace(&text, "").into_owned();
    let prose = body.split('\n').find(|l| !js::trim(l).is_empty() && !l.starts_with('#'));
    Ok(js::trim(prose.unwrap_or("(no description)")).to_string())
}

fn tree(dir: &Path, depth: usize) -> Vec<String> {
    if depth > 3 {
        return Vec::new();
    }
    let mut names = names_in(dir);
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let mut out = Vec::new();
    for name in names {
        let full = dir.join(&name);
        let Ok(meta) = std::fs::metadata(&full) else { continue };
        let what = if meta.is_dir() { "/".to_string() } else { format!(" ({} B)", meta.len()) };
        out.push(format!("{}{name}{what}", "  ".repeat(depth)));
        if meta.is_dir() {
            out.extend(tree(&full, depth + 1));
        }
    }
    out
}

fn skill_tools() -> Vec<Value> {
    vec![
        json!({ "name": "skills_list", "description": "List the on-demand skills (name and one line each). They are kept out of the system listing to save context; use this when you need a capability you do not see among the active skills.", "inputSchema": { "type": "object", "properties": { "query": { "type": "string", "description": "substring filter on name or description" } } } }),
        json!({ "name": "skills_read", "description": "Return the full SKILL.md of an on-demand skill plus the tree of its attached files. Follow it as you would an active skill.", "inputSchema": { "type": "object", "properties": { "name": { "type": "string" } }, "required": ["name"] } }),
        json!({ "name": "skills_file", "description": "Read one file attached to an on-demand skill (script, reference, template).", "inputSchema": { "type": "object", "properties": { "name": { "type": "string" }, "path": { "type": "string", "description": "path relative to the skill folder" } }, "required": ["name", "path"] } }),
    ]
}

fn call_skills(name: &str, args: &Value, dir: &str) -> Result<Value, String> {
    if dir.is_empty() {
        return Ok(answer("No skills folder is configured (gateway setting skillsDir).", true));
    }
    let entries = skill_entries(dir);
    if name == "skills_list" {
        let q = js::string(args, "query").unwrap_or("").to_lowercase();
        let mut rows = Vec::new();
        for e in &entries {
            let desc = one_liner(e.doc.as_deref())?;
            if q.is_empty() || e.name.to_lowercase().contains(&q) || desc.to_lowercase().contains(&q) {
                rows.push(format!("- {}: {}", e.name, js::head(&desc, 220)));
            }
        }
        if rows.is_empty() {
            let none = if q.is_empty() { "no on-demand skills".into() } else { format!("no on-demand skill matches \"{q}\"") };
            return Ok(answer(none, false));
        }
        return Ok(answer(format!("{} on-demand skills:\n\n{}\n\nskills_read {{name}} for the full text.", rows.len(), rows.join("\n")), false));
    }
    let asked = js::string(args, "name");
    let Some(e) = entries.iter().find(|e| asked == Some(e.name.as_str())) else {
        return Ok(answer(format!("\"{}\" is not an on-demand skill: try skills_list", js::text(js::field(args, "name"))), true));
    };
    if name == "skills_read" {
        let Some(doc) = &e.doc else { return Ok(answer(format!("\"{}\" has no readable SKILL.md", e.name), true)) };
        let files: Vec<String> = if e.is_dir { tree(&e.path, 0).into_iter().filter(|l| !l.starts_with("SKILL.md")).collect() } else { Vec::new() };
        let tail = if files.is_empty() {
            String::new()
        } else {
            format!("\n\n---\nAttached files (read with skills_file {{name:\"{}\", path:\"<path>\"}}):\n{}", e.name, files.join("\n"))
        };
        return Ok(answer(format!("{}{tail}", read(doc)?), false));
    }
    let rel = js::string(args, "path").unwrap_or("");
    let base = paths::resolve(&e.path);
    let target = paths::resolve(base.join(rel));
    if rel.is_empty() || target == base || !target.starts_with(&base) {
        return Ok(answer("path outside the skill", true));
    }
    let meta = std::fs::metadata(&target).ok();
    let Some(meta) = meta.filter(|m| !m.is_dir()) else { return Ok(answer(format!("file not found: {rel}"), true)) };
    if meta.len() > MAX_FILE_BYTES {
        return Ok(answer(format!("file too large ({} B)", meta.len()), true));
    }
    Ok(answer(read(&target)?, false))
}

struct Distillate {
    name: String,
    dir: PathBuf,
    description: Value,
    input_schema: Value,
    timeout_ms: f64,
}

fn scan_distilled(dir: &str) -> Vec<Distillate> {
    let root = expand_text(dir, &process_env);
    let mut out: Vec<Distillate> = Vec::new();
    if root.is_empty() {
        return out;
    }
    let Ok(pattern) = Regex::new(r"^[a-z0-9][a-z0-9_-]{0,63}$") else { return out };
    // In the order the directory gives them, as `readdirSync` does in Bun.
    for entry in names_in(Path::new(&root)) {
        if entry.starts_with('_') || entry.starts_with('.') {
            continue;
        }
        let dir = paths::join(Path::new(&root), &entry);
        if !dir.is_dir() || !dir.join("manifest.json").exists() || !dir.join("run").exists() {
            continue;
        }
        // A broken manifest hides that one workflow only.
        let Ok(manifest) = read(&dir.join("manifest.json")).and_then(|t| serde_json::from_str::<Value>(&t).map_err(|e| e.to_string())) else { continue };
        let name = js::field(&manifest, "name").filter(|n| js::truthy(Some(n))).map_or_else(|| entry.clone(), |n| js::text(Some(n)));
        let Some(description) = js::field(&manifest, "description").filter(|d| js::truthy(Some(d))) else { continue };
        if !pattern.is_match(&name) {
            continue;
        }
        let timeout = js::field(&manifest, "timeoutMs").and_then(|t| t.as_f64().or_else(|| t.as_str()?.trim().parse().ok()));
        let found = Distillate {
            description: description.clone(),
            input_schema: js::some(&manifest, "inputSchema").cloned().unwrap_or_else(|| json!({ "type": "object", "properties": {} })),
            timeout_ms: timeout.filter(|t| *t != 0.0).unwrap_or(DEFAULT_TIMEOUT_MS).min(MAX_TIMEOUT_MS),
            name,
            dir,
        };
        // A repeated name keeps its place and takes the later workflow, as a Map.
        match out.iter_mut().find(|d| d.name == found.name) {
            Some(slot) => *slot = found,
            None => out.push(found),
        }
    }
    out
}

/// Reads to the end, keeping what fits; says whether something was dropped.
async fn drain(from: Option<impl AsyncRead + Unpin>, limit: usize, into: &mut Vec<u8>) -> bool {
    let Some(mut from) = from else { return false };
    let mut chunk = [0u8; 8192];
    let mut dropped = false;
    while let Ok(n) = from.read(&mut chunk).await {
        if n == 0 {
            break;
        }
        if into.len() < limit {
            into.extend_from_slice(&chunk[..n]);
        } else {
            dropped = true;
        }
    }
    dropped
}

async fn run_distillate(d: &Distillate, args: &Value) -> Value {
    let spawned = tokio::process::Command::new(d.dir.join("run")).current_dir(&d.dir).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn();
    let mut child = match spawned {
        Ok(c) => c,
        Err(e) => return answer(format!("spawn error: {e}"), true),
    };
    let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    let input = js::stringify(args);
    let run = async {
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let write = async {
            if let Some(mut stdin) = stdin {
                // A child that died early is reported by its exit.
                let _ = stdin.write_all(input.as_bytes()).await;
            }
        };
        let (_, truncated, _) = tokio::join!(write, drain(stdout, MAX_OUTPUT_BYTES, &mut out), drain(stderr, 20_000, &mut err));
        (child.wait().await, out, err, truncated)
    };
    let limit = Duration::from_millis(d.timeout_ms.max(0.0) as u64);
    let Ok((status, out, err, truncated)) = tokio::time::timeout(limit, run).await else {
        return answer(format!("timeout after {}ms", js::number_text(d.timeout_ms)), true);
    };
    let text = String::from_utf8_lossy(&out);
    let body = format!("{}{}", js::trim(&text), if truncated { "\n[output truncated]" } else { "" });
    match status.ok().and_then(|s| s.code()) {
        Some(0) => answer(if body.is_empty() { "(no output)".to_string() } else { body }, false),
        code => {
            let code = code.map_or_else(|| "null".to_string(), |c| c.to_string());
            let whole = format!("exit {code}\n{body}\n{}", js::trim(&String::from_utf8_lossy(&err)));
            answer(js::trim(&whole), true)
        }
    }
}

pub fn list(settings: &Settings) -> Vec<Value> {
    let mut out = if settings.skills_dir.is_empty() { Vec::new() } else { skill_tools() };
    for d in scan_distilled(&settings.distilled_dir) {
        out.push(json!({ "name": format!("{DISTILLED_PREFIX}{}", d.name), "description": d.description, "inputSchema": d.input_schema }));
    }
    out
}

/// `None`: not one of these tools.
pub async fn call(name: &str, args: &Value, settings: &Settings) -> Result<Option<Value>, String> {
    if matches!(name, "skills_list" | "skills_read" | "skills_file") {
        return call_skills(name, args, &settings.skills_dir).map(Some);
    }
    let Some(wanted) = name.strip_prefix(DISTILLED_PREFIX) else { return Ok(None) };
    let found = scan_distilled(&settings.distilled_dir).into_iter().find(|d| d.name == wanted);
    Ok(Some(match found {
        Some(d) => run_distillate(&d, args).await,
        None => answer(format!("unknown distillate: {name}"), true),
    }))
}
