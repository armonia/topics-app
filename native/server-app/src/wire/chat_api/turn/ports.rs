//! What one turn holds: the database, the provider serving it, the client that
//! reads it. Both halves of the engine speak to the server through this.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use axum::http::HeaderMap;
use serde_json::{json, Value};
use tokio::sync::mpsc::UnboundedSender;
use tokio::task::JoinHandle;
use topics_server_agents_around::terminals::sse_ping::SseNudge;
use topics_server_chat::api::{is_open_tool, Registration, TurnEnded, TurnLedger, TurnSteer, TurnWriter};
use topics_server_chat_api::api::TurnMessage;
use topics_server_chat_around::block_persist_throttle::{BlockPersistThrottle, WriteError};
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
    /// The timeline as the turn last handed it over, and the text it holds.
    pub blocks: Arc<Vec<Value>>,
    pub written: String,
    /// The text and the reasoning as they are now.
    pub content: String,
    pub thinking: String,
    /// Halfway through a replay: the text and the reasoning of the whole row.
    pub replayed: Option<(String, String)>,
    /// What the timeline is worth, near enough: it decides when, never what.
    pub size: f64,
    /// The next write carries the text too. Sticky: a deferred save must not lose it.
    pub owes_text: bool,
    /// The text and the reasoning on the row, by length: they only grow.
    pub on_row: (usize, usize),
    /// The row holds a timeline.
    pub has_blocks: bool,
    /// The timeline holds every call and `tool_calls` was emptied: nothing to write there.
    pub calls_mirrored: bool,
    /// A tool of the timeline waits for a person.
    pub asking: bool,
}

impl Unsaved {
    fn tail(&self) -> &str {
        self.content.strip_prefix(&self.written).unwrap_or_default()
    }

    /// The timeline with the text that came after the last hand-over.
    pub(super) fn timeline(&self) -> Vec<Value> {
        let mut blocks = self.blocks.to_vec();
        let tail = self.tail();
        if tail.is_empty() {
            return blocks;
        }
        match blocks.last_mut().filter(|b| b["kind"] == "text") {
            Some(last) => last["text"] = format!("{}{tail}", last["text"].as_str().unwrap_or_default()).into(),
            None => blocks.push(json!({ "kind": "text", "text": tail })),
        }
        blocks
    }

    fn text(&self) -> (String, String) {
        match &self.replayed {
            Some((content, thinking)) => (format!("{content}{}", self.tail()), thinking.clone()),
            None => (self.content.clone(), self.thinking.clone()),
        }
    }

    fn lengths(&self) -> (usize, usize) {
        (self.content.len(), self.thinking.len())
    }
}

type BodyWrite = Box<dyn FnMut() -> Result<(), WriteError> + Send>;

struct Pace {
    throttle: BlockPersistThrottle<BodyWrite>,
    /// A task sleeps until the deferred write is due.
    armed: bool,
}

/// The one door through which the body of a turn reaches its row
/// (`server/lib/turn-body-persist.ts`). Synchronous, so it works while the runtime
/// is stopping. Whoever holds `pace` may take `unsaved`, never the other way round.
pub(super) struct TurnBodyRow {
    pub unsaved: Arc<Mutex<Unsaved>>,
    pace: Mutex<Pace>,
}

fn write_body(unsaved: &Mutex<Unsaved>, prompt: &PromptService, path: &str, own: &mut Option<Connection>) -> Result<(), WriteError> {
    let failed = |message: String| WriteError { busy: message.contains("locked") || message.contains("busy"), message };
    if own.is_none() {
        let db = Connection::open(path).map_err(|e| failed(e.to_string()))?;
        db.busy_timeout(std::time::Duration::from_secs(5)).map_err(|e| failed(e.to_string()))?;
        *own = Some(db);
    }
    let Some(db) = own.as_ref() else { return Ok(()) };
    let (session_key, row_id, patch, with_text, lengths) = {
        let mut unsaved = lock(unsaved);
        let with_text = std::mem::take(&mut unsaved.owes_text);
        let mut patch = serde_json::Map::new();
        patch.insert("blocks".into(), Value::Array(unsaved.timeline()));
        if with_text {
            let (content, thinking) = unsaved.text();
            patch.insert("content".into(), content.into());
            if !thinking.is_empty() {
                patch.insert("thinking".into(), thinking.into());
            }
        }
        (unsaved.session_key.clone(), unsaved.row_id.clone(), patch, with_text, unsaved.lengths())
    };
    let written = prompt.thread(db).update_last_message(&session_key, &patch, Some(&row_id));
    let mut unsaved = lock(unsaved);
    if let Err(error) = written {
        unsaved.owes_text |= with_text;
        return Err(failed(error.to_string()));
    }
    unsaved.has_blocks |= patch["blocks"].as_array().is_some_and(|b| !b.is_empty());
    if with_text {
        unsaved.on_row = lengths;
    }
    Ok(())
}

