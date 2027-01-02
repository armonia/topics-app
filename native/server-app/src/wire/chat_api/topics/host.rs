//! What the topic and session routes share: database access from synchronous
//! port methods, the frames, and the thread and topic codecs of the neighbours.
//!
//! A host lives for one request. Port methods cannot return an error, so a
//! write that fails or a neighbour that is not there is recorded on the host
//! and the route answers it instead of the result of the crate.

use std::hash::{BuildHasher, RandomState};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use topics_server_chat::checks::global_orchestrator_session as orchestrator;
use topics_server_chat::external::chat_tools;
use topics_server_chat::turn::shared_message_blob;
use topics_server_chat_around::ports::{BlockRules, ColumnCodec, DetailSchema, TopicPorts, Warnings};
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{self, Connection, OpenFlags};
use topics_server_core::Ctx;
use topics_server_prompt::service::PromptService;
use topics_server_prompt::thread::{Thread, ThreadError};
use topics_server_shared::server::secret_redaction;
use topics_server_shared::shared::{lean_tool_call, tool_call_detail};

use crate::App;

pub(in crate::wire::chat_api) struct Host {
    pub app: Arc<App>,
    pub ctx: Ctx,
    /// The `retirements.reason` of an archive: `archive` is a person's (`services/retirement.ts`).
    pub retirement_reason: &'static str,
    /// The first thing that went wrong: `(status, sentence)`.
    failure: Mutex<Option<(u16, String)>>,
}

pub(in crate::wire::chat_api) fn uuid_v4() -> String {
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let half = || {
        let n = COUNT.fetch_add(1, Ordering::Relaxed);
        RandomState::new().hash_one((n, topics_server_core::js::now_ms()))
    };
    let bits = ((u128::from(half()) << 64) | u128::from(half())) & !(0xf << 76) & !(0x3 << 62) | (0x4 << 76) | (0x2 << 62);
    let hex = format!("{bits:032x}");
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

impl Host {
    pub fn new(app: &Arc<App>, ctx: Ctx) -> Self {
        Self { app: app.clone(), ctx, retirement_reason: "archive", failure: Mutex::default() }
    }

    fn record(&self, status: u16, why: String) {
        let mut failure = self.failure.lock().unwrap_or_else(|p| p.into_inner());
        if failure.is_none() {
            *failure = Some((status, why));
        }
    }

    pub fn failure(&self) -> Option<(u16, String)> {
        self.failure.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// A neighbour the answer depends on is not there.
    pub fn not_wired(&self, what: &str) {
        eprintln!("[solo] not wired: {what}");
        self.record(501, format!("not wired: {what}"));
    }

    /// A side effect that is skipped: the answer stands, the log says what was not done.
    pub fn skipped(&self, what: &str) {
        eprintln!("[solo] not wired: {what} (skipped)");
    }

    pub fn fail(&self, why: impl std::fmt::Display) {
        eprintln!("[chat-api] {why}");
        self.record(500, why.to_string());
    }

    pub fn read<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Option<T> {
        match self.ctx.db.read_blocking(query) {
            Ok(value) => Some(value),
            Err(error) => {
                self.fail(error);
                None
            }
        }
    }

    /// The one writer, from a blocking thread.
    pub fn write<T: Send + 'static>(&self, change: impl FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static) -> Option<T> {
        match tokio::runtime::Handle::current().block_on(self.ctx.db.write(change)) {
            Ok(value) => Some(value),
            Err(error) => {
                self.fail(error);
                None
            }
        }
    }

    /// A connection of this request's own, for the crate functions that take one
    /// while their ports read through the pool.
    pub fn open_reader(&self) -> Option<Connection> {
        let path = self.read(|db| Ok(db.path().map(str::to_string)))??;
        match Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX) {
            Ok(db) => Some(db),
            Err(error) => {
                self.fail(error);
                None
            }
        }
    }

    /// The one holder of the thread codecs and of the running streams.
    pub fn prompt(&self) -> Option<Arc<PromptService>> {
        let found = self.app.services.find::<PromptService>();
        if found.is_none() {
            self.not_wired("server-prompt::PromptService");
        }
        found
    }

    /// Reads of the message thread, on a reader of the pool: a page of history asks
    /// once per message, and a connection of its own reads the schema and every page
    /// from the file again.
    pub fn thread<T>(&self, work: impl FnOnce(&Thread<'_>) -> Result<T, ThreadError>) -> Option<T> {
        let prompt = self.prompt()?;
        match self.read(|db| Ok(work(&prompt.thread(db))))? {
            Ok(value) => Some(value),
            Err(error) => {
                self.fail(error);
                None
            }
        }
    }

    /// Writes of the message thread.
    pub fn thread_write<T: Send + 'static>(&self, work: impl FnOnce(&Thread<'_>) -> Result<T, ThreadError> + Send + 'static) -> Option<T> {
        let prompt = self.prompt()?;
        match self.write(move |db| Ok(work(&prompt.thread(db))))? {
            Ok(value) => Some(value),
            Err(error) => {
                self.fail(error);
                None
            }
        }
    }

    pub fn broadcast(&self, frame: Value) {
        self.ctx.events.publish(frame);
    }

    pub fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.read(|db| topics_server_chat_around::utils::topics::topic_by_id(db, &Codec, id))?
    }

    pub fn topic_by_session_key(&self, key: &str) -> Option<Value> {
        self.read(|db| topics_server_chat_around::utils::topics::topic_by_session_key(db, &Codec, key))?
    }

    pub fn save_topic(&self, topic: &Value) {
        let topic = topic.clone();
        self.write(move |db| topics_server_chat_around::utils::topics::save_single_topic(db, &topic));
    }

    pub fn daemon_token(&self) -> Option<String> {
        let path = topics_server_core::dirs::topics_home().join("daemon-state.json");
        let state: Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
        state["token"].as_str().filter(|t| !t.is_empty()).map(str::to_string)
    }

    /// `agentAuthOk`: the daemon token, as a bearer or in its own header.
    pub fn agent_auth_ok(&self, header: impl Fn(&str) -> Option<String>) -> bool {
        let Some(token) = self.daemon_token() else { return false };
        let same = |given: &str| topics_server_chat_around::utils::timing_safe_equal(given, &token);
        let bearer = header("authorization").and_then(|v| {
            let (scheme, value) = v.split_once(char::is_whitespace)?;
            scheme.eq_ignore_ascii_case("bearer").then(|| value.trim_start().to_string())
        });
        bearer.is_some_and(|b| same(&b)) || header("x-daemon-token").is_some_and(|h| same(&h))
    }

    pub fn is_global_orchestrator_topic(&self, id: &str) -> bool {
        self.read(|db| Ok(orchestrator::is_global_orchestrator_topic(db, id))).unwrap_or(false)
    }

    pub fn is_global_orchestrator_session(&self, key: &str) -> bool {
        self.read(|db| Ok(orchestrator::is_global_orchestrator_session(db, key))).unwrap_or(false)
    }

    pub fn is_eligible_orchestrator_session(&self, key: &str) -> bool {
        self.read(|db| Ok(orchestrator::is_eligible_global_orchestrator_session(db, key))).unwrap_or(false)
    }
}

