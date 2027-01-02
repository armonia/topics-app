//! `claude-transcript-import.ts`, `jcode-transcript-import.ts`,
//! `transcript-importers.ts` and `transcript-import-run.ts`: a CLI's transcript
//! turned into rows of `messages`. This module reads; the writer of that table
//! writes.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde_json::{json, Map, Value};
use topics_server_core::paths;

use crate::api::{StoredMessage, TranscriptImport};
use crate::js;
use crate::ports::Ports;
use crate::tools::uuid;

const EPOCH: &str = "1970-01-01T00:00:00.000Z";

pub struct Delta {
    pub messages: Vec<StoredMessage>,
    /// Results of tool calls made before this piece of the transcript.
    pub resolutions: Vec<Value>,
}

/// `JSON.parse`, which also takes a lone surrogate (a string cut in half).
fn parse_line(line: &str) -> Option<Value> {
    if let Ok(v) = serde_json::from_str(line) {
        return Some(v);
    }
    if !line.contains("\\u") {
        return None;
    }
    let pattern = regex::Regex::new(r"\\\\|\\u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|\\u[dD][89a-fA-F][0-9a-fA-F]{2}").ok()?;
    let mended = pattern.replace_all(line, |c: &regex::Captures| if c[0].len() == 6 { "\\ufffd".to_string() } else { c[0].to_string() });
    serde_json::from_str(&mended).ok()
}

fn lines_of(text: &str) -> impl Iterator<Item = Value> + '_ {
    text.split('\n').map(js::trim).filter(|l| l.starts_with('{')).filter_map(parse_line)
}

fn tool_result_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks.iter().filter_map(|b| js::filled(b, "text")).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

/// Where a tool call sits: message and position.
type Slot = (usize, usize);

/// The row before, or the parent the caller gave.
fn parent_of(out: &[Value], start: Option<&str>) -> Value {
    out.last().and_then(|m| m.get("id").cloned()).unwrap_or_else(|| start.map_or(Value::Null, |s| json!(s)))
}

pub fn parse_transcript_delta(text: &str, parent_id: Option<&str>) -> Delta {
    let mut out: Vec<Value> = Vec::new();
    let mut resolutions = Vec::new();
    let mut pending: HashMap<String, Slot> = HashMap::new();
    for entry in lines_of(text) {
        let flag = |k| js::field(&entry, k) == Some(&Value::Bool(true));
        if flag("isSidechain") || flag("isMeta") || flag("isCompactSummary") {
            continue;
        }
        let kind = js::string(&entry, "type");
        if !matches!(kind, Some("user" | "assistant")) {
            continue;
        }
        let Some(message) = js::field(&entry, "message").filter(|m| m.is_object() || m.is_array()) else { continue };
        let at = js::string(&entry, "timestamp").unwrap_or(EPOCH);
        let content = js::field(message, "content");
        let blocks = content.and_then(Value::as_array).map_or(&[] as &[Value], Vec::as_slice);
        let Ok(id) = uuid() else { continue };
        if kind == Some("assistant") {
            let mut said = content.and_then(Value::as_str).unwrap_or("").to_string();
            let mut thinking = String::new();
            let mut calls: Vec<Value> = Vec::new();
            for b in blocks {
                match js::string(b, "type") {
                    Some("text") => said.push_str(js::string(b, "text").unwrap_or("")),
                    Some("thinking") => {
                        if let Some(t) = js::string(b, "thinking") {
                            if !thinking.is_empty() {
                                thinking.push_str("\n\n");
                            }
                            thinking.push_str(t);
                        }
                    }
                    Some("tool_use") => {
                        let Some(tool_id) = js::string(b, "id") else { continue };
                        let args = js::field(b, "input").filter(|i| i.is_object() || i.is_array()).cloned().unwrap_or_else(|| json!({}));
                        pending.insert(tool_id.to_string(), (out.len(), calls.len()));
                        calls.push(json!({ "id": tool_id, "name": js::string(b, "name").unwrap_or("tool"), "args": args, "status": "success" }));
                    }
                    _ => {}
                }
            }
            if said.is_empty() && thinking.is_empty() && calls.is_empty() {
                continue;
            }
            let mut m = Map::new();
            let parent = parent_of(&out, parent_id);
            m.insert("id".into(), json!(id));
            m.insert("role".into(), json!("assistant"));
            m.insert("content".into(), json!(said));
            if !thinking.is_empty() {
                m.insert("thinking".into(), json!(thinking));
            }
            if !calls.is_empty() {
                m.insert("toolCalls".into(), Value::Array(calls));
            }
            m.insert("timestamp".into(), json!(at));
            m.insert("parentId".into(), parent);
            m.insert("branchIndex".into(), json!(0));
            m.insert("endReason".into(), json!("done"));
            out.push(Value::Object(m));
            continue;
        }
        let mut said = content.and_then(Value::as_str).unwrap_or("").to_string();
        for b in blocks {
            match (js::string(b, "type"), js::string(b, "tool_use_id")) {
                (Some("tool_result"), Some(tool_id)) => {
                    let result = tool_result_text(js::field(b, "content"));
                    let failed = js::truthy(js::field(b, "is_error"));
                    let result = if failed && result.is_empty() { "error".to_string() } else { result };
                    match pending.remove(tool_id) {
                        Some((message, call)) => {
                            let Some(tc) = out.get_mut(message).and_then(|m| m.get_mut("toolCalls")).and_then(|c| c.get_mut(call)) else { continue };
                            tc[if failed { "error" } else { "result" }] = json!(result);
                            tc["status"] = json!(if failed { "error" } else { "success" });
                        }
                        None => resolutions.push(json!({ "toolUseId": tool_id, "result": result, "isError": failed })),
                    }
                }
                _ => {
                    if js::string(b, "type") == Some("text") {
                        said.push_str(js::string(b, "text").unwrap_or(""));
                    }
                }
            }
        }
        let said = js::trim(&said);
        if said.is_empty() {
            continue;
        }
        let notification = js::field(&entry, "origin").and_then(|o| js::string(o, "kind")) == Some("task-notification");
        if notification || ["<task-notification>", "<command-name>", "<local-command", "[Request interrupted"].iter().any(|p| said.starts_with(p)) {
            continue;
        }
        let parent = parent_of(&out, parent_id);
        out.push(json!({ "id": id, "role": "user", "content": said, "timestamp": at, "parentId": parent, "branchIndex": 0 }));
    }
    Delta { messages: out, resolutions }
}

