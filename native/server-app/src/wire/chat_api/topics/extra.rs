//! `POST /api/topics/:id/auto-name` (`server/routes/autoname.ts`).

use std::future::Future;

use serde_json::{json, Value};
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