impl TurnBodyRow {
    pub fn new(prompt: Arc<PromptService>, path: String) -> Self {
        let unsaved: Arc<Mutex<Unsaved>> = Arc::default();
        let (body, mut own) = (unsaved.clone(), None);
        let write: BodyWrite = Box::new(move || write_body(&body, &prompt, &path, &mut own));
        Self { unsaved, pace: Mutex::new(Pace { throttle: BlockPersistThrottle::new(write), armed: false }) }
    }

    /// Writes the body, now or when the throttle says so.
    pub fn persist(self: &Arc<Self>, force: bool) {
        let size = lock(&self.unsaved).size;
        let runtime = tokio::runtime::Handle::try_current().ok();
        let mut pace = lock(&self.pace);
        // Without a runtime nobody would come back for a deferred write.
        if let Err(error) = pace.throttle.persist(size, force || runtime.is_none(), now_ms()) {
            eprintln!("[chat] persist the turn: {}", error.message);
        }
        let (Some(runtime), Some(mut due), false) = (runtime, pace.throttle.next_due(), pace.armed) else { return };
        pace.armed = true;
        let body = self.clone();
        runtime.spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis((due - now_ms()).max(0) as u64)).await;
                let late = body.clone();
                match tokio::task::spawn_blocking(move || late.tick()).await {
                    Ok(Some(next)) => due = next,
                    _ => return,
                }
            }
        });
    }

    /// The timer. Answers when to come back, if it must.
    fn tick(&self) -> Option<i64> {
        let mut pace = lock(&self.pace);
        if let Err(error) = pace.throttle.tick(now_ms()) {
            eprintln!("[chat] persist the turn: {}", error.message);
        }
        let next = pace.throttle.next_due();
        pace.armed = next.is_some();
        next
    }

    /// Drops the write still owed: the caller writes the row whole.
    pub fn dispose(&self) {
        let mut pace = lock(&self.pace);
        pace.throttle.dispose();
        let mut unsaved = lock(&self.unsaved);
        unsaved.owes_text = false;
        unsaved.on_row = unsaved.lengths();
    }
}

impl TurnWriter for TurnBodyRow {
    /// Only when the row is behind: readers come at every socket and every history read.
    fn flush(&self) -> Result<(), String> {
        let mut pace = lock(&self.pace);
        let size = {
            let mut unsaved = lock(&self.unsaved);
            if unsaved.row_id.is_empty() || (!pace.throttle.has_pending() && unsaved.on_row == unsaved.lengths()) {
                return Ok(());
            }
            unsaved.owes_text = true;
            unsaved.size
        };
        pace.throttle.persist(size, true, now_ms()).map_err(|e| e.message)
    }

    fn row_id(&self) -> Option<String> {
        Some(lock(&self.unsaved).row_id.clone()).filter(|id| !id.is_empty())
    }

    /// Only work is written: a body of banners alone is not a turn that produced something.
    fn stop(&self) -> Result<(), String> {
        let worked = {
            let unsaved = lock(&self.unsaved);
            unsaved.lengths() != (0, 0) || unsaved.blocks.iter().any(|b| b["kind"] != "woken" && b["kind"] != "ripreso")
        };
        let written = if worked { self.flush() } else { Ok(()) };
        self.dispose();
        written
    }