pub fn parse_claude_transcript(text: &str) -> Vec<StoredMessage> {
    parse_transcript_delta(text, None).messages
}

/// A jcode journal, rewritten as Claude lines so the same rules apply.
pub fn parse_jcode_journal(text: &str, parent_id: Option<&str>) -> Vec<StoredMessage> {
    let mut lines = Vec::new();
    let mut seen = HashSet::new();
    for entry in lines_of(text) {
        let messages: Vec<&Value> = match (js::array(&entry, "messages"), js::field(&entry, "message")) {
            (Some(many), _) => many.iter().filter(|m| m.is_object() || m.is_array()).collect(),
            (None, Some(one)) if one.is_object() || one.is_array() => vec![one],
            _ if js::string(&entry, "role").is_some() => vec![&entry],
            _ => Vec::new(),
        };
        for msg in messages {
            let Some(role @ ("user" | "assistant")) = js::string(msg, "role") else { continue };
            // A rewritten turn repeats a message: the first one stays.
            if let Some(id) = js::string(msg, "id") {
                if !seen.insert(id.to_string()) {
                    continue;
                }
            }
            let mut inner = json!({ "role": role });
            if let Some(content) = js::field(msg, "content") {
                inner["content"] = content.clone();
            }
            let mut line = json!({ "type": role, "message": inner });
            if let Some(at) = js::some(msg, "timestamp").or_else(|| js::field(msg, "created_at")) {
                line["timestamp"] = at.clone();
            }
            lines.push(js::stringify(&line));
        }
    }
    parse_transcript_delta(&lines.join("\n"), parent_id).messages
}

/// Where each CLI keeps its transcripts, below the home folder.
fn store_of(provider: &str) -> Option<[&'static str; 2]> {
    match provider {
        "claude-code" => Some([".claude", "projects"]),
        "jcode" => Some([".jcode", "sessions"]),
        "codex" => Some([".codex", "sessions"]),
        _ => None,
    }
}

pub fn parse_with(provider: &str, text: &str, ports: &dyn Ports) -> Option<Vec<StoredMessage>> {
    match provider {
        "claude-code" => Some(parse_claude_transcript(text)),
        "jcode" => Some(parse_jcode_journal(text, None)),
        "codex" => Some(ports.parse_codex_rollout(text)),
        _ => None,
    }
}

pub fn default_session_key(provider: &str, file: &str) -> String {
    let name = Path::new(file).file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    let name = [".journal.jsonl", ".jsonl", ".json"].iter().find_map(|s| name.strip_suffix(s)).unwrap_or(&name).to_string();
    format!("external:{provider}:{name}")
}

/// Only a file under that provider's own store is read: the path comes from a request.
pub fn read_transcript(provider: &str, file: &str, session_key: Option<&str>, home: &Path, ports: &dyn Ports) -> TranscriptImport {
    let refused = |status, error: String| TranscriptImport::Refused { status, error };
    let Some(store) = store_of(provider) else { return refused(400, format!("unknown provider: {provider}")) };
    if file.is_empty() || !Path::new(file).exists() {
        return refused(404, "transcript not found".into());
    }
    let (Ok(real), Ok(root)) = (paths::real(&paths::resolve(file)), paths::real(home)) else {
        return refused(404, "transcript not found".into());
    };
    let root = store.iter().fold(root, |p, part| p.join(part));
    if real == root || !real.starts_with(&root) {
        return refused(400, "transcript is outside the provider's session store".into());
    }
    let text = match std::fs::read(&real) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(e) => return refused(500, e.to_string()),
    };
    let messages = parse_with(provider, &text, ports).unwrap_or_default();
    let real = real.to_string_lossy().into_owned();
    let session_key = session_key.filter(|k| !k.is_empty()).map_or_else(|| default_session_key(provider, &real), String::from);
    TranscriptImport::Read { session_key, messages }
}
