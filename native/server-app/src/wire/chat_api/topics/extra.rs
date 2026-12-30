//! `POST /api/topics/:id/auto-name` (`server/routes/autoname.ts`).

use std::future::Future;
use std::pin::pin;
use std::sync::Arc;
use std::task::{Context, Waker};

use serde_json::{json, Value};
use topics_server_chat_api::ports::TopicsPorts;
use topics_server_chat_around::autoname::{handle_auto_name, run_naming, NamingClaims, NamingJob};
use topics_server_chat_around::ports::{AutoNameHost, Request, Thrown};
use topics_server_chat_around::utils::topics::{save_single_topic, topic_by_id};
use topics_server_providers::api::{ChatMessage, ChatRole, CompletionOptions, Provider};
use topics_server_providers::registry::resolve::{resolve_topic_provider, RegistryLookup, TopicChoice};
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_providers::registry::Registry;

use super::host::{Codec, Host};
use super::ports::Ports;
use crate::wire::providers::ChatRouting;

struct Naming<'a> {
    host: &'a Host,
    claims: Arc<NamingClaims>,
    /// The model's answer, asked before the job runs.
    said: Result<String, String>,
}

impl<'a> Naming<'a> {
    fn new(host: &'a Host, said: Result<String, String>) -> Self {
        Self { claims: host.app.services.get_or_put(NamingClaims::default), host, said }
    }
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
    fn rewrite_topic(&self, id: &str, change: impl FnOnce(Value) -> Option<Value> + Send + 'static) -> Result<Option<Value>, Thrown> {
        let id = id.to_string();
        // The writer is one: nothing else is written between this read and this save.
        let written = self.host.write(move |db| {
            let Some(topic) = topic_by_id(db, &Codec, &id)?.and_then(change) else { return Ok(None) };
            save_single_topic(db, &topic)?;
            Ok(Some(topic))
        });
        self.host.failure().map_or(Ok(written.flatten()), |(_, why)| Err(Thrown(why)))
    }
    fn naming_claims(&self) -> &NamingClaims {
        &self.claims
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

/// The engine of a chat (`resolveProvider`), with the chats routed through
/// Topics on the engine their turns use.
fn namer(host: &Host, topic: Option<&Value>) -> Option<Arc<dyn Provider>> {
    let registry = host.app.services.find::<Registry>()?;
    let text = |name: &str| topic.and_then(|t| t[name].as_str()).map(str::to_string);
    let choice = topic.map(|t| TopicChoice { provider: text("provider"), model: text("model"), topics_routing: t["topicsRouting"].as_bool() });
    let snapshots = host.app.services.find::<SnapshotManager>();
    let lookup = RegistryLookup { registry: &registry, snapshot: move || snapshots.as_ref().map_or(Value::Null, |s| s.snapshot()) };
    match resolve_topic_provider(choice.as_ref(), &lookup, &ChatRouting) {
        Ok(provider) => Some(provider),
        Err(error) => {
            eprintln!("[AutoName] no engine for this chat: {error}");
            None
        }
    }
}

/// One completion by the topic's provider, then the name it gave. With no
/// engine the try is spent all the same, as on Bun.
fn name_later(host: &Host, job: NamingJob) {
    let provider = namer(host, host.topic_by_id(&job.topic_id).as_ref());
    let (app, ctx) = (host.app.clone(), host.ctx.clone());
    let runtime = tokio::runtime::Handle::current();
    runtime.clone().spawn(async move {
        let said = match provider {
            Some(provider) => complete(provider, &job).await,
            None => Err("no provider".into()),
        };
        let done = tokio::task::spawn_blocking(move || {
            let host = Host::new(&app, ctx);
            let naming = Naming::new(&host, said);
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
    match handle_auto_name(&request, &Naming::new(host, Err("not asked".into()))) {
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
