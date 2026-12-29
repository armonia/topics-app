//! `detached-turn.ts`: the server's side of a turn that runs in the turn host.
//! It starts it under the AI broker, feeds its journal to a `StreamHandler`,
//! forwards a Stop, and after a restart finds it again: the store holds this
//! turn only, so a replay from offset 0 is the whole turn.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::sync::watch;

use super::host_binary::{host_spawn_failed_message, TurnHost, BROKER_OFF_MESSAGE};
use super::journal::{JournalReader, OnEvent, OnUsage, Utf8Chunks};
use super::spec::spec_line;
use crate::api::{AbortSignal, StreamHandler, TurnEnd, TurnEndInfo};
use crate::engine::text::head_units;
use crate::ports::{Broker, BrokerSink, CommandRegistry, HostPool, ProviderMemo, SessionHost, SpawnError, SpawnRequest};
use crate::tools::deps::{self, HostedTurnResult, RoundUsage};
use crate::tools::effects::{apply_turn_effects, HostControl, TurnEffects};
use crate::tools::ToolDeps;

const PREFIX: &str = "native:";

/// DELIVERY OF A TURN IS PROVED BY ITS JOURNAL (`detached-turn.ts`): the host
/// writes `start` as soon as it reads its spec, so a journal still empty means
/// the spec never reached it, or the host is not reading. After each of the
/// broker's first answers the spec is written again; after `DELIVERY_ROUNDS` the
/// turn is run once more in a process of its own, then closed with
/// `NEVER_STARTED_MESSAGE`. A turn silent because it works has written `start`.
const DELIVERY_ROUNDS: u32 = 3;
const FIRST_BYTE_MS: f64 = 30_000.0;
pub const NEVER_STARTED_MESSAGE: &str =
    "The turn never started: the process that runs it did not answer, not even after a second try. Your message is still here: send it again.";

/// A name no other spawn of a turn has: this process, the moment, a counter.
fn delivery_id() -> String {
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    format!("{}-{now}-{}", std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed))
}

/// What `AbortSignal#reason` reads as when nobody said why.
const UNNAMED_ABORT: &str = "AbortError: The operation was aborted.";

pub fn broker_id_for(session_key: &str) -> String {
    format!("{PREFIX}{session_key}")
}

/// The session key behind a broker id, or `None` when the id is no native turn's.
pub fn session_key_of_broker_id(id: &str) -> Option<&str> {
    id.strip_prefix(PREFIX)
}

/// The server's own loop, which only the TypeScript test suite can ask for.
pub fn native_turns_in_server(env: &BTreeMap<String, String>) -> bool {
    env.get("TOPICS_NATIVE_DETACHED").is_some_and(|v| v == "0") && env.get("NODE_ENV").is_some_and(|v| v == "test")
}

/// Whether there is a broker for native turns: unless `TOPICS_AI_BRIDGE=0`.
pub fn native_detached_enabled(env: &BTreeMap<String, String>) -> bool {
    !native_turns_in_server(env) && env.get("TOPICS_AI_BRIDGE").is_none_or(|v| v != "0")
}

/// `Number(x) || fallback`.
fn number_or(value: Option<&String>, fallback: f64) -> f64 {
    let parsed = value.and_then(|v| {
        let v = v.trim();
        match v.strip_prefix("0x").or_else(|| v.strip_prefix("0X")) {
            Some(hex) => u64::from_str_radix(hex, 16).ok().map(|n| n as f64),
            None => v.parse::<f64>().ok(),
        }
    });
    parsed.filter(|n| *n != 0.0 && !n.is_nan()).unwrap_or(fallback)
}

/// Turns share host processes, up to `max` each; `TOPICS_TURN_HOST_POOL=0` goes
/// back to a process per turn.
pub fn host_pool(env: &BTreeMap<String, String>) -> Option<HostPool> {
    if env.get("TOPICS_TURN_HOST_POOL").is_some_and(|v| v == "0") {
        return None;
    }
    Some(HostPool {
        key: "native-turn-rust".into(),
        max: number_or(env.get("TOPICS_TURN_HOST_POOL_MAX"), 5.0),
        lifetime: number_or(env.get("TOPICS_TURN_HOST_POOL_LIFETIME"), 40.0),
    })
}