/// The codecs of topics and stored columns: pure functions of the neighbouring crates.
pub(in crate::wire::chat_api) struct Codec;

impl TopicPorts for Codec {
    fn global_orchestrator_topic_ids(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        Ok(orchestrator::list_global_orchestrator_topic_ids(db))
    }
    fn limited_chat_keys(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        Ok(chat_tools::limited_chat_keys(Some(db))?.into_iter().collect())
    }
    fn chat_tools(&self, db: &Connection, session_key: &str) -> rusqlite::Result<Option<Vec<String>>> {
        chat_tools::read_chat_tools(Some(db), session_key)
    }
}

impl ColumnCodec for Codec {
    fn encode(&self, text: &str) -> Sql {
        shared_message_blob::encode_col(Some(text))
    }
    fn decode(&self, value: &Sql) -> Result<Option<String>, String> {
        topics_server_db::decode_col(value).map_err(|e| e.to_string())
    }
    fn encodes_as_blob(&self, text: &str) -> bool {
        shared_message_blob::encodes_as_blob(text)
    }
    /// Only the backfill of the store asks, and no route runs it.
    fn machine_marks(&self) -> Vec<String> {
        Vec::new()
    }
}

impl DetailSchema for Codec {
    fn parse(&self, detail: &Value) -> Option<Value> {
        tool_call_detail::parse_tool_call_detail(detail).ok()
    }
}

impl BlockRules for Codec {
    fn lean_blocks(&self, blocks: &[Value]) -> Vec<Value> {
        lean_tool_call::lean_blocks(blocks).into_owned()
    }
    fn redact_deep(&self, blocks: Vec<Value>) -> Vec<Value> {
        match secret_redaction::redact_deep(&Value::Array(blocks)).into_owned() {
            Value::Array(blocks) => blocks,
            _ => Vec::new(),
        }
    }
    fn contains_same_string(&self, value: &Value, needle: &str) -> bool {
        lean_tool_call::contains_same_string(value, needle, 0)
    }
}

impl Warnings for Codec {
    fn warn_throttled(&self, _key: &str, message: &str) {
        eprintln!("{message}");
    }
}