    /// A route wrote this tool on the row: a deferred write must not undo it.
    fn patch_tool(&self, tool_call_id: &str, patch: &Value) -> Result<(), String> {
        let mut unsaved = lock(&self.unsaved);
        if !is_open_tool(&unsaved.blocks, tool_call_id) {
            return Ok(());
        }
        let call = Arc::make_mut(&mut unsaved.blocks).iter_mut().find(|b| b["kind"] == "tool" && b["toolCall"]["id"] == tool_call_id).and_then(|b| b["toolCall"].as_object_mut());
        if let (Some(call), Some(patch)) = (call, patch.as_object()) {
            call.extend(patch.iter().map(|(key, value)| (key.clone(), value.clone())));
        }
        Ok(())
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
    /// Behind every write of `sse`, while the stream stays quiet.
    pub nudge: Option<SseNudge>,
    pub http: Option<HttpStream>,
    /// The row the gateway consumer writes `http` into.
    pub gateway: Option<String>,
    /// The goal loop's decision on the turn that just ended.
    pub goal: Option<JoinHandle<String>>,
    pub wait: HumanWaitLedger,
    pub flush: Option<Registration>,
    /// Takes back the context marked as sent, for a send that never reached the engine.
    pub inline_mark: Option<Rollback>,
    /// The row a re-adopted turn took back, by its id.
    pub adopted: Option<(String, Arc<topics_server_chat_around::reattach_merge::AdoptedRow>)>,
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
    /// The body as it stands, and the pace it is written at.
    pub body: Arc<TurnBodyRow>,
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
        let mut db = Connection::open(&path).map_err(|e| e.to_string())?;
        db.busy_timeout(std::time::Duration::from_secs(10)).map_err(|e| e.to_string())?;
        db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
        // As the writer of `server-core`: a transaction that reads first must still write.
        db.set_transaction_behavior(topics_server_core::rusqlite::TransactionBehavior::Immediate);
        let body = Arc::new(TurnBodyRow::new(prompt.clone(), path));
        Ok(Self { app, prompt, db: Mutex::new(db), headers, device, guest, internal, live: Mutex::default(), body })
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

    /// A CLI engine with no stored session starts from nothing: whatever an
    /// earlier one was told is not in it, so it is also forgotten as sent.
    pub(super) fn starts_cli_session(&self, provider: &str, key: &str) -> bool {
        let sql = match provider {
            "claude-code" => "SELECT claude_session_id FROM claude_code_sessions WHERE session_key = ?",
            "codex" => "SELECT codex_thread_id FROM codex_sessions WHERE session_key = ?",
            _ => return false,
        };
        let stored = self.db("cli session", |db| db.query_row(sql, [key], |r| r.get::<_, Option<String>>(0)).optional());
        let new = stored.is_some_and(|row| row.flatten().is_none());
        if new {
            self.prompt.inline_sent.forget(key);
        }
        new
    }

    /// A write the database refused as busy, tried again until it lets go
    /// (`writeWhenFree` of `server/lib/sqlite-busy.ts`, with its waits).
    pub(super) fn write_when_free(&self, session_key: String, patch: serde_json::Map<String, Value>, row_id: Option<String>) {
        let (app, prompt) = (self.app.clone(), self.prompt.clone());
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        runtime.spawn(async move {
            let waits = [1u64, 2, 5, 10, 30].into_iter().chain(std::iter::repeat_n(60, 16));
            for wait in waits {
                tokio::time::sleep(Duration::from_secs(wait)).await;
                let (prompt, key, patch, row) = (prompt.clone(), session_key.clone(), patch.clone(), row_id.clone());
                let write = move |db: &Connection| Ok(prompt.thread(db).update_last_message(&key, &patch, row.as_deref()).map(drop).map_err(|e| e.to_string()));
                match app.ctx.db.write(write).await.map_err(|e| e.to_string()).and_then(|done| done) {
                    Ok(()) => return,
                    Err(error) if error.contains("locked") || error.contains("busy") => eprintln!("[chat] final write of {session_key}: still busy, {error}"),
                    Err(error) => return eprintln!("[chat] final write of {session_key}: {error}"),
                }
            }
            eprintln!("[chat] final write of {session_key}: given up, the database stayed busy");
        });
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
        let mut live = lock(&self.live);
        if let Some(sse) = &live.sse {
            // The reader is gone: the turn goes on, its row is what matters.
            let _ = sse.send(chunk);
            if let Some(nudge) = &mut live.nudge {
                nudge.touch();
            }
        }
    }

    /// No more comment lines: the turn is over. They hold the stream open too.
    pub fn stop_comments(&self) {
        let mut live = lock(&self.live);
        if let Some(ping) = live.ping.take() {
            ping.abort();
        }
        live.nudge = None;
    }

    pub fn close_sse(&self) {
        self.stop_comments();
        lock(&self.live).sse = None;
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

    /// @covers CHAT-PERSIST-03
    #[test]
    fn the_text_that_came_after_the_last_write_joins_the_timeline_once() {
        let mut unsaved = Unsaved { blocks: Arc::new(vec![json!({ "kind": "text", "text": "a b " })]), written: "a b ".into(), content: "a b c".into(), ..Unsaved::default() };
        assert_eq!(unsaved.timeline(), [json!({ "kind": "text", "text": "a b c" })]);
        unsaved.blocks = Arc::new(vec![json!({ "kind": "tool" })]);
        assert_eq!(unsaved.timeline(), [json!({ "kind": "tool" }), json!({ "kind": "text", "text": "c" })]);
        unsaved.written = unsaved.content.clone();
        assert_eq!(unsaved.timeline(), [json!({ "kind": "tool" })]);
    }
}
