//! What one turn holds: the database, the provider serving it, the client that
//! reads it. Both halves of the engine speak to the server through this.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use axum::http::HeaderMap;
use serde_json::{json, Value};
use tokio::sync::mpsc::UnboundedSender;
use tokio::task::JoinHandle;
use topics_server_chat::api::{Registration, TurnEnded, TurnLedger, TurnSteer, TurnWriter};
use topics_server_chat_api::api::TurnMessage;
use topics_server_chat_around::human_wait::HumanWaitLedger;
use topics_server_chat_around::utils::topics::{topic_by_id, topic_by_session_key};
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_prompt::service::PromptService;
use topics_server_prompt::{Rollback, Thread, ThreadError};
use topics_server_providers::registry::Registry;
use topics_server_providers::{Handler, HttpStream, Provider};

use super::super::topics::host::Host;
use crate::App;

/// Says once per process that a neighbour is missing: nothing is hidden, and a
/// frame per chunk would drown the log.
pub(super) fn skipped(what: &str) {
    static SEEN: Mutex<Option<HashSet<String>>> = Mutex::new(None);
    if lock(&SEEN).get_or_insert_default().insert(what.to_string()) {
        eprintln!("[solo] not wired: {what} (skipped)");
    }
}

pub(super) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The row of a live turn and what has arrived since it was last written.
#[derive(Default)]
pub(super) struct Unsaved {
    pub session_key: String,
    pub row_id: String,
    /// The timeline and the text as they were last written.
    pub blocks: Vec<Value>,
    pub written: String,
    /// The text and the reasoning as they are now.
    pub content: String,
    pub thinking: String,
}

impl Unsaved {
    /// The timeline with the text that came after the last write.
    pub(super) fn timeline(&self) -> Vec<Value> {
        let mut blocks = self.blocks.clone();
        let Some(tail) = self.content.strip_prefix(&self.written).filter(|t| !t.is_empty()) else { return blocks };
        match blocks.last_mut().filter(|b| b["kind"] == "text") {
            Some(last) => last["text"] = format!("{}{tail}", last["text"].as_str().unwrap_or_default()).into(),
            None => blocks.push(json!({ "kind": "text", "text": tail })),
        }
        blocks
    }
}

/// Writes the text that only lives in memory; synchronous, so it works while the
/// runtime is stopping.
pub(super) struct Writer {
    pub unsaved: Arc<Mutex<Unsaved>>,
    pub prompt: Arc<PromptService>,
    pub path: String,
}

impl TurnWriter for Writer {
    fn flush(&self) -> Result<(), String> {
        let unsaved = lock(&self.unsaved);
        if unsaved.row_id.is_empty() || unsaved.content == unsaved.written {
            return Ok(());
        }
        let db = Connection::open(&self.path).map_err(|e| e.to_string())?;
        db.busy_timeout(std::time::Duration::from_secs(5)).map_err(|e| e.to_string())?;
        let mut patch = serde_json::Map::new();
        patch.insert("content".into(), unsaved.content.clone().into());
        patch.insert("blocks".into(), Value::Array(unsaved.timeline()));
        if !unsaved.thinking.is_empty() {
            patch.insert("thinking".into(), unsaved.thinking.clone().into());
        }
        self.prompt.thread(&db).update_last_message(&unsaved.session_key, &patch, Some(&unsaved.row_id)).map(drop).map_err(|e| e.to_string())
    }

    fn row_id(&self) -> Option<String> {
        Some(lock(&self.unsaved).row_id.clone()).filter(|id| !id.is_empty())
    }
}

/// The parts of a turn that appear as it goes.
#[derive(Default)]
pub(super) struct Live {
    pub provider: Option<Arc<dyn Provider>>,
    pub handler: Option<Handler>,
    pub inbox: Option<UnboundedSender<TurnMessage>>,
    pub sse: Option<UnboundedSender<Vec<u8>>>,
    pub ping: Option<JoinHandle<()>>,
    pub http: Option<HttpStream>,
    /// The row the gateway consumer writes `http` into.
    pub gateway: Option<String>,
    /// The goal loop's decision on the turn that just ended.
    pub goal: Option<JoinHandle<String>>,
    pub wait: HumanWaitLedger,
    pub flush: Option<Registration>,
    /// Takes back the context marked as sent, for a send that never reached the engine.
    pub inline_mark: Option<Rollback>,
}

pub(super) struct Ports {
    pub app: Arc<App>,
    pub prompt: Arc<PromptService>,
    /// This turn's own connection: its calls are synchronous and run off the runtime's workers.
    db: Mutex<Connection>,
    pub headers: HeaderMap,
    /// The paired device that asks, `None` on this computer.
    pub device: Option<String>,
    /// A guest of a shared chat: never whoever administers the machine.
    pub guest: bool,
    /// A request the server built itself (`ServerBuilt`).
    pub internal: bool,
    pub live: Mutex<Live>,
    /// The body as it stands, for whoever has to write it without the turn.
    pub unsaved: Arc<Mutex<Unsaved>>,
}

