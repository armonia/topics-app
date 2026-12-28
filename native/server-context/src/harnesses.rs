//! `server/context/startup-harnesses.ts`: what a new session reads before its
//! first word, for the harnesses other than Claude Code (CTX-START-03).

use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use regex::Regex;
use serde_json::{json, Map, Value};

use crate::startup::{self, RECORDED_SINCE};
use crate::{js, ok, Host, Reply};

const GROUPS: [&str; 8] = ["harness", "tools", "instructions", "memory", "listings", "style", "hooks", "prompt"];
const INSTRUCTIONS: f64 = 2.15;
const TOOLS: f64 = 2.9;
const PROSE: f64 = 3.1;
const MAX_HEAD_LINES: usize = 400;
const RECENT_SESSIONS: usize = 10;
const SCAN_LIMIT: usize = 50;

/// A rule contradiction the registry check found, with the files it names.
pub struct RuleConflict {
    pub text: String,
    pub sources: Vec<String>,
}

struct Piece {
    id: String,
    group: &'static str,
    kind: &'static str,
    label: String,
    chars: usize,
    ratio: f64,
    path: Option<String>,
}

fn piece(id: impl Into<String>, group: &'static str, kind: &'static str, label: impl Into<String>, chars: usize, ratio: f64) -> Piece {
    Piece { id: id.into(), group, kind, label: label.into(), chars, ratio, path: None }
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

fn or_null(value: &str) -> Value {
    if value.is_empty() { Value::Null } else { value.into() }
}

/// Layers from pieces, rescaled to `exact` when known.
fn build(head: Map<String, Value>, pieces: Vec<Piece>, exact: Option<f64>, conflicts: &[RuleConflict]) -> Value {
    let kept: Vec<Piece> = pieces.into_iter().filter(|p| p.chars > 0).collect();
    let estimates: Vec<f64> = kept.iter().map(|p| p.chars as f64 / p.ratio).collect();
    let tokens = match exact {
        Some(total) => startup::scale(&estimates, total),
        None => estimates.iter().map(|e| js::round(*e)).collect(),
    };
    let total = exact.unwrap_or_else(|| tokens.iter().sum());
    let mut layers: Vec<(usize, f64, Value)> = kept
        .into_iter()
        .zip(tokens)
        .map(|(p, tokens)| {
            let mut layer = json!({ "id": p.id, "group": p.group, "kind": p.kind, "label": p.label, "chars": p.chars, "tokens": js::num(tokens) });
            if let Some(path) = &p.path {
                layer["path"] = path.as_str().into();
            }
            let base = p.path.as_deref().and_then(|path| path.rsplit('/').find(|s| !s.is_empty()));
            let mine: Vec<&str> = conflicts
                .iter()
                .filter(|c| c.sources.iter().any(|s| base.is_some_and(|b| s.contains(b)) || s.contains(&p.label)))
                .map(|c| c.text.as_str())
                .collect();
            if !mine.is_empty() {
                layer["conflicts"] = json!(mine);
            }
            (GROUPS.iter().position(|g| *g == p.group).unwrap_or(0), tokens, layer)
        })
        .collect();
    layers.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.total_cmp(&a.1)));
    let mut out = head;
    out.insert("total".into(), js::num(total));
    out.insert("estimated".into(), exact.is_none().into());
    out.insert("layers".into(), layers.into_iter().map(|l| l.2).collect::<Vec<_>>().into());
    out.into()
}

fn head(harness: &str, session: &str, at: Value, cwd: Value, version: Value, model: Value) -> Map<String, Value> {
    [("harness", harness.into()), ("session", session.into()), ("at", at), ("cwd", cwd), ("version", version), ("model", model)]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect()
}

