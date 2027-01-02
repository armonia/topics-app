//! The one client of the daemon (`scripts/lib/bridge/ai-bridge-client.ts`): requests
//! paired with replies by `rid`, per-session handlers, and the rules that keep
//! an old child's frames away from its successor.

mod broker;
mod config;
mod connection;
mod retire;
#[cfg(all(test, unix))]
mod tests;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use base64::Engine;
use serde_json::{json, Map, Value};
use tokio::sync::oneshot;

pub use config::{socket_path, ClientConfig};
pub use connection::Watchdog;
pub use retire::{Retirement, RetireTiming};

use super::errors::BridgeError;
use crate::api::{AttachResult, SessionHandlers, SessionInfo, SpawnOpts};
use connection::{send_locked, Conn};

/// Attempts per request: the first and its retries.
const REQUEST_ATTEMPTS: u32 = 3;
const RETRY_BACKOFF_MS: u64 = 250;

type Callback = Arc<dyn Fn() + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnAck {
    /// `None` when the program could not be started: its `exit` follows.
    pub pid: Option<i64>,
    pub resumed: bool,
}

/// Which frame answers a request.
#[derive(Debug, Clone)]
enum Expect {
    Spawn(String),
    Attach(String),
    List,
}

impl Expect {
    fn matches(&self, msg: &Value) -> bool {
        let kind = msg.get("type").and_then(Value::as_str);
        let same = |id: &str| msg.get("id").and_then(Value::as_str) == Some(id);
        match self {
            Self::Spawn(id) => matches!(kind, Some("spawned" | "error")) && same(id),
            Self::Attach(id) => kind == Some("attached") && same(id),
            Self::List => kind == Some("list"),
        }
    }
}

struct Waiter {
    rid: u64,
    expect: Expect,
    reply: oneshot::Sender<Result<Value, BridgeError>>,
}

#[derive(Default)]
struct State {
    conn: Option<Conn>,
    generation: u64,
    connecting: bool,
    ready_waiters: Vec<oneshot::Sender<()>>,
    handlers: HashMap<String, Arc<dyn SessionHandlers>>,
    /// Spawns not yet acknowledged, by id: until then an `exit` for the id is
    /// the previous child's.
    spawns_in_flight: HashMap<String, InFlight>,
    waiters: Vec<Waiter>,
    /// Replies whose waiter hit the cap, by rid.
    late_replies: HashMap<u64, oneshot::Sender<Option<Value>>>,
    /// Killed and not respawned: every frame for them is the old child's.
    killed: HashSet<String>,
    /// The daemon echoes rids (protocol 4).
    rid_echo: bool,
    rid_seq: u64,
    token_seq: u64,
    reconnect_callbacks: Vec<(u64, Callback)>,
    callback_seq: u64,
    last_pong_at: i64,
    last_byte_at: i64,
    disposed: bool,
    daemon_pid: Option<i64>,
    /// The pid of a daemon that does not say it is ours: the one of an earlier
    /// version, adopted with its sessions (see `retire`).
    inherited: Option<i64>,
    /// Since when the inherited daemon has had no live session.
    empty_since: Option<Instant>,
    reconnect_owed: bool,
}

struct InFlight {
    token: u64,
    rid: u64,
}

impl State {
    fn fail_waiters(&mut self, error: impl Fn() -> BridgeError) {
        for w in self.waiters.drain(..) {
            let _ = w.reply.send(Err(error()));
        }
        // A reply after the cap would have come on this socket too.
        for (_, late) in self.late_replies.drain() {
            let _ = late.send(None);
        }
        self.killed.clear();
    }
}

struct Inner {
    config: ClientConfig,
    started: Instant,
    state: Mutex<State>,
}

/// Cheap to clone: all clones are the same client.
#[derive(Clone)]
pub struct AiBridgeClient {
    inner: Arc<Inner>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Removes the in-flight mark of one spawn, however its future ends.
struct SpawnMark {
    client: AiBridgeClient,
    id: String,
    token: u64,
}

impl Drop for SpawnMark {
    fn drop(&mut self) {
        let mut state = self.client.state();
        if state.spawns_in_flight.get(&self.id).is_some_and(|f| f.token == self.token) {
            state.spawns_in_flight.remove(&self.id);
        }
    }
}

/// Told the rid each attempt goes out with, under the lock that sends it.
type OnAttempt<'a> = dyn Fn(&mut State, u64) + Sync + 'a;

struct Request<'a> {
    frame: Value,
    expect: Expect,
    timeout: std::time::Duration,
    what: String,
    attempts: u32,
    keep_on_silence: bool,
    on_attempt: Option<&'a OnAttempt<'a>>,
}

