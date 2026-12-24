//! `POST /api/topics/:id/auto-name` (`server/routes/autoname.ts`) and
//! `POST /api/transcripts/import` (`server/routes/transcript-import.ts`).

use std::future::Future;
use std::path::Path;

use serde_json::{json, Map, Value};
use topics_server_chat_api::ports::TopicsPorts;
use topics_server_chat_around::autoname::handle_auto_name;
use topics_server_chat_around::ports::{AutoNameHost, Request, Thrown};

use super::host::Host;
use super::ports::Ports;

impl AutoNameHost for Ports<'_> {
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.0.topic_by_id(id)
    }
    fn is_orchestrator_topic(&self, id: &str) -> bool {
        self.0.is_global_orchestrator_topic(id)
    }
    fn local_messages(&self, session_key: &str) -> Result<Vec<Value>, Thrown> {
        Ok(TopicsPorts::local_messages(self, session_key))
    }
    fn detect_project_path(&self, messages: &[Value]) -> Option<String> {
        TopicsPorts::detect_project_path(self, messages)
    }
    fn readable_answers(&self, content: &str) -> String {
        TopicsPorts::readable_answers(self, content)
    }
    fn slugify(&self, name: &str) -> String {
        TopicsPorts::slugify(self, name)
    }
    fn save_topic(&self, topic: &Value) -> Result<(), Thrown> {
        self.0.save_topic(topic);
        self.0.failure().map_or(Ok(()), |(_, why)| Err(Thrown(why)))
    }
    fn broadcast(&self, frame: Value) {
        self.0.broadcast(frame);
    }
    fn now_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }
    fn complete(&self, _topic_id: &str, _prompt: &str) -> impl Future<Output = Result<String, String>> + Send {
        std::future::ready(Err("not wired: server-providers::complete".into()))
    }
}

/// `(status, body)`. The title asked to the model after the answer is skipped until a provider completes.
pub(super) fn auto_name(host: &Host, path: &str) -> (u16, Value) {
    let request = Request { method: "POST".into(), path: path.into(), headers: Vec::new(), body: Vec::new() };
    match handle_auto_name(&request, &Ports(host)) {
        Ok(Some((answer, job))) => {
            if job.is_some() {
                host.skipped("server-providers::complete (chat name)");
            }
            (answer.status, answer.body)
        }
        Ok(None) => (404, json!({ "error": "Not found" })),
        Err(why) => (500, json!({ "error": why.0 })),
    }
}

pub(super) fn import_transcript(host: &Host, raw: &[u8]) -> (u16, Value) {
    let body: Value = serde_json::from_slice(raw).unwrap_or(Value::Null);
    let text = |k: &str| body[k].as_str().unwrap_or_default().to_string();
    let (provider, file) = (text("provider"), text("path"));
    let refused = |status: u16, error: String| (status, json!({ "error": error }));
    let store: &[&str] = match provider.as_str() {
        "claude-code" => &[".claude", "projects"],
        "jcode" => &[".jcode", "sessions"],
        "codex" => &[".codex", "sessions"],
        _ => return refused(400, format!("unknown provider: {provider}")),
    };
    if file.is_empty() || !Path::new(&file).exists() {
        return refused(404, "transcript not found".into());
    }
    let (Ok(real), Ok(root)) = (std::fs::canonicalize(&file), std::fs::canonicalize(&host.ctx.home)) else {
        return refused(404, "transcript not found".into());
    };
    let root = store.iter().fold(root, |p, part| p.join(part));
    if real == root || !real.starts_with(&root) {
        return refused(400, "transcript is outside the provider's session store".into());
    }
    let content = match std::fs::read(&real) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(error) => return refused(500, error.to_string()),
    };
    let messages = match provider.as_str() {
        "claude-code" => topics_server_mcp::transcript::parse_claude_transcript(&content),
        "jcode" => topics_server_mcp::transcript::parse_jcode_journal(&content, None),
        _ => {
            host.not_wired("server-mcp::parse_codex_rollout");
            return (501, Value::Null);
        }
    };
    let key = Some(text("sessionKey")).filter(|k| !k.is_empty()).unwrap_or_else(|| {
        let name = real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let name = [".journal.jsonl", ".jsonl", ".json"].iter().find_map(|end| name.strip_suffix(end)).unwrap_or(&name).to_string();
        format!("external:{provider}:{name}")
    });
    let rows: Vec<Map<String, Value>> = messages.iter().filter_map(|m| m.as_object().cloned()).collect();
    let count = rows.len();
    let target = key.clone();
    host.thread_write(move |t| t.save_local_messages(&target, &rows));
    (200, json!({ "sessionKey": key, "imported": count }))
}