/// Topics' own engine, from the envelope Topics assembled for the turn.
/// `tools_chars` is the size of the tool list offered on it.
fn native(envelope: &Value, conflicts: &[RuleConflict], tools_chars: usize) -> Value {
    let mut pieces: Vec<Piece> = envelope["systemBlocks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| b["enabled"] == true && b["injectedByTopicsApp"] == true)
        .map(|b| {
            let (group, kind) = match text(&b["category"]) {
                "memory" => ("memory", "memory-index"),
                "prompt" | "template" | "file" | "pinned" => ("instructions", "instruction-file"),
                _ => ("harness", "harness"),
            };
            let mut p = piece(format!("native:{}", text(&b["id"])), group, kind, text(&b["label"]), js::len(text(&b["content"])), INSTRUCTIONS);
            p.path = b["sourceUri"].as_str().filter(|u| !u.is_empty()).map(str::to_string);
            p
        })
        .collect();
    pieces.push(piece("native:tools", "tools", "builtin-tools", "tools", tools_chars, TOOLS));
    let history: usize = envelope["history"].as_array().into_iter().flatten().map(|m| js::len(text(&m["content"]))).sum();
    pieces.push(piece("prompt", "prompt", "prompt", "prompt", history + js::len(text(&envelope["userMessage"]["content"])), PROSE));
    let diagnostics = &envelope["diagnostics"];
    let total = diagnostics["totalTokens"].as_f64().filter(|t| *t > 0.0);
    let meta = &envelope["sessionMeta"];
    let head = head(
        "topics",
        text(&envelope["topicId"]),
        js::iso(diagnostics["assembledAt"].as_i64().unwrap_or(0)).into(),
        meta["workingDir"].clone(),
        Value::Null,
        meta["modelName"].clone(),
    );
    build(head, pieces, total, conflicts)
}

/// The first lines of a rollout, up to the first token count or the end of the
/// first turn.
fn rollout_head(path: &Path) -> std::io::Result<Vec<Value>> {
    let mut reader = BufReader::with_capacity(256 * 1024, File::open(path)?);
    let (mut lines, mut bytes) = (Vec::new(), Vec::new());
    loop {
        bytes.clear();
        // The last line without a newline is still being written.
        if reader.read_until(b'\n', &mut bytes)? == 0 || bytes.last() != Some(&b'\n') {
            return Ok(lines);
        }
        let Ok(line) = serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)) else { continue };
        if !line.is_object() {
            continue;
        }
        let kind = text(&line["payload"]["type"]).to_string();
        let done = line["type"] == "event_msg" && ((kind == "token_count" && line["payload"]["info"].is_object()) || kind == "task_complete");
        lines.push(line);
        if done || lines.len() >= MAX_HEAD_LINES {
            return Ok(lines);
        }
    }
}

/// `#\s*AGENTS.md instructions(\s+for\s+(\S+))?`: the folder, when the text is one.
fn agents_file(text: &str) -> Option<Option<String>> {
    let re = Regex::new(r"^#\s*AGENTS\.md instructions(?:\s+for\s+(\S+))?").ok()?;
    re.captures(text).map(|c| c.get(1).map(|m| m.as_str().to_string()))
}