fn attach_result(m: &Value) -> AttachResult {
    AttachResult {
        end_offset: m.get("endOffset").and_then(Value::as_u64).unwrap_or(0),
        alive: m.get("alive").and_then(Value::as_bool).unwrap_or(false),
        exit_code: m.get("exitCode").and_then(Value::as_i64).and_then(|c| i32::try_from(c).ok()),
        missing: m.get("missing").and_then(Value::as_bool) == Some(true),
        last_data_at: m.get("lastDataAt").and_then(Value::as_i64),
        protocol: m.get("protocol").and_then(Value::as_u64).and_then(|p| u32::try_from(p).ok()).unwrap_or(1),
    }
}

/// A row of `list`; a session whose program never started has no pid.
fn session_info(row: &Value) -> SessionInfo {
    SessionInfo {
        id: row.get("id").and_then(Value::as_str).unwrap_or_default().to_owned(),
        pid: row.get("pid").and_then(Value::as_i64).unwrap_or(0),
        alive: row.get("alive").and_then(Value::as_bool).unwrap_or(false),
        exit_code: row.get("exitCode").and_then(Value::as_i64).and_then(|c| i32::try_from(c).ok()),
        end_offset: row.get("endOffset").and_then(Value::as_u64).unwrap_or(0),
        created_at: row.get("createdAt").and_then(Value::as_i64).unwrap_or(0),
    }
}

impl AiBridgeClient {
    pub fn new(config: ClientConfig) -> Self {
        Self { inner: Arc::new(Inner { config, started: Instant::now(), state: Mutex::default() }) }
    }

    pub fn config(&self) -> &ClientConfig {
        &self.inner.config
    }

