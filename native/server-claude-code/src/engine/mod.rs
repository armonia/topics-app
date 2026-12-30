//! `providers/claude-code.ts`: the Claude Code provider. A pool of long-lived
//! CLI children, one per chat session, spoken to in stream-json.
//!
//! One lock stands for Bun's single thread. A record ([`Rec`]) leaves the map
//! while a line is folded into it, so a function sees the whole state and the
//! record it works on at once. Sinks and observers are called under the lock and
//! only queue.

mod adapters;
mod bridge;
pub mod lines;
mod process;
mod reattach;
mod send;
mod steer;
mod settings;
mod stream;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use indexmap::IndexMap;
use serde_json::{json, Value};
use tokio::runtime::Handle;
use tokio::sync::{watch, Notify};
use tokio::task::AbortHandle;
use topics_server_core::rusqlite::{self, Connection};
use topics_server_core::{js, DbError};

use crate::api::{self, AbortReason, BackgroundState, ClaudeCode, Error, ProviderConfig, Reattach, SendOptions, Sink, StreamEvent, Task};
use crate::ports::engine::EngineDeps;
use crate::provider::cli_compat::ClaudeCliCompat;
use crate::provider::cli_launch::MESSAGE_TIMEOUT_MS;
use crate::provider::models::ModelCatalog;
use crate::provider::row_turn::RowTurns;
use crate::provider::subscription::SubscriptionReader;
use crate::turn::background_work::ClosedWork;
use crate::turn::persistent_process::{PersistentProcess, KILL_GRACE_MS, CLI_TURN_RECHECK_MS};

pub use bridge::BridgeCursor;
pub use send::SendOutcome;

/// `Phase 1` of a reattach and the probe answer with this.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnState {
    Open,
    Idle,
    Unknown,
}

/// Every clock of the provider, with Bun's values as default.
#[derive(Debug, Clone, Copy)]
pub struct Timing {
    /// The send watchdog's window of silence.
    pub turn_watchdog_ms: u64,
    pub stopped_child_exit_wait_ms: u64,
    pub inactivity_ms: u64,
    pub max_lifetime_ms: u64,
    pub lifetime_rearm_ms: u64,
    pub parked_scan_ttl_ms: u64,
    pub lag_probe_every_ms: u64,
    pub lag_retry_ms: u64,
    pub rate_limit_grace_ms: u64,
    pub heartbeat_tick_ms: u64,
    pub heartbeat_quiet_ms: u64,
    pub subagent_coalesce_ms: u64,
    pub cli_turn_recheck_ms: u64,
}

impl Default for Timing {
    fn default() -> Self {
        let lag = std::env::var("TOPICS_STREAM_LAG_PROBE_MS").ok().and_then(|v| v.parse::<u64>().ok()).filter(|n| *n > 0);
        Self {
            turn_watchdog_ms: MESSAGE_TIMEOUT_MS,
            stopped_child_exit_wait_ms: 5_000,
            inactivity_ms: 15 * 60 * 1000,
            max_lifetime_ms: 2 * 60 * 60 * 1000,
            lifetime_rearm_ms: 60 * 1000,
            parked_scan_ttl_ms: 60_000,
            lag_probe_every_ms: lag.unwrap_or(4_000),
            lag_retry_ms: 30_000,
            rate_limit_grace_ms: 10_000,
            heartbeat_tick_ms: 10_000,
            heartbeat_quiet_ms: 30_000,
            subagent_coalesce_ms: 150,
            cli_turn_recheck_ms: CLI_TURN_RECHECK_MS,
        }
    }
}

/// `USE_AI_BRIDGE`: on by default except on Windows; `TOPICS_AI_BRIDGE` wins.
pub fn ai_bridge_enabled() -> bool {
    let set = std::env::var("TOPICS_AI_BRIDGE").ok();
    set.as_deref() == Some("1") || (set.as_deref() != Some("0") && !cfg!(windows))
}