/// A Codex session from the head of its rollout; `None` without instructions or messages.
fn codex(lines: &[Value], session: &str, conflicts: &[RuleConflict]) -> Option<Value> {
    let empty = Value::Null;
    let meta = lines.iter().find(|l| l["type"] == "session_meta").map_or(&empty, |l| &l["payload"]);
    let mut pieces: Vec<Piece> = Vec::new();
    let base = Some(text(&meta["base_instructions"]["text"])).filter(|t| !t.is_empty()).unwrap_or_else(|| text(&meta["instructions"]));
    if !base.is_empty() {
        pieces.push(piece("harness", "harness", "harness", "harness", js::len(base), PROSE));
    }
    let mut prompt = false;
    for line in lines {
        let p = &line["payload"];
        if line["type"] != "response_item" {
            continue;
        }
        if p["type"] == "additional_tools" {
            let tools = p.get("tools").filter(|t| !t.is_null()).map_or_else(|| "[]".to_string(), Value::to_string);
            pieces.push(piece("codex:tools", "tools", "builtin-tools", "tools", js::len(&tools), TOOLS));
            continue;
        }
        if p["type"] != "message" {
            continue;
        }
        let message: String = p["content"].as_array().into_iter().flatten().map(|c| text(&c["text"])).collect();
        if message.is_empty() {
            continue;
        }
        let role = text(&p["role"]);
        let file = agents_file(&message);
        if file.is_some() || message.starts_with("<user_instructions>") {
            let dir = file.flatten().unwrap_or_else(|| text(&meta["cwd"]).to_string());
            let id = if dir.is_empty() { format!("instructions:{}", pieces.len()) } else { format!("instructions:{dir}") };
            let mut entry = piece(id, "instructions", "instruction-file", "AGENTS.md", js::len(&message), INSTRUCTIONS);
            entry.path = (!dir.is_empty()).then(|| format!("{}/AGENTS.md", dir.trim_end_matches('/')));
            pieces.push(entry);
        } else if role == "developer" || message.starts_with("<environment_context>") {
            pieces.push(piece(format!("harness:{}", pieces.len()), "harness", "harness", "harness", js::len(&message), PROSE));
        } else if role == "user" && !prompt {
            prompt = true;
            pieces.push(piece("prompt", "prompt", "prompt", "prompt", js::len(&message), PROSE));
        }
    }
    if pieces.is_empty() {
        return None;
    }
    // The harness pieces fold into one layer.
    let harness: usize = pieces.iter().filter(|p| p.kind == "harness").map(|p| p.chars).sum();
    let mut folded: Vec<Piece> = pieces.into_iter().filter(|p| p.kind != "harness").collect();
    if harness > 0 {
        folded.insert(0, piece("harness", "harness", "harness", "harness", harness, PROSE));
    }
    let usage = lines
        .iter()
        .map(|l| &l["payload"])
        .find(|p| p["type"] == "token_count" && p["info"].is_object())
        .map(|p| if p["info"]["last_token_usage"].is_object() { &p["info"]["last_token_usage"] } else { &p["info"]["total_token_usage"] });
    let exact = usage.and_then(|u| u["input_tokens"].as_f64()).filter(|t| *t > 0.0);
    let context = lines.iter().find(|l| l["type"] == "turn_context").map_or(&empty, |l| &l["payload"]);
    let session = if session.is_empty() { text(&meta["id"]) } else { session };
    let at = Some(text(&meta["timestamp"])).filter(|t| !t.is_empty()).unwrap_or_else(|| lines.first().map_or("", |l| text(&l["timestamp"])));
    let head = head("codex", session, or_null(at), or_null(text(&meta["cwd"])), or_null(text(&meta["cli_version"])), or_null(text(&context["model"])));
    Some(build(head, folded, exact, conflicts))
}

fn sorted_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir).into_iter().flatten().filter_map(Result::ok).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort_by(|a, b| b.cmp(a));
    names
}

/// Rollouts under `<codex sessions>/YYYY/MM/DD`, newest first: `(path, session, time)`.
fn rollouts(root: &Path) -> Vec<(PathBuf, String, SystemTime)> {
    let mut out: Vec<(PathBuf, String, SystemTime)> = Vec::new();
    'walk: for year in sorted_names(root) {
        for month in sorted_names(&root.join(&year)) {
            for day in sorted_names(&root.join(&year).join(&month)) {
                let dir = root.join(&year).join(&month).join(&day);
                for name in sorted_names(&dir) {
                    let Some(session) = name.strip_prefix("rollout-").and_then(|n| n.strip_suffix(".jsonl")) else { continue };
                    let path = dir.join(&name);
                    let Ok(modified) = std::fs::metadata(&path).and_then(|m| m.modified()) else { continue };
                    out.push((path, session.to_string(), modified));
                }
                if out.len() >= SCAN_LIMIT {
                    break 'walk;
                }
            }
        }
    }
    out.sort_by(|a, b| b.2.cmp(&a.2));
    out
}

/// A jcode session record when it carries the request.
fn jcode_record(record: &Value, session: &str) -> Option<Value> {
    let system = Some(text(&record["system_prompt"])).filter(|t| !t.is_empty()).unwrap_or_else(|| text(&record["request"]["system"]));
    if system.is_empty() {
        return None;
    }
    let prompt = text(&record["messages"][0]["content"]);
    let session = if session.is_empty() { text(&record["id"]) } else { session };
    let head = head("jcode", session, or_null(text(&record["created_at"])), or_null(text(&record["working_dir"])), Value::Null, or_null(text(&record["model"])));
    let pieces = vec![piece("harness", "harness", "harness", "harness", js::len(system), PROSE), piece("prompt", "prompt", "prompt", "prompt", js::len(prompt), PROSE)];
    Some(build(head, pieces, None, &[]))
}