impl Ports {
    pub fn new(app: Arc<App>, headers: HeaderMap, device: Option<String>, guest: bool, internal: bool) -> Result<Self, String> {
        let prompt = app.services.find::<PromptService>().ok_or("not wired: server-prompt::PromptService")?;
        let path = app
            .ctx
            .db
            .read_blocking(|db| Ok(db.path().map(str::to_string)))
            .map_err(|e| e.to_string())?
            .filter(|p| !p.is_empty())
            .ok_or("the database has no file")?;
        let mut db = Connection::open(path).map_err(|e| e.to_string())?;
        db.busy_timeout(std::time::Duration::from_secs(10)).map_err(|e| e.to_string())?;
        db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
        // As the writer of `server-core`: a transaction that reads first must still write.
        db.set_transaction_behavior(topics_server_core::rusqlite::TransactionBehavior::Immediate);
        Ok(Self { app, prompt, db: Mutex::new(db), headers, device, guest, internal, live: Mutex::default(), unsaved: Arc::default() })
    }

    /// `detectLocalhostAutoNav`: the browser pane follows a dev server the
    /// assistant mentions, once per chat.
    pub fn localhost_auto_nav(&self, content: &str, topic: Option<&Value>) {
        let Some(topic) = topic else { return };
        let Some(id) = topic["id"].as_str() else { return };
        let state = super::router_state(&self.app);
        if lock(&state.navigated).contains(id) || !content.contains("localhost:") {
            return;
        }
        let port = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(3333);
        let Some(url) = topics_server_chat_api::topics::detect_localhost_auto_nav(content, port) else { return };
        println!("[Browser] Auto-navigate via localhost detection: {url}");
        let context = topic["browserState"]["contextId"].as_str().filter(|c| !c.is_empty()).unwrap_or(id);
        self.publish(json!({ "type": "browser:navigate", "topicId": id, "contextId": context, "url": url }));
        lock(&state.navigated).insert(id.to_string());
    }

    pub fn header(&self, name: &str) -> Option<String> {
        self.headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_string)
    }

    pub fn host(&self) -> Host {
        Host::new(&self.app, self.app.ctx.clone())
    }

    /// One statement or a few on the turn's connection; a failure is logged.
    pub fn db<T>(&self, what: &str, work: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Option<T> {
        match work(&lock(&self.db)) {
            Ok(value) => Some(value),
            Err(error) => {
                eprintln!("[chat] {what}: {error}");
                None
            }
        }
    }

    pub fn thread_result<T>(&self, work: impl FnOnce(&Thread<'_>) -> Result<T, ThreadError>) -> Result<T, String> {
        let db = lock(&self.db);
        work(&self.prompt.thread(&db)).map_err(|e| e.to_string())
    }

    pub fn thread<T>(&self, what: &str, work: impl FnOnce(&Thread<'_>) -> Result<T, ThreadError>) -> Option<T> {
        self.thread_result(work).map_err(|error| eprintln!("[chat] {what}: {error}")).ok()
    }

    pub fn topic_by_session_key(&self, key: &str) -> Option<Value> {
        self.db("topic by session", |db| topic_by_session_key(db, &crate::wire::chat_api::turn::Codec, key))?
    }

    pub fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.db("topic by id", |db| topic_by_id(db, &crate::wire::chat_api::turn::Codec, id))?
    }

    pub fn publish(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }

    pub fn registry(&self) -> Result<Arc<Registry>, String> {
        self.app.services.find::<Registry>().ok_or_else(|| "not wired: server-providers::Registry".to_string())
    }

    pub fn provider_named(&self, name: &str) -> Option<Arc<dyn Provider>> {
        self.app.services.find::<Registry>()?.try_get(Some(name))
    }

    pub fn provider(&self) -> Option<Arc<dyn Provider>> {
        lock(&self.live).provider.clone()
    }

    pub fn ledger(&self) -> Option<Arc<Mutex<TurnLedger>>> {
        self.app.services.find::<Mutex<TurnLedger>>()
    }

    pub fn steer(&self) -> Option<Arc<TurnSteer>> {
        self.app.services.find::<TurnSteer>()
    }

    pub fn turn_ends(&self) -> Option<Arc<TurnEnded>> {
        self.app.services.find::<TurnEnded>()
    }

    pub fn queue_sse(&self, chunk: Vec<u8>) {
        if let Some(sse) = &lock(&self.live).sse {
            // The reader is gone: the turn goes on, its row is what matters.
            let _ = sse.send(chunk);
        }
    }

    pub fn close_sse(&self) {
        let mut live = lock(&self.live);
        if let Some(ping) = live.ping.take() {
            ping.abort();
        }
        live.sse = None;
    }

    pub fn now(&self) -> i64 {
        now_ms()
    }

    pub fn session_context_tokens(&self, key: &str) -> i64 {
        self.db("compactions", |db| {
            db.query_row("SELECT COUNT(*) FROM compaction_markers WHERE session_key = ?", [key], |r| r.get(0)).optional()
        })
        .flatten()
        .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_text_that_came_after_the_last_write_joins_the_timeline_once() {
        let mut unsaved = Unsaved { blocks: vec![json!({ "kind": "text", "text": "a b " })], written: "a b ".into(), content: "a b c".into(), ..Unsaved::default() };
        assert_eq!(unsaved.timeline(), [json!({ "kind": "text", "text": "a b c" })]);
        unsaved.blocks = vec![json!({ "kind": "tool" })];
        assert_eq!(unsaved.timeline(), [json!({ "kind": "tool" }), json!({ "kind": "text", "text": "c" })]);
        unsaved.written = unsaved.content.clone();
        assert_eq!(unsaved.timeline(), [json!({ "kind": "tool" })]);
    }
}