#[derive(Debug, Clone)]
pub struct EngineOptions {
    pub config: ProviderConfig,
    pub timing: Timing,
    pub use_ai_bridge: bool,
}

impl EngineOptions {
    pub fn new(config: ProviderConfig) -> Self {
        Self { config, timing: Timing::default(), use_ai_bridge: ai_bridge_enabled() }
    }
}

/// `turnWatchdogDecision`: `None` gives up, `Some(ms)` looks again later.
pub fn turn_watchdog_decision(pending_ask: bool, idle_ms: i64, window_ms: i64) -> Option<i64> {
    if pending_ask {
        return Some(window_ms);
    }
    Some(window_ms - idle_ms).filter(|remaining| *remaining > 0)
}

/// One pooled child and what only the engine tracks about it.
pub(crate) struct Rec {
    pub id: u64,
    pub pp: PersistentProcess,
    /// Async work that still refers to the record.
    pub holds: u32,
    pub folder: lines::LineFolder,
    pub row_turns: Option<RowTurns>,
    pub rewind_lost: bool,
    /// The rewind in flight.
    pub rewinding: Option<watch::Receiver<bool>>,
    /// Direct mode: killed, its stdout is no longer read.
    pub deaf: bool,
    /// Which arming of each timer is current: a fired task checks it.
    pub inactivity_gen: u64,
    pub lifetime_gen: u64,
    pub heartbeat_gen: u64,
    pub wake_gen: u64,
    /// Which send is waiting on the turn.
    pub send_gen: u64,
    /// The send that listens to what the CLI says of the lines steered in.
    pub lifecycle: Option<tokio::sync::mpsc::UnboundedSender<steer::Lifecycle>>,
}

pub(crate) struct Waiting {
    pub handler: Sink,
    pub cancelled: AtomicBool,
    pub wake: Arc<Notify>,
    pub behind_cli_turn: bool,
}

impl Waiting {
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

pub(crate) struct Queued {
    pub token: u64,
    pub handler: Sink,
    pub cancelled: bool,
}

#[derive(Default)]
pub(crate) struct State {
    pub recs: HashMap<u64, Box<Rec>>,
    /// Who is driving each session, in insertion order.
    pub pool: IndexMap<String, u64>,
    pub next_id: u64,
    pub waiting: HashMap<String, Arc<Waiting>>,
    pub queued: IndexMap<String, Vec<Queued>>,
    /// The sends ahead of the next one: each receiver turns true when done.
    pub queues: HashMap<String, Vec<watch::Receiver<bool>>>,
    pub parked: IndexMap<String, (u64, AbortHandle)>,
    pub probes: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    pub silent_at_probe: HashMap<String, Vec<ClosedWork>>,
    pub started: bool,
    pub unsubscribe: Option<Box<dyn FnOnce() + Send>>,
    pub lag_probe: Option<AbortHandle>,
    pub lag_probing: bool,
    pub lag_warned_at: i64,
    pub fast_mode: Option<Value>,
    pub cli_compat: Option<ClaudeCliCompat>,
}

impl State {
    pub fn pooled(&self, key: &str) -> Option<&Rec> {
        self.pool.get(key).and_then(|id| self.recs.get(id)).map(Box::as_ref)
    }

    /// `processes.get(sessionKey) === pp`.
    pub fn is_pooled(&self, rec: &Rec) -> bool {
        self.pool.get(&rec.pp.session_key) == Some(&rec.id)
    }