#[derive(Debug, Clone, Default)]
pub struct DetachedTurnResult {
    /// The terminal event, or `None` if the process died first.
    pub terminal: Option<Value>,
    pub end: Option<Value>,
    pub last_request_at: Option<i64>,
    pub exit_code: Option<i64>,
    /// The journal stayed empty (`DELIVERY_ROUNDS`): the turn never ran.
    pub stalled: bool,
}

/// How a detached turn ended, from its terminal journal event.
pub fn detached_turn_end(r: &DetachedTurnResult) -> Value {
    if let Some(t) = &r.terminal {
        match t["e"].as_str() {
            Some(kind @ ("done" | "aborted")) => {
                let end = &t["m"]["turnEnd"];
                if super::journal::truthy(end) {
                    return end.clone();
                }
                return json!({ "end": if kind == "done" { "end_turn" } else { "cancelled" } });
            }
            Some("error") => {
                let mut end = json!({ "end": "error", "cause": "provider-error" });
                if let Some(msg) = t.get("msg") {
                    end["detail"] = msg.clone();
                }
                return end;
            }
            _ => {}
        }
    }
    let exit = r.exit_code.map_or_else(|| "signal".to_string(), |c| c.to_string());
    json!({ "end": "error", "cause": "provider-error", "detail": format!("the turn's process ended without finishing (exit {exit})") })
}