/// The newest jcode record that carries a request, and how many records there are.
fn latest_jcode(home: &Path) -> (Option<Value>, usize) {
    let dir = home.join("sessions");
    let mut files: Vec<(String, SystemTime)> = sorted_names(&dir)
        .into_iter()
        .filter(|n| n.ends_with(".json"))
        .filter_map(|n| {
            let time = std::fs::metadata(dir.join(&n)).and_then(|m| m.modified()).ok()?;
            Some((n, time))
        })
        .collect();
    files.sort_by(|a, b| b.1.cmp(&a.1));
    let found = files.iter().take(20).find_map(|(name, _)| {
        let record: Value = serde_json::from_slice(&std::fs::read(dir.join(name)).ok()?).ok()?;
        jcode_record(&record, name.strip_suffix(".json").unwrap_or(name))
    });
    (found, files.len())
}

fn env_dir(name: &str, fallback: PathBuf) -> PathBuf {
    std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or(fallback)
}

fn jcode_home(home: &Path) -> PathBuf {
    env_dir("JCODE_HOME", home.join(".jcode"))
}

fn recent_of(s: &Value) -> Value {
    json!({ "session": s["session"], "at": s["at"], "total": s["total"], "estimated": s["estimated"], "cwd": s["cwd"] })
}

/// `GET /api/harness-startup?harness=topics|codex|jcode`: measured, or what is missing.
pub(crate) fn response<H: Host>(host: &H, harness: &str, session: Option<&str>) -> Reply {
    let conflicts = host.rule_conflicts();
    let home = &host.paths().home;
    let mut latest: Option<Value> = None;
    let mut recent: Vec<Value> = Vec::new();
    let mut missing: Option<Value> = None;
    let lacks = |reason: &str, how: &str| Some(json!({ "reason": reason, "how": how }));
    if harness == "topics" {
        match host.latest_envelope() {
            Some((envelope, tools_chars)) => {
                let measured = native(&envelope, &conflicts, tools_chars);
                recent.push(recent_of(&measured));
                latest = Some(measured);
            }
            None => missing = lacks("no-session", "send one message in any topic"),
        }
    } else if harness == "codex" {
        let files = rollouts(&env_dir("CODEX_HOME", home.join(".codex")).join("sessions"));
        for (path, id, _) in files.iter().take(SCAN_LIMIT) {
            if recent.len() >= RECENT_SESSIONS {
                break;
            }
            let Some(s) = codex(&rollout_head(path).unwrap_or_default(), id, &conflicts) else { continue };
            recent.push(recent_of(&s));
            if latest.is_none() || session == Some(id.as_str()) {
                latest = Some(s);
            }
        }
        if latest.is_none() {
            missing = lacks(if files.is_empty() { "no-session" } else { "no-request" }, "run a Codex session; its rollout records the instructions");
        }
    } else {
        match latest_jcode(&jcode_home(&home)) {
            (Some(s), _) => {
                recent.push(recent_of(&s));
                latest = Some(s);
            }
            (None, sessions) => missing = lacks(if sessions > 0 { "no-request" } else { "no-session" }, "jcode session records carry no request text, so there is nothing to measure"),
        }
    }
    let mut body = json!({
        "harness": harness,
        "switchable": false,
        "latest": latest,
        "recent": recent,
        "settings": { "deny": [], "skillOverrides": {} },
        "settingsInvalid": false,
        "serverNames": {},
        "recordedSince": RECORDED_SINCE,
    });
    if let Some(missing) = missing {
        body["missing"] = missing;
    }
    ok(body)
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn a_harness_home_named_by_its_variable_wins() {
        std::env::set_var("JCODE_HOME", "/elsewhere/jcode");
        assert_eq!(jcode_home(Path::new("/h")), PathBuf::from("/elsewhere/jcode"));
        std::env::remove_var("JCODE_HOME");
        assert_eq!(jcode_home(Path::new("/h")), PathBuf::from("/h/.jcode"));
    }
}