    fn state(&self) -> MutexGuard<'_, State> {
        lock(&self.inner.state)
    }

    /// Monotonic milliseconds, never zero.
    fn now(&self) -> i64 {
        i64::try_from(self.inner.started.elapsed().as_millis()).unwrap_or(i64::MAX).saturating_add(1)
    }

    /// The pid of the daemon on the other end; `None` until it answers. Another
    /// known pid means the daemon that held a child is gone, and the child too.
    pub fn daemon_pid(&self) -> Option<i64> {
        self.state().daemon_pid
    }

    /// One reply answers one request: by `rid`, or for a daemon that echoes
    /// none, the oldest waiter it matches.
    fn handle_frame(&self, msg: &Value) {
        let kind = msg.get("type").and_then(Value::as_str);
        let rid = msg.get("rid").filter(|r| !r.is_null());
        let mut state = self.state();
        if rid.is_some() {
            state.rid_echo = true;
        }
        let rid = rid.and_then(Value::as_u64);
        let at = if msg.get("rid").is_some_and(|r| !r.is_null()) {
            state.waiters.iter().position(|w| Some(w.rid) == rid)
        } else {
            state.waiters.iter().position(|w| w.expect.matches(msg))
        };
        if let Some(at) = at {
            let w = state.waiters.remove(at);
            let result = if w.expect.matches(msg) {
                Ok(msg.clone())
            } else {
                let why = if kind == Some("error") {
                    match msg.get("error") {
                        None | Some(Value::Null) => "error".to_owned(),
                        e => super::wire::js_string(e),
                    }
                } else {
                    format!("unexpected {}", super::wire::js_string(msg.get("type")))
                };
                Err(BridgeError::Other(format!("ai-bridge: {why}")))
            };
            let _ = w.reply.send(result);
        } else if let Some(late) = rid.and_then(|r| state.late_replies.remove(&r)) {
            let _ = late.send(Some(msg.clone()));
        }
        if kind == Some("pong") {
            state.last_pong_at = self.now();
            if let Some(pid) = msg.get("pid").and_then(Value::as_i64) {
                state.daemon_pid = Some(pid);
                let ours = msg.get("program").and_then(Value::as_str) == Some(super::DAEMON_PROGRAM);
                state.inherited = (!ours).then_some(pid);
            }
            drop(state);
            self.recycle_outside_gui(msg);
            return;
        }
        let Some(id) = msg.get("id").and_then(Value::as_str).filter(|id| !id.is_empty()) else { return };
        // Only the ack of the spawn in flight now opens the gate.
        if kind == Some("spawned")
            && msg.get("rid").is_none_or(|r| r.is_null() || state.spawns_in_flight.get(id).is_some_and(|f| Some(f.rid) == r.as_u64()))
        {
            state.spawns_in_flight.remove(id);
            state.killed.remove(id);
        }
        let Some(handlers) = state.handlers.get(id).cloned() else { return };
        if state.killed.contains(id) {
            return;
        }
        let in_flight = state.spawns_in_flight.contains_key(id);
        drop(state);
        let chunk = || {
            base64::engine::general_purpose::STANDARD
                .decode(msg.get("chunk").and_then(Value::as_str).unwrap_or_default())
                .unwrap_or_default()
        };
        match kind {
            Some("data") => handlers.on_data(&chunk(), msg.get("offset").and_then(Value::as_u64).unwrap_or(0)),
            Some("stderr") => handlers.on_stderr(&chunk()),
            Some("exit") => {
                if in_flight {
                    eprintln!("[ai-bridge-client] exit of the replaced child of {id} dropped: its successor is still being spawned");
                } else {
                    let code = msg.get("exitCode").and_then(Value::as_i64).and_then(|c| i32::try_from(c).ok());
                    handlers.on_exit(code, msg.get("endOffset").and_then(Value::as_u64));
                }
            }
            _ => {}
        }
    }

    /// Waits for the reply while the daemon shows life: the deadline is on its
    /// silence, with an absolute cap.
    async fn await_reply(
        &self,
        rid: u64,
        mut reply: oneshot::Receiver<Result<Value, BridgeError>>,
        timeout: std::time::Duration,
        what: &str,
    ) -> Result<Value, BridgeError> {
        let ms = |d: std::time::Duration| i64::try_from(d.as_millis()).unwrap_or(i64::MAX);
        let config = &self.inner.config;
        let timeout = ms(timeout);
        let armed_at = self.now();
        let hard = armed_at.saturating_add(ms(config.max_ack).max(timeout));
        let mut silent_since = armed_at;
        let mut due_at = armed_at.saturating_add(ms(config.stall_tick));
        // How long this side was stuck during the wait, told in the failure.
        let mut stuck = 0;
        let gone = || Err(BridgeError::ConnectionLost("ai-bridge: connessione al daemon caduta".into()));
        loop {
            tokio::select! {
                biased;
                answered = &mut reply => return answered.unwrap_or_else(|_| gone()),
                () = tokio::time::sleep(config.stall_tick) => {}
            }
            let now = self.now();
            // A late wake-up means we were stuck: not the daemon's silence.
            if now - due_at > ms(config.stall_forgiveness) {
                stuck += now - due_at;
                silent_since = now;
            }
            due_at = now.saturating_add(ms(config.stall_tick));
            // `None`: answered meanwhile.
            let stalled = {
                let mut state = self.state();
                let mute = now - silent_since.max(state.last_byte_at);
                if mute < timeout && now < hard {
                    continue;
                }
                state.waiters.iter().position(|w| w.rid == rid).map(|at| {
                    state.waiters.remove(at);
                    let muted = mute >= timeout;
                    let mut why = if muted {
                        format!("muto da {}s", (mute + 500) / 1000)
                    } else {
                        format!("tetto {}s", (hard - armed_at + 500) / 1000)
                    };
                    // The chat row outlives the server log: without this a
                    // stuck server reads exactly like a slow daemon.
                    if stuck > 0 {
                        why.push_str(&format!(", server stuck {}s", (stuck + 500) / 1000));
                    }
                    let late = (!muted && state.rid_echo).then(|| {
                        let (tx, rx) = oneshot::channel();
                        state.late_replies.insert(rid, tx);
                        rx
                    });
                    BridgeError::AckStalled { message: format!("ai-bridge: ack timeout ({what}, {why})"), retryable: muted, late }
                })
            };
            return match stalled {
                Some(error) => Err(error),
                None => reply.await.unwrap_or_else(|_| gone()),
            };
        }
    }

    /// Sends a frame and waits for its reply, trying again when the failure is
    /// the connection. Spawn, attach and list are idempotent.
    async fn request(&self, request: Request<'_>) -> Result<Value, BridgeError> {
        let Request { frame, expect, timeout, what, attempts, keep_on_silence, on_attempt } = request;
        let streamless = matches!(expect, Expect::List);
        for attempt in 0..attempts {
            self.ensure_connected().await?;
            let (rid, reply) = {
                let mut state = self.state();
                // A fresh rid per attempt: an old attempt's ack answers nothing.
                state.rid_seq += 1;
                let rid = state.rid_seq;
                if let Some(on_attempt) = on_attempt {
                    on_attempt(&mut state, rid);
                }
                let (tx, rx) = oneshot::channel();
                let mut frame = frame.clone();
                if let Value::Object(map) = &mut frame {
                    map.insert("rid".into(), rid.into());
                }
                if send_locked(&state, &frame) {
                    state.waiters.push(Waiter { rid, expect: expect.clone(), reply: tx });
                } else {
                    let _ = tx.send(Err(BridgeError::ConnectionLost(format!("ai-bridge: {what} non è partito (socket caduto)"))));
                }
                (rid, rx)
            };
            let error = match self.await_reply(rid, reply, timeout, &what).await {
                Ok(reply) => return Ok(reply),
                Err(e) => e,
            };
            if !error.is_retryable() {
                return Err(error);
            }
            let stalled = matches!(error, BridgeError::AckStalled { .. });
            if attempt + 1 == attempts {
                // Given up for silence, an attach or a spawn takes its socket
                // with it, or its late replay lands in the next turn.
                if stalled && !streamless && !keep_on_silence {
                    self.drop_socket();
                }
                return Err(error);
            }
            eprintln!("[AI Bridge] {what}: {error} — riprovo ({}/{})", attempt + 1, attempts - 1);
            let drop_it = {
                let state = self.state();
                !stalled || !state.rid_echo || !streamless || (state.waiters.is_empty() && state.late_replies.is_empty())
            };
            if drop_it {
                self.drop_socket();
            }
            tokio::time::sleep(std::time::Duration::from_millis(RETRY_BACKOFF_MS * u64::from(attempt + 1))).await;
        }
        Err(BridgeError::Other(format!("ai-bridge: {what} fallito")))
    }

    // ------------------------------------------------------------ session ops

    pub fn register_handlers(&self, id: &str, handlers: Arc<dyn SessionHandlers>) {
        self.state().handlers.insert(id.to_owned(), handlers);
    }

    pub fn unregister(&self, id: &str) {
        self.state().handlers.remove(id);
    }

    /// Spawns a child, or resumes the live one of this id.
    pub async fn spawn(&self, id: &str, opts: SpawnOpts) -> Result<SpawnAck, BridgeError> {
        let token = self.mark_spawn(id, None);
        self.spawn_marked(id, opts, token).await
    }

    /// Opens the in-flight window, registering the handlers in the same step.
    fn mark_spawn(&self, id: &str, handlers: Option<Arc<dyn SessionHandlers>>) -> u64 {
        let mut state = self.state();
        if let Some(handlers) = handlers {
            state.handlers.insert(id.to_owned(), handlers);
        }
        state.token_seq += 1;
        let token = state.token_seq;
        state.spawns_in_flight.insert(id.to_owned(), InFlight { token, rid: 0 });
        token
    }

    async fn spawn_marked(&self, id: &str, opts: SpawnOpts, token: u64) -> Result<SpawnAck, BridgeError> {
        let _mark = SpawnMark { client: self.clone(), id: id.to_owned(), token };
        let mut frame = Map::new();
        frame.insert("type".into(), "spawn".into());
        frame.insert("id".into(), id.into());
        if let Ok(Value::Object(opts)) = serde_json::to_value(&opts) {
            frame.extend(opts);
        }
        let on_attempt = |state: &mut State, rid: u64| {
            if let Some(f) = state.spawns_in_flight.get_mut(id).filter(|f| f.token == token) {
                f.rid = rid;
            }
        };
        let result = self
            .request(Request {
                frame: Value::Object(frame),
                expect: Expect::Spawn(id.to_owned()),
                timeout: self.inner.config.spawn_ack,
                what: format!("spawn {id}"),
                attempts: REQUEST_ATTEMPTS,
                keep_on_silence: true,
                on_attempt: Some(&on_attempt),
            })
            .await;
        let reply = match result {
            Ok(reply) => reply,
            // The cap fired while the daemon was still sending: its `spawned`
            // is behind those bytes, and giving up would orphan the child.
            Err(BridgeError::AckStalled { message, retryable, late: Some(late) }) => {
                let answered = tokio::time::timeout(self.inner.config.spawn_late_ack, late).await;
                match answered.ok().and_then(Result::ok).flatten().filter(|f| Expect::Spawn(id.to_owned()).matches(f)) {
                    Some(reply) => {
                        eprintln!("[AI Bridge] spawn {id}: {message}, its late ack came, the spawn stands");
                        reply
                    }
                    None => {
                        self.drop_socket();
                        return Err(BridgeError::AckStalled { message, retryable, late: None });
                    }
                }
            }
            Err(error) => {
                if matches!(error, BridgeError::AckStalled { .. }) {
                    self.drop_socket();
                }
                return Err(error);
            }
        };
        if reply.get("type").and_then(Value::as_str) == Some("error") {
            return Err(BridgeError::SpawnRefused(format!("ai-bridge spawn: {}", super::wire::js_string(reply.get("error")))));
        }
        Ok(SpawnAck {
            pid: reply.get("pid").and_then(Value::as_i64),
            resumed: reply.get("resumed").and_then(Value::as_bool) == Some(true),
        })
    }

    async fn attach_raw(&self, id: &str, from_offset: u64, attempts: u32, keep_on_silence: bool) -> Result<AttachResult, BridgeError> {
        let reply = self
            .request(Request {
                frame: json!({ "type": "attach", "id": id, "fromOffset": from_offset }),
                expect: Expect::Attach(id.to_owned()),
                timeout: self.inner.config.attach_ack,
                what: format!("attach {id}"),
                attempts,
                keep_on_silence,
                on_attempt: None,
            })
            .await?;
        Ok(attach_result(&reply))
    }

    /// Re-attaches, replaying the store from `from_offset`. One attempt is a
    /// probe: given up for silence it never recycles the socket.
    pub async fn attach(&self, id: &str, from_offset: u64, attempts: Option<u32>) -> Result<AttachResult, BridgeError> {
        self.attach_raw(id, from_offset, attempts.unwrap_or(REQUEST_ATTEMPTS), attempts == Some(1)).await
    }

    /// `attach` for a replay that must not be cut: past the cap it takes the
    /// late ack instead of failing.
    pub async fn attach_whole(&self, id: &str, from_offset: u64, attempts: Option<u32>) -> Result<AttachResult, BridgeError> {
        match self.attach_raw(id, from_offset, attempts.unwrap_or(REQUEST_ATTEMPTS), false).await {
            Err(BridgeError::AckStalled { message, retryable, late: Some(late) }) => {
                let reply = late.await.ok().flatten().filter(|f| Expect::Attach(id.to_owned()).matches(f));
                match reply {
                    Some(reply) => {
                        eprintln!("[AI Bridge] attach {id}: {message}, with its replay still arriving: its late ack came, the attach stands");
                        Ok(attach_result(&reply))
                    }
                    None => Err(BridgeError::AckStalled { message, retryable, late: None }),
                }
            }
            other => other,
        }
    }

    /// Attaches without replaying: only what the child writes from now on.
    pub async fn attach_live(&self, id: &str, attempts: Option<u32>) -> Result<(AttachResult, u64), BridgeError> {
        let sessions = if attempts == Some(1) { self.peek_sessions().await? } else { self.list_sessions().await? };
        let from = sessions.iter().find(|s| s.id == id).map_or(0, |s| s.end_offset);
        Ok((self.attach(id, from, attempts).await?, from))
    }

    /// `false`: there is no socket to send on.
    fn send(&self, mut frame: Value, with_rid: bool) -> bool {
        let mut state = self.state();
        if with_rid {
            state.rid_seq += 1;
            let rid = state.rid_seq;
            if let Value::Object(map) = &mut frame {
                map.insert("rid".into(), rid.into());
            }
        }
        send_locked(&state, &frame)
    }

    fn throw_on_drop(sent: bool, what: String) -> Result<(), BridgeError> {
        if sent {
            Ok(())
        } else {
            Err(BridgeError::ConnectionLost(format!("ai-bridge: {what} non è partito (socket caduto)")))
        }
    }

    /// `mark`: the row this message answers, left in the store by the daemon.
    pub fn write_stdin(&self, id: &str, data: &str, mark: Option<&str>) -> Result<(), BridgeError> {
        let mut frame = json!({ "type": "write", "id": id, "data": data });
        let sent = {
            let mut state = self.state();
            state.rid_seq += 1;
            let rid = state.rid_seq;
            if let Value::Object(map) = &mut frame {
                map.insert("rid".into(), rid.into());
                if let Some(mark) = mark.filter(|m| !m.is_empty()) {
                    map.insert("mark".into(), mark.into());
                }
            }
            send_locked(&state, &frame)
        };
        Self::throw_on_drop(sent, format!("write {id}"))
    }

    pub fn detach(&self, id: &str) {
        self.send(json!({ "type": "detach", "id": id }), false);
    }

    pub fn send_signal(&self, id: &str, signal: &str) -> Result<(), BridgeError> {
        let sent = self.send(json!({ "type": "signal", "id": id, "signal": signal }), true);
        Self::throw_on_drop(sent, format!("signal {signal} {id}"))
    }

    fn send_kill(&self, id: &str, only: Option<&Option<Arc<dyn SessionHandlers>>>) -> bool {
        let mut state = self.state();
        if !send_locked(&state, &json!({ "type": "kill", "id": id })) {
            return false;
        }
        // At a resend the handlers go only if they are still the killed child's.
        let same = only.is_none_or(|before| match (before, state.handlers.get(id)) {
            (Some(a), Some(b)) => Arc::ptr_eq(a, b),
            (None, None) => true,
            _ => false,
        });
        if same {
            state.handlers.remove(id);
        }
        state.killed.insert(id.to_owned());
        true
    }

    /// Kills the child. A frame that did not leave keeps the handlers and is
    /// sent once more after reconnecting.
    pub fn kill_session(&self, id: &str) {
        if self.send_kill(id, None) {
            return;
        }
        let handlers = self.state().handlers.get(id).cloned();
        let (client, id) = (self.clone(), id.to_owned());
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                if client.ensure_connected().await.is_ok() {
                    client.send_kill(&id, Some(&handlers));
                }
            });
        }
    }

    async fn request_list(&self, attempts: u32, what: &str) -> Result<Vec<SessionInfo>, BridgeError> {
        let reply = self
            .request(Request {
                frame: json!({ "type": "list" }),
                expect: Expect::List,
                timeout: self.inner.config.ack,
                what: what.to_owned(),
                attempts,
                keep_on_silence: false,
                on_attempt: None,
            })
            .await?;
        Ok(reply.get("sessions").and_then(Value::as_array).map(|rows| rows.iter().map(session_info).collect()).unwrap_or_default())
    }

    pub async fn list_sessions(&self) -> Result<Vec<SessionInfo>, BridgeError> {
        self.request_list(REQUEST_ATTEMPTS, "list").await
    }

    /// One attempt, so a slow answer never recycles the socket.
    pub async fn peek_sessions(&self) -> Result<Vec<SessionInfo>, BridgeError> {
        self.request_list(1, "list (probe)").await
    }

    pub async fn has_live_session(&self, id: &str) -> bool {
        self.list_sessions().await.is_ok_and(|s| s.iter().any(|s| s.id == id && s.alive))
    }

    /// Runs after every reconnect, so live sessions are re-attached. The result
    /// removes the callback.
    pub fn on_reconnect(&self, callback: impl Fn() + Send + Sync + 'static) -> impl FnOnce() + Send {
        let key = {
            let mut state = self.state();
            state.callback_seq += 1;
            let key = state.callback_seq;
            state.reconnect_callbacks.push((key, Arc::new(callback)));
            key
        };
        let client = self.clone();
        move || client.state().reconnect_callbacks.retain(|(k, _)| *k != key)
    }
}