    /// Drops a record nothing refers to any more.
    pub fn collect(&mut self, id: u64) {
        let Some(rec) = self.recs.get(&id) else { return };
        let parked = self.parked.values().any(|(p, _)| *p == id);
        if rec.holds == 0 && !parked && self.pool.get(&rec.pp.session_key) != Some(&id) {
            self.recs.remove(&id);
        }
    }
}

/// A turn in the per-session serial queue; dropping it lets the next one in.
pub(crate) struct Turn(watch::Sender<bool>);

impl Drop for Turn {
    fn drop(&mut self) {
        let _ = self.0.send(true);
    }
}

pub(crate) struct Inner {
    pub deps: EngineDeps,
    pub config: ProviderConfig,
    pub timing: Timing,
    pub use_bridge: bool,
    pub runtime: Handle,
    pub catalog: ModelCatalog,
    pub subscription: SubscriptionReader,
    state: Mutex<State>,
    me: Weak<Inner>,
}

/// `ClaudeCodeProvider`.
#[derive(Clone)]
pub struct ClaudeCodeProvider {
    inner: Arc<Inner>,
}

pub(crate) fn now() -> i64 {
    js::now_ms()
}

/// A number as `JSON.stringify` writes it: no `.0` on an integral float.
fn plain_numbers(value: &mut Value) {
    match value {
        Value::Number(n) if n.is_f64() => {
            if let Some(f) = n.as_f64().filter(|f| f.fract() == 0.0 && f.abs() < 9.0e15) {
                *value = Value::from(f as i64);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(plain_numbers),
        Value::Object(map) => map.values_mut().for_each(plain_numbers),
        _ => {}
    }
}

pub(crate) fn emit(sink: &Sink, method: &'static str, mut args: Vec<Value>) {
    args.iter_mut().for_each(plain_numbers);
    sink.emit(StreamEvent { method, args });
}

pub(crate) fn aborted(sink: &Sink, turn_end: Value) {
    emit(sink, "onAborted", vec![json!({ "turnEnd": turn_end })]);
}

impl Inner {
    pub fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn arc(&self) -> Option<Arc<Inner>> {
        self.me.upgrade()
    }

    pub fn weak(&self) -> Weak<Inner> {
        self.me.clone()
    }

    /// Runs `f` on the record `id` with the rest of the state at hand.
    pub fn with<R>(&self, id: u64, f: impl FnOnce(&mut State, &mut Rec) -> R) -> Option<R> {
        let mut st = self.lock();
        self.with_locked(&mut st, id, f)
    }

    pub fn with_locked<R>(&self, st: &mut State, id: u64, f: impl FnOnce(&mut State, &mut Rec) -> R) -> Option<R> {
        let mut rec = st.recs.remove(&id)?;
        let out = f(st, &mut rec);
        st.recs.insert(id, rec);
        st.collect(id);
        Some(out)
    }

    pub fn read_db<T>(&self, query: impl FnOnce(&Connection) -> T) -> Option<T> {
        let db = self.deps.db.as_ref()?;
        match db.read_blocking(|c| Ok(query(c))) {
            Ok(v) => Some(v),
            Err(err) => {
                eprintln!("[claude-code] database read failed: {err}");
                None
            }
        }
    }

    /// A write from synchronous code. Needs the multi-thread runtime.
    pub fn write_db<T: Send + 'static>(
        &self,
        change: impl FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static,
    ) -> Result<T, DbError> {
        let db = self.deps.db.as_ref().ok_or(DbError::Unavailable)?;
        let run = || self.runtime.block_on(db.write(change));
        if Handle::try_current().is_ok() {
            tokio::task::block_in_place(run)
        } else {
            run()
        }
    }

    pub fn cancelled(&self, reason: &str) -> Value {
        self.deps.stops.cancelled(reason, None)
    }

    /// Joins the serial queue of `key`: what is ahead, and our own turn.
    pub fn enqueue(st: &mut State, key: &str) -> (Vec<watch::Receiver<bool>>, Turn) {
        let (done, rx) = watch::channel(false);
        let tail = st.queues.entry(key.to_owned()).or_default();
        tail.retain(|r| !*r.borrow() && r.has_changed().is_ok());
        let ahead = tail.clone();
        tail.push(rx);
        (ahead, Turn(done))
    }
}

impl ClaudeCodeProvider {
    /// Needs a multi-thread tokio runtime.
    pub fn new(deps: EngineDeps, options: EngineOptions, runtime: Handle) -> Self {
        let inner = Arc::new_cyclic(|me| Inner {
            deps,
            config: options.config,
            timing: options.timing,
            use_bridge: options.use_ai_bridge,
            runtime,
            catalog: ModelCatalog::default(),
            subscription: SubscriptionReader::default(),
            state: Mutex::new(State::default()),
            me: me.clone(),
        });
        Self { inner }
    }

    pub const NAME: &'static str = "claude-code";
    pub const CAPABILITIES: [&'static str; 5] = ["streaming", "coding-tasks", "tools", "sessions", "abort"];
    /// System blocks travel inside the user turn: the CLI takes no history.
    pub const CONTEXT_STRATEGY: &'static str = "inline-system";

    /// How long a child that ignores SIGTERM keeps a shutdown waiting.
    pub const EXIT_WAIT_MS: u64 = KILL_GRACE_MS + 500;
}

impl ClaudeCode for ClaudeCodeProvider {
    fn start(&self) {
        self.inner.start();
    }

    fn stop(&self) -> Task<'_, ()> {
        self.inner.stop()
    }

    fn connected(&self) -> bool {
        self.inner.lock().started
    }

    fn send_chat<'a>(&'a self, session_key: &'a str, text: &'a str, sink: Sink, options: SendOptions) -> Task<'a, Result<(), Error>> {
        Box::pin(async move { self.send(session_key, text, sink, options).await.map(|_| ()) })
    }

