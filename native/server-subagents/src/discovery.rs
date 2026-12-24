//! Which conversation a child's CLI really writes
//! (`server/lib/claude-subagent-transcript.ts`, `claude-live-session.ts`): the
//! CLI does not keep the `--session-id` a sub-agent is given.

use std::collections::HashSet;
use std::io::Read;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde_json::Value;
use topics_server_chat::external::claude_transcript_path::claude_project_dir_name;
use topics_server_shared::server::subagent_result::{content_text, parse_event, prompt_text};

const SKEW_MS: f64 = 5_000.0;
const EARLY_BYTES: u64 = 131_072;
/// The length of the fingerprint of a spawn prompt.
pub const SNIPPET_LENGTH: usize = 80;

fn normalize(s: &str) -> String {
    s.split(topics_server_agents_around::machine::js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ").to_lowercase()
}

/// The first characters of a normalised prompt, counted as JavaScript counts them.
pub fn normalize_prompt_snippet(prompt: &str) -> String {
    let units: Vec<u16> = normalize(prompt).encode_utf16().take(SNIPPET_LENGTH).collect();
    String::from_utf16_lossy(&units)
}

fn early_lines(path: &Path) -> Vec<String> {
    let Ok(file) = std::fs::File::open(path) else { return Vec::new() };
    let mut bytes = Vec::new();
    if file.take(EARLY_BYTES).read_to_end(&mut bytes).is_err() {
        return Vec::new();
    }
    String::from_utf8_lossy(&bytes).split('\n').filter(|l| !l.is_empty()).map(str::to_string).collect()
}

fn first_user_record(lines: &[String]) -> Option<(Option<String>, String)> {
    lines.iter().filter_map(|l| parse_event(l)).find(|ev| ev.get("type").and_then(Value::as_str) == Some("user")).map(|ev| {
        let cwd = ev.get("cwd").and_then(Value::as_str).map(str::to_string);
        (cwd, content_text(ev.pointer("/message/content")))
    })
}

fn epoch_ms(time: std::io::Result<std::time::SystemTime>) -> Option<f64> {
    Some(time.ok()?.duration_since(UNIX_EPOCH).ok()?.as_secs_f64() * 1000.0)
}

/// The session id of the child spawned in `cwd` with `prompt_snippet`, never
/// one another session holds.
pub fn discover_subagent_session_id(home: &Path, cwd: &str, prompt_snippet: &str, since_ms: f64, held: &HashSet<String>) -> Option<String> {
    let dir = home.join(".claude").join("projects").join(claude_project_dir_name(cwd));
    let snippet = normalize(prompt_snippet);
    let mut best: Option<(String, f64)> = None;
    let mut born = Vec::new();
    let mut entries: Vec<_> = std::fs::read_dir(dir).ok()?.filter_map(Result::ok).collect();
    entries.sort_by_key(std::fs::DirEntry::file_name);
    for entry in entries {
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".jsonl")) else { continue };
        if !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(entry.path()) else { continue };
        let Some(modified) = epoch_ms(meta.modified()) else { continue };
        if modified < since_ms - SKEW_MS {
            continue;
        }
        if epoch_ms(meta.created()).is_some_and(|at| at >= since_ms - SKEW_MS) {
            born.push(id.to_string());
        }
        if held.contains(id) || snippet.is_empty() {
            continue;
        }
        let Some((record_cwd, text)) = first_user_record(&early_lines(&entry.path())) else { continue };
        if record_cwd.is_some_and(|c| !c.is_empty() && c != cwd) || !normalize(&text).contains(&snippet) {
            continue;
        }
        if best.as_ref().is_none_or(|(_, at)| modified > *at) {
            best = Some((id.to_string(), modified));
        }
    }
    if let Some((id, _)) = best {
        return Some(id);
    }
    // An isolated folder: exactly one transcript born for this spawn is the child's.
    born.pop().filter(|id| born.is_empty() && !held.contains(id))
}

/// The transcript holds a user record carrying the spawn prompt.
pub fn transcript_has_prompt(lines: &[String], prompt_snippet: &str) -> bool {
    let snippet = normalize(prompt_snippet);
    lines.iter().any(|line| prompt_text(parse_event(line).as_ref()).is_some_and(|text| snippet.is_empty() || normalize(&text).contains(&snippet)))
}

/// What a running CLI says in `~/.claude/sessions/<pid>.json`.
pub fn live_claude_session_id(home: &Path, pid: i64) -> Option<String> {
    let bytes = std::fs::read(home.join(".claude").join("sessions").join(format!("{pid}.json"))).ok()?;
    let entry: Value = serde_json::from_slice(&bytes).ok()?;
    entry.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}
