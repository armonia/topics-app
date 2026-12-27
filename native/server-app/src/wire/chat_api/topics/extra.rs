//! `POST /api/topics/:id/auto-name` (`server/routes/autoname.ts`).

use std::future::Future;
use std::pin::pin;
use std::sync::Arc;
use std::task::{Context, Waker};

use serde_json::{json, Value};
use topics_server_chat_api::ports::TopicsPorts;
use topics_server_chat_around::autoname::{handle_auto_name, run_naming, NamingJob};
use topics_server_chat_around::ports::{AutoNameHost, Request, Thrown};
use topics_server_providers::api::{ChatMessage, ChatRole, CompletionOptions, Provider};

use super::host::Host;
use super::ports::{provider_for, Ports};

struct Naming<'a> {
    host: &'a Host,
    /// The model's answer, asked before the job runs.
    said: Result<String, String>,
}

impl Naming<'_> {
    fn ports(&self) -> Ports<'_> {
        Ports(self.host)
    }
}

impl AutoNameHost for Naming<'_> {
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.host.topic_by_id(id)
    }
    fn is_orchestrator_topic(&self, id: &str) -> bool {
        self.host.is_global_orchestrator_topic(id)
    }
    fn local_messages(&self, session_key: &str) -> Result<Vec<Value>, Thrown> {
        Ok(TopicsPorts::local_messages(&self.ports(), session_key))
    }
    fn detect_project_path(&self, messages: &[Value]) -> Option<String> {
        TopicsPorts::detect_project_path(&self.ports(), messages)
    }
    fn bind_topic_to_project(&self, topic: Value, dir: &str) -> Result<(), Thrown> {
        let id = topic["id"].as_str().unwrap_or_default();
        topics_server_chat_api::topics::projects::bind_topic_to_project(&self.ports(), id, dir, false, false);
        self.host.failure().map_or(Ok(()), |(_, why)| Err(Thrown(why)))
    }
    fn readable_answers(&self, content: &str) -> String {
        TopicsPorts::readable_answers(&self.ports(), content)
    }
    fn slugify(&self, name: &str) -> String {
        TopicsPorts::slugify(&self.ports(), name)
    }
    fn save_topic(&self, topic: &Value) -> Result<(), Thrown> {
        self.host.save_topic(topic);
        self.host.failure().map_or(Ok(()), |(_, why)| Err(Thrown(why)))
    }
    fn broadcast(&self, frame: Value) {
        self.host.broadcast(frame);
    }
    fn now_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }
    fn complete(&self, _topic_id: &str, _prompt: &str) -> impl Future<Output = Result<String, String>> + Send {
        std::future::ready(self.said.clone())
    }
}

/// One completion by the topic's provider, then the name it gave.
fn name_later(host: &Host, job: NamingJob) {
    let Some(provider) = provider_for(&host.app, host.topic_by_id(&job.topic_id).as_ref()) else {
        return host.skipped("server-providers::complete (chat name: no provider for this chat)");
    };
    let (app, ctx) = (host.app.clone(), host.ctx.clone());
    let runtime = tokio::runtime::Handle::current();
    runtime.clone().spawn(async move {
        let said = complete(provider, &job).await;
        let done = tokio::task::spawn_blocking(move || {
            let host = Host::new(&app, ctx);
            let naming = Naming { host: &host, said };
            // Its one await is the answer already here: one poll runs it.
            let done = pin!(run_naming(job, &naming)).poll(&mut Context::from_waker(Waker::noop()));
            debug_assert!(done.is_ready());
        });
        if let Err(error) = done.await {
            eprintln!("[AutoName] {error}");
        }
    });
}

async fn complete(provider: Arc<dyn Provider>, job: &NamingJob) -> Result<String, String> {
    let message = ChatMessage { role: ChatRole::User, content: job.prompt.clone() };
    let options = CompletionOptions { purpose: Some("chat-name".into()), session_key: Some(job.session_key.clone()), ..Default::default() };
    let answer = provider.complete(vec![message], options).await.map_err(|e| e.0)?;
    match answer.error {
        Some(error) => Err(error),
        None => Ok(answer.content),
    }
}

/// `(status, body)`; the title is asked to the model after the answer.
pub(super) fn auto_name(host: &Host, path: &str) -> (u16, Value) {
    let request = Request { method: "POST".into(), path: path.into(), headers: Vec::new(), body: Vec::new() };
    match handle_auto_name(&request, &Naming { host, said: Err("not asked".into()) }) {
        Ok(Some((answer, job))) => {
            if let Some(job) = job {
                name_later(host, job);
            }
            (answer.status, answer.body)
        }
        Ok(None) => (404, json!({ "error": "Not found" })),
        Err(why) => (500, json!({ "error": why.0 })),
    }
}