    fn abort<'a>(&'a self, session_key: &'a str, reason: AbortReason) -> Task<'a, ()> {
        Box::pin(async move { self.inner.abort(session_key, reason) })
    }

    fn reattach<'a>(&'a self, session_key: &'a str, sink: Sink, row_id: Option<String>) -> Task<'a, Reattach> {
        Box::pin(async move { self.inner.reattach(session_key, sink, row_id).await })
    }

    fn resume_with_tool_response<'a>(&'a self, session_key: &'a str, tool_call_id: &'a str, response: api::Value) -> Task<'a, Result<(), Error>> {
        Box::pin(async move { self.inner.resume_with_tool_response(session_key, tool_call_id, &response) })
    }

    fn reset_session<'a>(&'a self, session_key: &'a str) -> Task<'a, ()> {
        Box::pin(async move { self.inner.reset_session(session_key) })
    }

    fn has_live_session<'a>(&'a self, session_key: &'a str) -> Task<'a, bool> {
        Box::pin(async move { self.inner.has_live_session(session_key).await })
    }

    fn is_turn_process_alive(&self, session_key: &str) -> bool {
        self.inner.is_turn_process_alive(session_key)
    }

    fn has_background_work(&self, session_key: &str) -> bool {
        self.background_state(session_key) != BackgroundState::None
    }

    fn background_state(&self, session_key: &str) -> BackgroundState {
        self.inner.background_state(&self.inner.lock(), session_key)
    }

    fn background_work_detail(&self, session_key: &str) -> Option<api::Value> {
        self.inner.background_work_detail(session_key)
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod unit {
    use super::*;

    const WINDOW: i64 = 30 * 60 * 1000;

    /// The cases of `turn-watchdog.test.ts`.
    #[test]
    fn the_watchdog_measures_silence_and_not_a_persons_time() {
        assert_eq!(turn_watchdog_decision(false, WINDOW, WINDOW), None);
        assert_eq!(turn_watchdog_decision(false, WINDOW + 1, WINDOW), None);
        assert_eq!(turn_watchdog_decision(false, 10 * 60 * 1000, WINDOW), Some(20 * 60 * 1000));
        assert_eq!(turn_watchdog_decision(true, 2 * 60 * 60 * 1000, WINDOW), Some(WINDOW));
        assert_eq!(turn_watchdog_decision(true, WINDOW + 1, WINDOW), Some(WINDOW));
    }

    #[test]
    fn numbers_read_as_json_stringify_writes_them() {
        let mut value = json!({ "a": 3.0, "b": [1.5, 2.0] });
        plain_numbers(&mut value);
        assert_eq!(value.to_string(), r#"{"a":3,"b":[1.5,2]}"#);
    }
}
