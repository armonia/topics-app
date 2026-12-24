//! The pure half of `muse.ts`: the JSONL of `muse exec --json`, the choice
//! between resume and fresh, the files the CLI keeps.

use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

use super::{js, Env};
use crate::api::{CompletionResult, CompletionUsage, StreamEvent, StreamSink};
use crate::core::procs::random_uuid;

/// Anything as one line; objects as compact JSON.
fn error_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => topics_server_core::js::stringify(other),
    }
}

/// The run's closing event (`run.terminal.*`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Terminal {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

pub fn extract_terminal(payload: &Value, payload_type: &str) -> Terminal {
    let suffix = payload_type.strip_prefix("run.terminal.").unwrap_or("");
    let status = match payload["terminal"].as_str() {
        Some(s) if !s.is_empty() => s,
        _ if !suffix.is_empty() => suffix,
        _ => "unknown",
    };
    let text = payload["text"].as_str().filter(|t| !t.is_empty()).map(String::from);
    let reason = Some(error_text(&payload["reason"])).filter(|r| !r.is_empty());
    Terminal { status: status.to_string(), text, reason }
}

/// The answer of a one-shot. A stdout with no event at all is the answer itself.
pub fn parse_one_shot(stdout: &str) -> CompletionResult {
    let mut deltas = String::new();
    let mut terminal: Option<Terminal> = None;
    let mut usage: Option<CompletionUsage> = None;
    let mut events = 0;
    for line in stdout.split('\n') {
        let line = js::trim(line);
        if !line.starts_with('{') {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(line) else { continue };
        let Some(kind) = event["payload_type"].as_str().filter(|k| !k.is_empty()) else { continue };
        events += 1;
        let payload = &event["payload"];
        if kind == "run.output.delta" {
            deltas.push_str(payload["text"].as_str().unwrap_or(""));
        } else if kind.starts_with("run.terminal") {
            terminal = Some(extract_terminal(payload, kind));
        } else if let (true, Some(all)) = (kind == "run.usage", payload["models"].as_array()) {
            let models: Vec<&Value> = all.iter().filter(|m| m.is_object() || m.is_array()).collect();
            let sum = |key: &str| models.iter().filter_map(|m| m[key].as_f64()).filter(|n| *n > 0.0).sum::<f64>();
            let prompt = sum("input_tokens");
            let model = match models.as_slice() {
                [one] => one["model"].as_str().map(String::from),
                _ => None,
            };
            usage = Some(CompletionUsage {
                prompt_tokens: prompt,
                completion_tokens: sum("output_tokens"),
                cache_read_tokens: Some(sum("cached_tokens").min(prompt)),
                model,
                ..Default::default()
            });
        }
    }
    if events == 0 {
        return CompletionResult { content: js::trim(stdout).to_string(), usage: None, error: None };
    }
    let content = terminal.as_ref().and_then(|t| t.text.as_deref()).unwrap_or(&deltas);
    let content = js::trim(content).to_string();
    let error = terminal.filter(|t| t.status != "completed").map(|t| t.reason.unwrap_or(t.status));
    CompletionResult { content, usage, error }
}

/// One tool call's life.
#[derive(Debug, Clone, Default)]
pub struct ToolTask {
    pub name: String,
    pub text: String,
    pub started: bool,
    pub closed: bool,
    pub started_at: Option<i64>,
}

/// What a turn remembers between lines.
#[derive(Debug, Default)]
pub struct TurnState {
    pub model: Option<String>,
    /// By task id, in the order they were proposed.
    pub tasks: Vec<(String, ToolTask)>,
    /// `tool.result` speaks by call id, everything else by task id.
    pub call_to_task: std::collections::HashMap<String, String>,
    pub terminal: Option<Terminal>,
}

impl TurnState {
    fn task(&mut self, id: &str) -> Option<&mut ToolTask> {
        self.tasks.iter_mut().find(|(k, _)| k == id).map(|(_, t)| t)
    }

    fn propose(&mut self, id: &str, name: &str) {
        if self.task(id).is_none() {
            let name = if name.is_empty() { "tool" } else { name };
            self.tasks.push((id.to_string(), ToolTask { name: name.to_string(), ..Default::default() }));
        }
    }

    /// The first open tool call silent for longer than `cap_ms`.
    pub fn stalled_step(&self, now: i64, cap_ms: i64) -> Option<&str> {
        self.tasks.iter().map(|(_, t)| t).find(|t| t.started && !t.closed && t.started_at.is_some_and(|at| now - at > cap_ms)).map(|t| t.name.as_str())
    }

    /// Feeds one event to the sink. Returns the text it surfaced, which the
    /// caller appends to `full_text`. Unknown kinds are ignored.
    pub fn route(&mut self, event: &Value, sink: &dyn StreamSink, full_text: &str) -> Option<String> {
        let kind = event["payload_type"].as_str().filter(|k| !k.is_empty())?;
        let payload = &event["payload"];
        if !payload.is_object() && !payload.is_array() {
            return None;
        }
        if kind == "run.output.delta" {
            let text = payload["text"].as_str().filter(|t| !t.is_empty())?;
            sink.event(StreamEvent::TextDelta { text: text.to_string(), full_text: format!("{full_text}{text}") });
            return Some(text.to_string());
        }
        if kind.starts_with("run.terminal.") {
            // Recorded only: the close of the child owns the verdict.
            self.terminal = Some(extract_terminal(payload, kind));
        } else if kind == "run.model.configured" {
            if let Some(model) = payload["model_id"].as_str().filter(|m| !m.is_empty()) {
                self.model = Some(model.to_string());
            }
        } else if kind.starts_with("task.lifecycle.") {
            self.route_task(kind, payload, sink);
        } else if kind == "tool.result" {
            self.route_result(payload, sink);
        }
        None
    }

    fn route_result(&mut self, payload: &Value, sink: &dyn StreamSink) {
        let call_id = payload["call_id"].as_str();
        let facts = &payload["correlation_facts"];
        let name = facts["tool_name"].as_str().filter(|n| !n.is_empty()).unwrap_or("tool");
        let failed = facts["outcome"].as_str().unwrap_or("") != "success";
        let text = payload["text"].as_str().unwrap_or("");
        let call_id = call_id.filter(|c| !c.is_empty());
        let linked = call_id.and_then(|c| self.call_to_task.get(c)).filter(|t| !t.is_empty()).cloned();
        // A call announced from its result alone is keyed by the call id.
        let key = linked.clone().or_else(|| call_id.map(String::from));
        if let Some(key) = &key {
            if let Some(task) = self.task(key) {
                if task.closed {
                    return;
                }
                task.closed = true;
                let id = key.clone();
                if !task.started {
                    task.started = true;
                    sink.event(started(&id, &task.name));
                }
                let result = if text.is_empty() { task.text.clone() } else { text.to_string() };
                sink.event(finished(&id, result, failed));
                return;
            }
        }
        let id = call_id.map(String::from).unwrap_or_else(random_uuid);
        sink.event(started(&id, name));
        sink.event(finished(&id, text.to_string(), failed));
        self.tasks.push((id, ToolTask { name: name.to_string(), text: text.to_string(), started: true, closed: true, started_at: None }));
    }

    fn route_task(&mut self, kind: &str, payload: &Value, sink: &dyn StreamSink) {
        let inner = &payload["event"];
        if !inner.is_object() && !inner.is_array() {
            return;
        }
        let Some(id) = payload["task_id"].as_str().or_else(|| inner["task_id"].as_str()).filter(|i| !i.is_empty()) else { return };
        if kind == "task.lifecycle.proposed" {
            if let Some(name) = inner["task_kind"].as_str().and_then(|k| k.strip_prefix("tool.")) {
                self.propose(id, name);
            }
            return;
        }
        if kind == "task.lifecycle.side_effect_intent" {
            if let Some(name) = inner["operation"].as_str().and_then(|o| o.strip_prefix("tool:")) {
                self.propose(id, name);
                if let Some(call) = inner["idempotency_key"].as_str().and_then(|k| k.strip_prefix("tool:")) {
                    self.call_to_task.insert(call.to_string(), id.to_string());
                }
            }
            return;
        }
        // A model turn or a reminder is not a tool, and its failure is not the turn's.
        let Some(task) = self.task(id).filter(|t| !t.closed) else { return };
        let announce = |task: &mut ToolTask| {
            if !task.started {
                task.started = true;
                sink.event(started(id, &task.name));
            }
        };
        match kind {
            "task.lifecycle.started" => {
                if !task.started {
                    task.started_at = Some(topics_server_core::js::now_ms());
                    announce(task);
                }
            }
            "task.lifecycle.output" => {
                if let Some(chunk) = inner["chunk"].as_str().filter(|c| !c.is_empty()) {
                    task.started_at = Some(topics_server_core::js::now_ms());
                    task.text.push_str(chunk);
                    sink.event(StreamEvent::ToolUpdate { tool_call_id: id.to_string(), partial_result: task.text.clone() });
                }
            }
            "task.lifecycle.completed" => {
                task.closed = true;
                announce(task);
                sink.event(finished(id, task.text.clone(), false));
            }
            "task.lifecycle.failed" => {
                task.closed = true;
                announce(task);
                sink.event(finished(id, error_text(&inner["reason"]), true));
            }
            _ => {}
        }
    }
}

fn started(id: &str, name: &str) -> StreamEvent {
    StreamEvent::ToolStart { tool_call_id: id.to_string(), name: name.to_string(), args: None }
}

fn finished(id: &str, result: String, is_error: bool) -> StreamEvent {
    StreamEvent::ToolResult { tool_call_id: id.to_string(), result, is_error: Some(is_error) }
}

/// The id to resume, when the stored one still has its log.
pub fn resume_id(stored: Option<&str>, log_exists: bool) -> Option<&str> {
    stored.filter(|id| !id.is_empty() && log_exists)
}

fn home(env: &Env) -> &Path {
    Path::new(js::truthy(env, "HOME").unwrap_or(""))
}

/// Does the CLI still hold this session's log? Without the guard it would
/// re-create an empty session under the old id. A layout we do not recognise
/// answers yes: the failed resume then falls back.
pub fn session_log_exists(env: &Env, session_id: &str) -> bool {
    let data = js::truthy(env, "XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home(env).join(".local/share"));
    let root = data.join("muse/sessions/.msp-view-v1");
    // An id is never an absolute path: joined as text, as Node joins it.
    !root.exists() || root.join(session_id.trim_start_matches(std::path::is_separator)).exists()
}

pub fn auth_path(env: &Env) -> PathBuf {
    match js::truthy(env, "MUSE_AUTH_PATH") {
        Some(path) => PathBuf::from(path),
        None => super::mcp_config::real_config_dir(env).join("auth.json"),
    }
}

/// An API key or a stored login. Reads the structure only: the file carries
/// personal data that must never be logged.
pub fn has_stored_session(env: &Env, auth: &Path) -> bool {
    if js::truthy(env, "META_API_KEY").is_some() {
        return true;
    }
    let Ok(bytes) = std::fs::read(auth) else { return false };
    let Ok(parsed) = serde_json::from_str::<Value>(&String::from_utf8_lossy(&bytes)) else { return false };
    parsed["providers"]["meta"]["mechanism"].as_str().is_some_and(|m| !m.is_empty())
}

const ENV_ALLOWLIST: &[&str] = &[
    "PATH", "HOME", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "NODE_ENV", "TZ", "USER", "SHELL", "TMPDIR",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "META_API_KEY", "MUSE_AUTH_PATH",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
];

/// The environment the CLI is given.
pub fn safe_env(env: &Env) -> Env {
    let mut out: Env = ENV_ALLOWLIST.iter().filter_map(|k| Some((k.to_string(), js::truthy(env, k)?.to_string()))).collect();
    // The person's own tools live in ~/bin, which a service's PATH lacks.
    if let Some(home) = js::truthy(env, "HOME") {
        let delimiter = if cfg!(windows) { ';' } else { ':' };
        let user_bin = topics_server_core::paths::text(&Path::new(home).join("bin"));
        let path = out.get("PATH").cloned().unwrap_or_default();
        let mut parts: Vec<&str> = path.split(delimiter).filter(|p| !p.is_empty()).collect();
        if !parts.contains(&user_bin.as_str()) {
            parts.push(&user_bin);
            out.insert("PATH".into(), parts.join(&delimiter.to_string()));
        }
    }
    out
}
