//! What one turn holds: the database, the provider serving it, the client that
//! reads it. Both halves of the engine speak to the server through this.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use axum::http::{header, HeaderMap};
use serde_json::Value;
use tokio::sync::mpsc::UnboundedSender;
use tokio::task::JoinHandle;
use topics_server_chat::api::{TurnEnded, TurnLedger, TurnSteer};
use topics_server_chat_api::api::TurnMessage;
use topics_server_chat_around::human_wait::HumanWaitLedger;
use topics_server_chat_around::utils::topics::{topic_by_id, topic_by_session_key};
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_prompt::service::PromptService;
use topics_server_prompt::{Thread, ThreadError};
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

/// The parts of a turn that appear as it goes.
#[derive(Default)]
pub(super) struct Live {
    pub provider: Option<Arc<dyn Provider>>,
    pub handler: Option<Handler>,
    pub inbox: Option<UnboundedSender<TurnMessage>>,
    pub sse: Option<UnboundedSender<Vec<u8>>>,
    pub ping: Option<JoinHandle<()>>,
    pub http: Option<HttpStream>,
    pub wait: HumanWaitLedger,
}

pub(super) struct Ports {
    pub app: Arc<App>,
    pub prompt: Arc<PromptService>,
    /// This turn's own connection: its calls are synchronous and run off the runtime's workers.
    db: Mutex<Connection>,
    pub headers: HeaderMap,
    /// The paired device that asks, `None` on this computer.
    pub device: Option<String>,
    /// A request the server built itself: it carries no `Host`.
    pub internal: bool,
    pub live: Mutex<Live>,
}

impl Ports {
    pub fn new(app: Arc<App>, headers: HeaderMap, loopback: bool, device: Option<String>) -> Result<Self, String> {
        let prompt = app.services.find::<PromptService>().ok_or("not wired: server-prompt::PromptService")?;
        let path = app
            .ctx
            .db
            .read_blocking(|db| Ok(db.path().map(str::to_string)))
            .map_err(|e| e.to_string())?
            .filter(|p| !p.is_empty())
            .ok_or("the database has no file")?;
        let db = Connection::open(path).map_err(|e| e.to_string())?;
        db.busy_timeout(std::time::Duration::from_secs(10)).map_err(|e| e.to_string())?;
        db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
        let internal = loopback && !headers.contains_key(header::HOST);
        Ok(Self { app, prompt, db: Mutex::new(db), headers, device, internal, live: Mutex::default() })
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