fn typed_end(value: &Value) -> TurnEndInfo {
    serde_json::from_value(value.clone()).unwrap_or(TurnEndInfo {
        end: TurnEnd::Error,
        cause: None,
        detail: value["detail"].as_str().map(str::to_owned),
        turn_id: None,
    })
}

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum TurnError {
    /// `TurnHostStartError`: the broker is up and the host does not start.
    #[error("{0}")]
    Start(String),
    /// The broker itself is out of reach.
    #[error("{0}")]
    Broker(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReattachOutcome {
    Completed,
    Live,
    AwaitingInput,
    Dead,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A turn's end, awaitable any number of times.
#[derive(Debug, Clone)]
pub struct Done(watch::Receiver<Option<DetachedTurnResult>>);

impl Done {
    pub async fn wait(mut self) -> DetachedTurnResult {
        // The borrow must not live across the next await.
        let ended = self.0.wait_for(Option::is_some).await.ok().map(|r| r.clone().unwrap_or_default());
        match ended {
            Some(result) => result,
            // The follow was dropped by `detach_all`: the turn goes on, unheard.
            None => std::future::pending().await,
        }
    }
}

struct Bytes {
    reader: JournalReader,
    consumed: u64,
}

/// What `detach_all` has to undo besides the handlers.
struct Undo {
    reconnect: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    effects: Arc<TurnEffects>,
    /// The delivery watch, while the journal is empty.
    delivery: Mutex<Option<tokio::task::AbortHandle>>,
}

impl Undo {
    fn off_delivery(&self) {
        if let Some(watch) = lock(&self.delivery).take() {
            watch.abort();
        }
    }

    fn off_reconnect(&self) {
        let off = lock(&self.reconnect).take();
        if let Some(off) = off {
            off();
        }
    }

    fn run(&self) {
        self.off_delivery();
        self.off_reconnect();
        self.effects.close();
    }
}

/// A reader wired to the broker's frames for one id. Frames can arrive twice (a
/// replay overlapping live data), so each byte is folded once, by offset.
struct Follow {
    owner: Weak<Inner>,
    id: String,
    handler: Option<Arc<dyn StreamHandler>>,
    bytes: Mutex<Bytes>,
    stderr: Mutex<HostLog>,
    settled: Mutex<bool>,
    done: watch::Sender<Option<DetachedTurnResult>>,
    undo: Arc<Undo>,
    runtime: tokio::runtime::Handle,
    on_first_byte: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl Follow {
    fn is_settled(&self) -> bool {
        *lock(&self.settled)
    }

    fn finish(&self, exit_code: Option<i64>) {
        self.close(exit_code, false);
    }

    /// Ends the follow of a turn that never ran, without telling the handler.
    fn give_up(&self) {
        self.close(None, true);
    }

    fn heard_nothing(&self) -> bool {
        lock(&self.bytes).consumed == 0
    }

    /// Ends a turn whose host has said nothing yet; `false` once it has.
    fn abort_unheard(&self, cause: &str) -> bool {
        let turn_end = json!({ "end": "cancelled", "cause": cause });
        {
            let mut bytes = lock(&self.bytes);
            if self.is_settled() || bytes.consumed != 0 {
                return false;
            }
            bytes.reader.state.terminal = Some(json!({ "e": "aborted", "m": { "turnEnd": turn_end } }));
        }
        if let Some(handler) = &self.handler {
            handler.event("onAborted", vec![json!({ "result": "", "turnEnd": turn_end })]);
        }
        self.finish(None);
        true
    }

    /// Watches the journal until its first byte; `resend` is the spec to write again.
    fn watch_delivery(self: &Arc<Self>, every: Duration, resend: Option<String>) {
        let follow = Arc::downgrade(self);
        let task = self.runtime.spawn(async move {
            let mut answers = 0;
            loop {
                tokio::time::sleep(every).await;
                let Some(follow) = follow.upgrade() else { return };
                let Some(owner) = follow.owner.upgrade() else { return };
                if follow.is_settled() || !follow.heard_nothing() {
                    return;
                }
                // It also re-attaches a socket that lost this session, replaying the journal.
                let attached = match owner.broker.attach_whole(&follow.id, 0, Some(1)).await {
                    Ok(attached) => attached,
                    Err(e) => {
                        eprintln!("[native-detached] {}: could not look at the turn's journal: {e}", follow.id);
                        continue;
                    }
                };
                // The replay arrives before the answer: still nothing means an empty journal.
                if follow.is_settled() || !follow.heard_nothing() {
                    return;
                }
                answers += 1;
                if attached.missing || !attached.alive || answers >= DELIVERY_ROUNDS {
                    match resend {
                        Some(_) => follow.give_up(),
                        // Nobody here has the spec: the turn can only be closed.
                        None => follow.finish(attached.exit_code),
                    }
                    return;
                }
                let again = if resend.is_some() { ", sending it its spec again" } else { "" };
                eprintln!("[native-detached] {}: the turn's journal is still empty{again}", follow.id);
                if let Some(line) = &resend {
                    if let Err(e) = owner.broker.write(&follow.id, line) {
                        eprintln!("[native-detached] {}: could not send the spec: {e}", follow.id);
                    }
                }
            }
        });
        *lock(&self.undo.delivery) = Some(task.abort_handle());
    }

    fn close(&self, exit_code: Option<i64>, stalled: bool) {
        {
            let mut settled = lock(&self.settled);
            if *settled {
                return;
            }
            *settled = true;
        }
        let Some(owner) = self.owner.upgrade() else { return };
        self.undo.off_delivery();
        self.undo.off_reconnect();
        self.undo.effects.close();
        lock(&owner.followed).remove(&self.id);
        owner.broker.unregister(&self.id);
        let (terminal, end, last_request_at) = {
            let bytes = lock(&self.bytes);
            let st = &bytes.reader.state;
            (st.terminal.clone(), st.end.clone(), st.last_request_at)
        };
        // A process that ended without a terminal event died: the route must
        // still hear that the turn is over.
        if let (None, Some(handler), false) = (&terminal, &self.handler, stalled) {
            let code = exit_code.map_or_else(|| "signal".to_string(), |c| c.to_string());
            handler.event("onError", vec![format!("the turn's process ended without finishing (exit {code})").into()]);
        }
        // The broker forgets the session on every ending a server has read: a
        // dead store left behind is taken later for a newer row's turn.
        owner.broker.kill(&self.id);
        self.done.send_replace(Some(DetachedTurnResult { terminal, end, last_request_at, exit_code, stalled }));
    }

    /// Starts re-attaching on every reconnect. Called once the broker knows the
    /// session: before the spawn's ack a reconnect finds it missing.
    fn arm_reconnect(self: &Arc<Self>) {
        if self.is_settled() {
            return;
        }
        let Some(owner) = self.owner.upgrade() else { return };
        self.undo.off_reconnect();
        let follow = Arc::downgrade(self);
        let off = owner.broker.on_reconnect(Box::new(move || {
            let Some(follow) = follow.upgrade() else { return };
            let Some(owner) = follow.owner.upgrade() else { return };
            if follow.is_settled() {
                return;
            }
            let runtime = follow.runtime.clone();
            runtime.spawn(async move {
                let consumed = lock(&follow.bytes).consumed;
                match owner.broker.attach_whole(&follow.id, consumed, None).await {
                    Ok(r) => {
                        if !follow.is_settled() && (r.missing || !r.alive) {
                            follow.finish(r.exit_code);
                        }
                    }
                    Err(e) => eprintln!("[native-detached] {}: re-attach after a reconnect failed: {e}", follow.id),
                }
            });
        }));
        *lock(&self.undo.reconnect) = Some(off);
    }
}

struct Sink(Arc<Follow>);

impl BrokerSink for Sink {
    fn on_data(&self, chunk: &[u8], offset: u64) {
        let follow = &self.0;
        let ended = {
            let mut bytes = lock(&follow.bytes);
            let end_at = offset + chunk.len() as u64;
            if end_at <= bytes.consumed {
                return;
            }
            if bytes.consumed == 0 {
                if let Some(first) = lock(&follow.on_first_byte).take() {
                    first();
                }
            }
            let skip = bytes.consumed.saturating_sub(offset) as usize;
            bytes.consumed = end_at;
            bytes.reader.push_bytes(chunk.get(skip..).unwrap_or_default());
            bytes.reader.state.end.is_some()
        };
        // `end` is the last line the host writes: the turn is over even if the
        // exit frame is late (or lost with a socket).
        if ended {
            follow.finish(Some(0));
        }
    }

    fn on_stderr(&self, chunk: &[u8]) {
        for (stdout, line) in lock(&self.0.stderr).push(&self.0.id, chunk) {
            if stdout {
                println!("{line}");
            } else {
                eprintln!("{line}");
            }
        }
    }

    fn on_exit(&self, code: Option<i64>, end_offset: Option<u64>) {
        let follow = &self.0;
        let (ended, consumed) = {
            let bytes = lock(&follow.bytes);
            (bytes.reader.state.end.is_some(), bytes.consumed)
        };
        // Bytes past what was folded: a stretch spent detached. Read them first.
        if ended || end_offset.is_some_and(|end| end <= consumed) || follow.is_settled() {
            follow.finish(code);
            return;
        }
        let follow = Arc::clone(follow);
        let runtime = follow.runtime.clone();
        runtime.spawn(async move {
            let Some(owner) = follow.owner.upgrade() else { return };
            if let Err(e) = owner.broker.attach_whole(&follow.id, consumed, Some(1)).await {
                eprintln!("[native-detached] {}: could not fetch the tail ({e}), closing without it", follow.id);
            }
            follow.finish(code);
        });
    }
}

/// The host's stderr, line by line, into the server's logs: `[native] ` lines
/// go to stdout, where the token audit reads them.
#[derive(Default)]
pub struct HostLog {
    decoder: Utf8Chunks,
    pending: String,
}

impl HostLog {
    /// The whole lines of this chunk, tagged; `true` = for stdout.
    pub fn push(&mut self, id: &str, chunk: &[u8]) -> Vec<(bool, String)> {
        let text = self.decoder.push(chunk);
        self.pending.push_str(&text);
        let mut out = Vec::new();
        while let Some(at) = self.pending.find('\n') {
            let line: String = self.pending.drain(..=at).collect();
            let line = crate::engine::text::trim(&line);
            if !line.is_empty() {
                out.push((line.starts_with("[native] "), format!("[native-detached] {id}: {}", head_units(line, 2_000))));
            }
        }
        out
    }
}

/// How to start one turn.
#[derive(Default)]
pub struct RunOptions {
    pub on_usage: Option<OnUsage>,
    pub signal: Option<AbortSignal>,
    /// The host's environment; this process's when absent.
    pub env: Option<BTreeMap<String, String>>,
    /// The host has its spec: from now on it reads control lines.
    pub on_started: Option<Box<dyn FnOnce() + Send>>,
}

struct Inner {
    broker: Arc<dyn Broker>,
    turn_host: Arc<TurnHost>,
    host: Arc<dyn SessionHost>,
    /// Where the turn's effects on server-wide state land (`turn-effects.ts`).
    tools: ToolDeps,
    followed: Mutex<HashMap<String, Arc<Undo>>>,
    /// The server's environment switches.
    env: Arc<dyn Fn() -> BTreeMap<String, String> + Send + Sync>,
}

#[derive(Clone)]
pub struct Detached {
    inner: Arc<Inner>,
}

pub fn process_env() -> BTreeMap<String, String> {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

impl Detached {
    pub fn new(
        broker: Arc<dyn Broker>,
        turn_host: Arc<TurnHost>,
        host: Arc<dyn SessionHost>,
        memo: Arc<dyn ProviderMemo>,
        commands: Arc<dyn CommandRegistry>,
        env: Arc<dyn Fn() -> BTreeMap<String, String> + Send + Sync>,
    ) -> Self {
        // The effects reach these two alone.
        let tools = ToolDeps { memo, commands, ..ToolDeps::default() };
        Self { inner: Arc::new(Inner { broker, turn_host, host, tools, followed: Mutex::new(HashMap::new()), env }) }
    }

    pub fn enabled(&self) -> bool {
        native_detached_enabled(&(self.inner.env)())
    }

    pub fn env(&self) -> BTreeMap<String, String> {
        (self.inner.env)()
    }

    pub fn broker(&self) -> &Arc<dyn Broker> {
        &self.inner.broker
    }

    fn follow(&self, id: &str, handler: Option<Arc<dyn StreamHandler>>, on_usage: Option<OnUsage>) -> Arc<Follow> {
        let inner = &self.inner;
        let session_key = session_key_of_broker_id(id).unwrap_or(id).to_string();
        let runtime = tokio::runtime::Handle::current();
        let control = {
            let (detached, id, runtime) = (self.clone(), id.to_string(), runtime.clone());
            move |msg: HostControl| {
                let (detached, id) = (detached.clone(), id.clone());
                runtime.spawn(async move { detached.send_control(&id, &msg, false).await });
            }
        };
        let effects = Arc::new(apply_turn_effects(&inner.tools, &session_key, control));
        let on_event: OnEvent = {
            let (host, effects) = (inner.host.clone(), effects.clone());
            Arc::new(move |ev: &Value| {
                match ev["e"].as_str() {
                    Some("steered") => host.steer_taken(&session_key, &ev["items"]),
                    Some("end") if ev["steerLeft"].as_array().is_some_and(|l| !l.is_empty()) => {
                        host.steer_left_by_host(&session_key, &ev["steerLeft"], ev["stoppedByPerson"] == true);
                    }
                    _ => {}
                }
                effects.apply(ev);
            })
        };
        let detect = {
            let host = inner.host.clone();
            Arc::new(move |name: &str, input: &Value| host.detect_user_input_request(name, input))
        };
        let reader = JournalReader::new(handler.clone(), detect, on_usage, Some(on_event));
        let undo = Arc::new(Undo { reconnect: Mutex::new(None), effects, delivery: Mutex::new(None) });
        let follow = Arc::new(Follow {
            owner: Arc::downgrade(inner),
            id: id.to_string(),
            handler,
            bytes: Mutex::new(Bytes { reader, consumed: 0 }),
            stderr: Mutex::new(HostLog::default()),
            settled: Mutex::new(false),
            done: watch::channel(None).0,
            undo: undo.clone(),
            runtime,
            on_first_byte: Mutex::new(None),
        });
        inner.broker.register_handlers(id, Arc::new(Sink(follow.clone())));
        lock(&inner.followed).insert(id.to_string(), undo);
        follow
    }

    fn drop_follow(&self, id: &str) {
        let undo = lock(&self.inner.followed).remove(id);
        if let Some(undo) = undo {
            undo.run();
        }
        self.inner.broker.unregister(id);
    }

    /// One control line to the host. A socket being re-made is waited for once;
    /// past that the line is lost, or the process is killed when `or_kill`.
    async fn send_control(&self, id: &str, msg: &HostControl, or_kill: bool) {
        let broker = &self.inner.broker;
        let value = serde_json::to_value(msg).unwrap_or(Value::Null);
        let line = spec_line(&value);
        if broker.write(id, &line).is_ok() {
            return;
        }
        let sent = match broker.ensure_connected().await {
            Ok(()) => broker.write(id, &line),
            Err(e) => Err(e),
        };
        if let Err(e) = sent {
            eprintln!("[native-detached] {id}: could not send {}: {e}", value["t"].as_str().unwrap_or_default());
            if or_kill {
                broker.kill(id);
            }
        }
    }

    /// Starts a turn in its own process and follows it to the end; the handler
    /// has had every event by then.
    pub async fn run(&self, spec: &Value, handler: Arc<dyn StreamHandler>, options: RunOptions) -> Result<DetachedTurnResult, TurnError> {
        let inner = &self.inner;
        if !self.enabled() {
            return Err(TurnError::Start(BROKER_OFF_MESSAGE.into()));
        }
        let session_key = spec["sessionKey"].as_str().unwrap_or_default().to_string();
        let id = broker_id_for(&session_key);
        inner.broker.ensure_connected().await.map_err(TurnError::Broker)?;
        // A host still alive under this id is a turn nobody follows: the
        // broker's spawn is idempotent per id and would hand us its stream.
        self.end_stray(&id).await;
        let env = options.env.unwrap_or_else(|| self.env());
        let bin = inner.turn_host.require(&env, options.signal.as_ref()).await.map_err(TurnError::Start)?;
        // The host reads control lines once it has its spec, which its first journal byte proves.
        let on_started = Arc::new(Mutex::new(options.on_started));
        let mut attempt = 0;
        loop {
            // The second try gets a process of its own: the pooled one may be what is stuck.
            let pool = if attempt == 0 { host_pool(&env) } else { None };
            let follow = self.follow(&id, Some(handler.clone()), options.on_usage.clone());
            let announce = on_started.clone();
            *lock(&follow.on_first_byte) = Some(Box::new(move || {
                let started = lock(&announce).take();
                if let Some(started) = started {
                    started();
                }
            }));
            let result = self.run_on_host(&follow, spec, &env, &bin, pool, options.signal.as_ref()).await?;
            if !result.stalled {
                return Ok(result);
            }
            if attempt == 0 && options.signal.as_ref().is_none_or(|s| !s.aborted()) {
                eprintln!("[native-detached] {id}: the turn never started, running it again in a new process");
                attempt += 1;
                continue;
            }
            eprintln!("[native-detached] {id}: {NEVER_STARTED_MESSAGE}");
            handler.event("onError", vec![NEVER_STARTED_MESSAGE.into()]);
            return Ok(DetachedTurnResult { terminal: Some(json!({ "e": "error", "msg": NEVER_STARTED_MESSAGE })), ..result });
        }
    }

    /// One spawn of the turn, followed to its end or to the verdict that it never ran.
    async fn run_on_host(
        &self,
        follow: &Arc<Follow>,
        spec: &Value,
        env: &BTreeMap<String, String>,
        bin: &str,
        pool: Option<HostPool>,
        signal: Option<&AbortSignal>,
    ) -> Result<DetachedTurnResult, TurnError> {
        let inner = &self.inner;
        let session_key = spec["sessionKey"].as_str().unwrap_or_default();
        let id = broker_id_for(session_key);
        // One id per spawn: the host runs it once, however many times the line is written.
        let mut delivered = spec.clone();
        delivered["deliveryId"] = delivery_id().into();
        let line = spec_line(&delivered);
        let started = async {
            let failed = |detail: &str| TurnError::Start(host_spawn_failed_message(bin, detail, &inner.turn_host.lookup.tree));
            let cwd = [spec["workspace"].as_str(), env.get("HOME").map(String::as_str)]
                .into_iter()
                .flatten()
                .find(|c| !c.is_empty())
                .unwrap_or("/")
                .to_string();
            let request = SpawnRequest { cli_path: bin.to_string(), args: Vec::new(), cwd, env: env.clone(), pool };
            let pid = inner.broker.spawn(&id, request).await.map_err(|e| match e {
                SpawnError::Refused(why) => failed(&why),
                SpawnError::Broker(why) => TurnError::Broker(why),
            })?;
            // A binary that cannot be executed: the broker acks with no pid.
            let pid = pid.ok_or_else(|| failed("no process was created"))?;
            println!("[native-detached] {id}: turn host {bin} pid {pid}");
            follow.undo.effects.set_host_pid(pid);
            // A line that does not leave, or is lost on the way, is sent again by the watch.
            if let Err(e) = inner.broker.write(&id, &line) {
                eprintln!("[native-detached] {id}: could not send the spec: {e}");
            }
            Ok::<(), TurnError>(())
        };
        if let Err(error) = started.await {
            self.drop_follow(&id);
            // A process that started without its spec would wait for ever.
            inner.broker.kill(&id);
            return Err(error);
        }
        follow.arm_reconnect();
        let every = number_or(self.env().get("TOPICS_TURN_FIRST_BYTE_MS"), FIRST_BYTE_MS);
        follow.watch_delivery(Duration::from_millis(every as u64), Some(line));
        let done = Done(follow.done.subscribe()).wait();
        let Some(signal) = signal else { return Ok(done.await) };
        tokio::pin!(done);
        tokio::select! {
            biased;
            () = signal.cancelled() => {
                let cause = cause_text(signal);
                // A host that has said nothing may not have its spec, and would read a Stop as one.
                if !follow.abort_unheard(&cause) {
                    self.abort(session_key, &cause).await;
                }
                Ok(done.await)
            }
            r = &mut done => Ok(r),
        }
    }

    /// A steered message to the turn's process.
    pub async fn steer(&self, session_key: &str, mut item: Value) {
        // `prompt` is what the model reads; the row is still written from `text`.
        let worked_out = item["meta"]["prompt"].as_str().map(str::to_string);
        if let Some(prompt) = worked_out.or_else(|| item["text"].as_str().map(topics_server_shared::shared::mention::with_mention_note)) {
            item["prompt"] = prompt.into();
        }
        self.send_control(&broker_id_for(session_key), &HostControl::Steer { item }, false).await;
    }

    /// Asks the turn's process to stop. If the line cannot be sent the process
    /// is killed: a lost Stop leaves a turn editing files.
    pub async fn abort(&self, session_key: &str, cause: &str) {
        self.send_control(&broker_id_for(session_key), &HostControl::Abort { cause: cause.into() }, true).await;
    }

    async fn end_stray(&self, id: &str) {
        let broker = &self.inner.broker;
        if !broker.has_live_session(id).await.unwrap_or(false) {
            return;
        }
        eprintln!("[native-detached] {id}: a turn process is still alive with no one following it, ending it first");
        let _ = broker.write(id, &spec_line(&json!({ "t": "abort", "cause": "superseded" })));
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if !broker.has_live_session(id).await.unwrap_or(false) {
                return;
            }
        }
        broker.kill(id);
    }

    /// A turn of this session no server follows, running or ended with its
    /// journal unread: followed silently to its end. `None` when there is none
    /// or it had no `end`.
    pub async fn await_stray(
        &self,
        session_key: &str,
        on_usage: Option<OnUsage>,
        on_found: impl FnOnce(Option<i64>) + Send,
    ) -> Result<Option<Value>, String> {
        let id = broker_id_for(session_key);
        let info = self.inner.broker.list().await.ok().and_then(|l| l.into_iter().find(|x| x.id == id));
        let Some(info) = info.filter(|i| i.alive || i.end_offset > 0) else { return Ok(None) };
        eprintln!(
            "[native-detached] {session_key}: a turn nobody follows {}, adopting it before the next one",
            if info.alive { "is still running" } else { "ended unread" }
        );
        on_found(info.created_at);
        let (_, done) = self.reattach(session_key, None, on_usage).await?;
        Ok(done.wait().await.end)
    }

    /// Finds a turn again after a restart: replays its journal into `handler`
    /// and keeps following.
    pub async fn reattach(
        &self,
        session_key: &str,
        handler: Option<Arc<dyn StreamHandler>>,
        on_usage: Option<OnUsage>,
    ) -> Result<(ReattachOutcome, Done), String> {
        let id = broker_id_for(session_key);
        self.inner.broker.ensure_connected().await?;
        let follow = self.follow(&id, handler, on_usage);
        let attached = match self.inner.broker.attach_whole(&id, 0, None).await {
            Ok(attached) => attached,
            Err(e) => {
                self.drop_follow(&id);
                return Err(e);
            }
        };
        follow.arm_reconnect();
        let every = number_or(self.env().get("TOPICS_TURN_FIRST_BYTE_MS"), FIRST_BYTE_MS);
        follow.watch_delivery(Duration::from_millis(every as u64), None);
        // After the replay, so commands that ended before the restart are not billed again.
        if let Some(pid) = self.inner.broker.pid_of(&id).await {
            follow.undo.effects.set_host_pid(pid);
        }
        let done = Done(follow.done.subscribe());
        // The replay arrived before the ack: the reader has the turn so far.
        let (terminal, asks) = {
            let bytes = lock(&follow.bytes);
            (bytes.reader.state.terminal.is_some(), !bytes.reader.state.open_asks.is_empty())
        };
        if !attached.missing && terminal {
            // A host killed between its terminal event and `end` gets no exit frame.
            if !attached.alive {
                follow.finish(attached.exit_code);
            }
            return Ok((ReattachOutcome::Completed, done));
        }
        if attached.missing || !attached.alive {
            follow.finish(attached.exit_code);
            return Ok((ReattachOutcome::Dead, done));
        }
        Ok((if asks { ReattachOutcome::AwaitingInput } else { ReattachOutcome::Live }, done))
    }

    /// Stops listening to these turns. The processes go on.
    pub fn detach_all<'a>(&self, session_keys: impl IntoIterator<Item = &'a String>) {
        for key in session_keys {
            let id = broker_id_for(key);
            self.inner.broker.detach(&id);
            self.drop_follow(&id);
        }
    }

    /// Live native turn processes, by session key.
    pub async fn live_sessions(&self) -> Result<Vec<String>, String> {
        let list = self.inner.broker.list().await?;
        Ok(list.iter().filter(|s| s.alive).filter_map(|s| session_key_of_broker_id(&s.id)).filter(|k| !k.is_empty()).map(str::to_owned).collect())
    }
}

pub(crate) fn cause_text(signal: &AbortSignal) -> String {
    let cause = signal.cause().and_then(|c| serde_json::to_value(c).ok());
    cause.and_then(|c| c.as_str().map(str::to_owned)).unwrap_or_else(|| UNNAMED_ABORT.into())
}

#[async_trait]
impl deps::TurnRunner for Detached {
    async fn run_detached_turn(
        &self,
        spec: Value,
        handler: Arc<dyn StreamHandler>,
        signal: Option<AbortSignal>,
        on_usage: deps::OnUsage,
    ) -> Result<HostedTurnResult, String> {
        let on_usage: OnUsage = Arc::new(move |u: &Value, _: Option<&str>| {
            on_usage(serde_json::from_value::<RoundUsage>(u.clone()).unwrap_or_default());
        });
        let options = RunOptions { on_usage: Some(on_usage), signal, ..RunOptions::default() };
        let r = self.run(&spec, handler, options).await.map_err(|e| e.to_string())?;
        Ok(HostedTurnResult {
            terminal: r.terminal.as_ref().and_then(|t| t["e"].as_str()).map(str::to_owned),
            turn_end: typed_end(&detached_turn_end(&r)),
        })
    }
}
