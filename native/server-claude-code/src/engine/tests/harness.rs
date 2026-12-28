//! The provider with every port faked: a broker that keeps each session's
//! output in memory (and replays it like the daemon), a host whose answers the
//! tests set, and sinks and observers that record.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

pub(super) use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_core::rusqlite::Connection;
use topics_server_core::Db;

pub(super) use super::super::*;
pub(super) use crate::api::{AbortReason, AttachResult, Broker, Reattach, SendOptions, SessionHandlers, SessionInfo, Sink, SpawnOpts, StreamSink};
pub(super) use crate::ports::engine::*;
use crate::ports::provider::{AgentEnv, ClaudeHooks, ClaudeSettings, Credentials, ProviderHold};
use crate::ports::turn::*;
pub(super) use crate::turn::persistent_process::PersistentProcess;
pub(super) use crate::turn::woken::WakeTicket;

pub(super) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

pub(super) async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

/// Polls until `done`, or fails after five seconds.
pub(super) async fn until(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..500 {
        if done() {
            return;
        }
        pause(10).await;
    }
    panic!("timed out waiting for {what}");
}

// ---------------------------------------------------------------- broker

#[derive(Default)]
pub(super) struct Session {
    pub store: Vec<u8>,
    pub alive: bool,
    pub attached: bool,
    /// How much of the store has gone out on the socket.
    pub sent: usize,
}

#[derive(Default)]
pub(super) struct Daemon {
    pub handlers: HashMap<String, Arc<dyn SessionHandlers>>,
    pub sessions: HashMap<String, Session>,
    pub writes: Vec<(String, String, Option<String>)>,
    pub signals: Vec<(String, String)>,
    pub kills: Vec<String>,
    /// Every attach asked: `(id, from)`.
    pub attaches: Vec<(String, u64)>,
    pub spawns: usize,
    /// What each spawn was asked with.
    pub opened: Vec<SpawnOpts>,
    pub pid: Option<i64>,
    pub spawn_delay_ms: u64,
    /// One per coming attach: how long its answer takes, or why it fails.
    pub attach_script: VecDeque<Result<u64, String>>,
    pub last_data_at: Option<i64>,
    reconnect: Vec<Arc<dyn Fn() + Send + Sync>>,
}

#[derive(Default)]
pub(super) struct FakeBroker(pub Mutex<Daemon>);

impl FakeBroker {
    /// A line of the child of `id`: stored, and delivered when attached.
    pub fn line(&self, id: &str, event: &Value) {
        self.bytes(id, format!("{event}\n").as_bytes());
    }

    pub fn bytes(&self, id: &str, bytes: &[u8]) {
        let (handlers, frame) = {
            let mut d = lock(&self.0);
            let s = d.sessions.entry(id.to_owned()).or_default();
            s.store.extend_from_slice(bytes);
            let mut frame = None;
            if s.attached {
                frame = Some((s.sent as u64, s.store[s.sent..].to_vec()));
                s.sent = s.store.len();
            }
            (d.handlers.get(id).cloned(), frame)
        };
        if let (Some(h), Some((offset, bytes))) = (handlers, frame) {
            h.on_data(&bytes, offset);
        }
    }

    pub fn detach_quietly(&self, id: &str) {
        if let Some(s) = lock(&self.0).sessions.get_mut(id) {
            s.attached = false;
        }
    }

    /// The child exits: the frame is a broadcast, attached or not.
    pub fn exit(&self, id: &str, code: Option<i32>) {
        let (handlers, end) = {
            let mut d = lock(&self.0);
            let Some(s) = d.sessions.get_mut(id) else { return };
            s.alive = false;
            let end = s.store.len() as u64;
            (d.handlers.get(id).cloned(), end)
        };
        if let Some(h) = handlers {
            h.on_exit(code, Some(end));
        }
    }

    pub fn stderr(&self, id: &str, text: &str) {
        let h = lock(&self.0).handlers.get(id).cloned();
        if let Some(h) = h {
            h.on_stderr(text.as_bytes());
        }
    }

    pub fn reconnect(&self) {
        let callbacks = lock(&self.0).reconnect.clone();
        callbacks.iter().for_each(|cb| cb());
    }

    pub fn store_len(&self, id: &str) -> u64 {
        lock(&self.0).sessions.get(id).map_or(0, |s| s.store.len() as u64)
    }

    /// The user lines written to the child of `id`.
    pub fn written(&self, id: &str) -> Vec<String> {
        lock(&self.0).writes.iter().filter(|w| w.0 == id && !w.1.is_empty()).map(|w| w.1.clone()).collect()
    }

    pub fn signals(&self, id: &str) -> Vec<String> {
        lock(&self.0).signals.iter().filter(|s| s.0 == id).map(|s| s.1.clone()).collect()
    }

    pub fn kills(&self, id: &str) -> usize {
        lock(&self.0).kills.iter().filter(|k| *k == id).count()
    }

    pub fn attaches(&self, id: &str) -> Vec<u64> {
        lock(&self.0).attaches.iter().filter(|a| a.0 == id).map(|a| a.1).collect()
    }

    async fn do_attach(&self, id: &str, from: u64) -> Result<AttachResult, Error> {
        let step = {
            let mut d = lock(&self.0);
            d.attaches.push((id.to_owned(), from));
            d.attach_script.pop_front()
        };
        match step {
            Some(Err(why)) => return Err(Error(why)),
            Some(Ok(ms)) => pause(ms).await,
            None => {}
        }
        let (handlers, frame, result) = {
            let mut d = lock(&self.0);
            let last_data_at = d.last_data_at;
            let handlers = d.handlers.get(id).cloned();
            match d.sessions.get_mut(id) {
                Some(s) => {
                    s.attached = true;
                    s.sent = s.store.len();
                    let at = (from as usize).min(s.store.len());
                    let frame = (at as u64, s.store[at..].to_vec());
                    let result = AttachResult {
                        end_offset: s.store.len() as u64,
                        alive: s.alive,
                        exit_code: None,
                        missing: false,
                        last_data_at,
                        protocol: 4,
                    };
                    (handlers, Some(frame), result)
                }
                None => {
                    let gone = AttachResult { end_offset: 0, alive: false, exit_code: None, missing: true, last_data_at: None, protocol: 4 };
                    (handlers, None, gone)
                }
            }
        };
        if let (Some(h), Some((offset, bytes))) = (handlers, frame) {
            if !bytes.is_empty() {
                h.on_data(&bytes, offset);
            }
        }
        Ok(result)
    }

    fn list_now(&self) -> Vec<SessionInfo> {
        lock(&self.0)
            .sessions
            .iter()
            .map(|(id, s)| SessionInfo {
                id: id.clone(),
                pid: 4242,
                alive: s.alive,
                exit_code: None,
                end_offset: s.store.len() as u64,
                created_at: 0,
            })
            .collect()
    }
}

impl Broker for FakeBroker {
    fn spawn<'a>(&'a self, id: &'a str, opts: SpawnOpts, handlers: Arc<dyn SessionHandlers>) -> Task<'a, Result<i64, Error>> {
        self.register_handlers(id, handlers);
        Box::pin(async move { Ok(self.spawn_child(id, opts).await?.pid.unwrap_or(0)) })
    }
    fn attach<'a>(&'a self, id: &'a str, from: u64, handlers: Arc<dyn SessionHandlers>) -> Task<'a, Result<AttachResult, Error>> {
        self.register_handlers(id, handlers);
        Box::pin(self.do_attach(id, from))
    }
    fn write<'a>(&'a self, id: &'a str, data: &'a str) -> Task<'a, Result<(), Error>> {
        Box::pin(async move { self.send_write(id, data, None) })
    }
    fn signal<'a>(&'a self, id: &'a str, signal: &'a str) -> Task<'a, Result<(), Error>> {
        Box::pin(async move { self.send_signal(id, signal) })
    }
    fn kill<'a>(&'a self, id: &'a str) -> Task<'a, Result<(), Error>> {
        Box::pin(async move {
            self.send_kill(id);
            Ok(())
        })
    }
    fn list<'a>(&'a self) -> Task<'a, Result<Vec<SessionInfo>, Error>> {
        Box::pin(async move { Ok(self.list_now()) })
    }
}

impl EngineBroker for FakeBroker {
    fn register_handlers(&self, id: &str, handlers: Arc<dyn SessionHandlers>) {
        lock(&self.0).handlers.insert(id.to_owned(), handlers);
    }
    fn unregister(&self, id: &str) {
        lock(&self.0).handlers.remove(id);
    }
    fn spawn_child<'a>(&'a self, id: &'a str, opts: SpawnOpts) -> Task<'a, Result<Spawned, Error>> {
        Box::pin(async move {
            let delay = lock(&self.0).spawn_delay_ms;
            if delay > 0 {
                pause(delay).await;
            }
            let mut d = lock(&self.0);
            d.spawns += 1;
            d.opened.push(opts);
            let s = d.sessions.entry(id.to_owned()).or_default();
            let resumed = s.alive;
            if !resumed {
                *s = Session { alive: true, attached: true, ..Session::default() };
            }
            Ok(Spawned { pid: Some(4242), resumed })
        })
    }
    fn attach_from<'a>(&'a self, id: &'a str, from: u64, _: Option<u32>) -> Task<'a, Result<AttachResult, Error>> {
        Box::pin(self.do_attach(id, from))
    }
    fn attach_whole<'a>(&'a self, id: &'a str, from: u64, _: Option<u32>) -> Task<'a, Result<AttachResult, Error>> {
        Box::pin(self.do_attach(id, from))
    }
    fn attach_live<'a>(&'a self, id: &'a str, _: Option<u32>) -> Task<'a, Result<(AttachResult, u64), Error>> {
        Box::pin(async move {
            let from = self.store_len(id);
            Ok((self.do_attach(id, from).await?, from))
        })
    }
    fn peek_sessions(&self) -> Task<'_, Result<Vec<SessionInfo>, Error>> {
        Box::pin(async move { Ok(self.list_now()) })
    }
    fn send_write(&self, id: &str, data: &str, mark: Option<&str>) -> Result<(), Error> {
        let mut d = lock(&self.0);
        d.writes.push((id.to_owned(), data.to_owned(), mark.map(str::to_owned)));
        // Only stored here: the provider holds its lock, the frame goes out
        // with the next line.
        if let (Some(mark), Some(s)) = (mark, d.sessions.get_mut(id)) {
            s.store.extend_from_slice(format!("{}\n", json!({ "type": "topics_delivered", "mark": mark })).as_bytes());
        }
        Ok(())
    }
    fn send_signal(&self, id: &str, signal: &str) -> Result<(), Error> {
        lock(&self.0).signals.push((id.to_owned(), signal.to_owned()));
        Ok(())
    }
    fn send_kill(&self, id: &str) {
        let mut d = lock(&self.0);
        d.kills.push(id.to_owned());
        d.handlers.remove(id);
        d.sessions.remove(id);
    }
    fn detach(&self, id: &str) {
        self.detach_quietly(id);
    }
    fn daemon_pid(&self) -> Option<i64> {
        lock(&self.0).pid
    }
    fn on_reconnect(&self, callback: Box<dyn Fn() + Send + Sync>) -> Box<dyn FnOnce() + Send> {
        lock(&self.0).reconnect.push(Arc::from(callback));
        Box::new(|| {})
    }
}

// ---------------------------------------------------------------- host

#[derive(Default)]
pub(super) struct Host {
    /// A dispatched card: its id, and the hook that asks it to delegate.
    pub card: Mutex<Option<String>>,
    pub delegation_hook: Mutex<Option<String>>,
    pub holds: Mutex<HashSet<String>>,
    pub released_at: Mutex<HashMap<String, i64>>,
    pub coordinators: Mutex<HashSet<String>>,
    pub fork: Mutex<Option<ForkFrom>>,
    pub consumed_forks: Mutex<Vec<String>>,
    pub ended_asks: Mutex<Vec<String>>,
    pub api_down: Mutex<Vec<&'static str>>,
}

impl Host {
    pub fn hold(&self, key: &str) {
        lock(&self.holds).insert(key.to_owned());
    }
    pub fn release(&self, key: &str) {
        if lock(&self.holds).remove(key) {
            lock(&self.released_at).insert(key.to_owned(), now());
        }
    }
}

impl EngineHost for Host {
    fn is_global_coordinator(&self, key: &str) -> bool {
        lock(&self.coordinators).contains(key)
    }
    fn card_id_for_session(&self, _: &str) -> Option<String> {
        lock(&self.card).clone()
    }
    fn apply_job_quota(&self, _: &str, _: &mut BTreeMap<String, String>) -> Option<u64> {
        None
    }
    fn permission_mode_for_autonomy(&self, a: &str) -> String {
        a.to_owned()
    }
    fn permission_prompt_tool(&self) -> String {
        "approve".into()
    }
    fn agent_workspace(&self, _: &str, default: Option<&str>) -> String {
        default.unwrap_or("/tmp").to_owned()
    }
    fn demote_agent_cli(&self, _: &str, _: &str, _: i64) {}
    fn hook_script_path(&self) -> Option<String> {
        None
    }
    fn session_worktree_hook_path(&self) -> Option<String> {
        None
    }
    fn delegation_hook_path(&self) -> Option<String> {
        lock(&self.delegation_hook).clone()
    }
    fn subagent_policy(&self, _: &str) -> Option<bool> {
        None
    }
    fn agent_system_prompt(&self, _: bool, _: bool) -> String {
        String::new()
    }
    fn claude_effort(&self, t: Option<&str>) -> Option<String> {
        t.map(str::to_owned)
    }
    fn mcp_output_tokens(&self) -> Option<u64> {
        None
    }
    fn record_cli_slash_commands(&self, _: &str, _: &Value) {}
    fn observe_plan_usage(&self, _: Value) {}
    fn read_fast_mode(&self, _: &Value) -> Option<Value> {
        None
    }
    fn same_fast_mode(&self, _: &Value, _: Option<&Value>) -> bool {
        true
    }
    fn fast_mode_command(&self, _: Option<&Value>, _: bool) -> Option<String> {
        None
    }
    fn fast_mode_multiplier(&self, _: &str) -> Value {
        1.into()
    }
    fn patch_fast_mode(&self, _: Value) {}
    fn probe_binary<'a>(&'a self, _: &'a str) -> Task<'a, BinaryProbe> {
        Box::pin(async { BinaryProbe::default() })
    }
    fn handoff_from_store(&self, _: &str) -> Option<String> {
        None
    }
    fn is_human_hold(&self, key: &str) -> bool {
        lock(&self.holds).contains(key)
    }
    fn release_human_hold(&self, key: &str, _: &str) {
        self.release(key);
    }
    fn end_ask(&self, key: &str) {
        lock(&self.ended_asks).push(key.to_owned());
        self.release(key);
    }
    fn classify_result_event(&self, event: &Value) -> Value {
        json!({ "end": if event["is_error"] == true { "error" } else { "end_turn" } })
    }
    fn set_session_cli_pid(&self, _: &str, _: i64) {}
    fn clear_session_cli_pid(&self, _: &str) {}
    fn consume_fork(&self, key: &str) {
        lock(&self.consumed_forks).push(key.to_owned());
        *lock(&self.fork) = None;
    }
    fn restore_swept_transcript(&self, _: &str, _: &str, _: &str) {}
    fn fork_start(&self, _: &str, _: &str, exists: bool) -> Option<ForkFrom> {
        lock(&self.fork).clone().filter(|_| !exists)
    }
    fn main_assistant(&self, jsonl: &str, _: Option<&str>) -> Option<(String, String)> {
        Some(("uuid-1".into(), jsonl.trim().to_owned()))
    }
    fn newest_sonnet_id(&self) -> String {
        "claude-sonnet".into()
    }
    fn live_model_ids(&self) -> Task<'_, Vec<String>> {
        Box::pin(async { Vec::new() })
    }
    fn declared_windows(&self, _: &[String]) -> BTreeMap<String, u64> {
        BTreeMap::new()
    }
}

impl InputHost for Host {
    fn partial_args_emit_ms(&self) -> i64 {
        50
    }
    fn extract_primary_tool_arg(&self, _: &str) -> Option<(String, String)> {
        None
    }
    fn detect_user_input_request(&self, name: &str, input: &Value) -> Option<Value> {
        (name == "AskUserQuestion" || name == "mcp__topics__ask_user_question").then(|| json!({ "kind": "questions", "questions": input["questions"] }))
    }
    fn is_spawned_child_session(&self, _: &str) -> bool {
        false
    }
}
impl Transcripts for Host {
    fn claude_transcript_path(&self, cwd: &str, id: &str) -> PathBuf {
        Path::new(cwd).join(format!("{id}.jsonl"))
    }
    fn find_claude_transcript(&self, cwd: &str, id: &str) -> Option<PathBuf> {
        Some(self.claude_transcript_path(cwd, id)).filter(|p| p.exists())
    }
}
impl McpHost for Host {
    fn topics_home(&self) -> String {
        "/nowhere".into()
    }
    fn issue_session_token_file(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn bridge_launch(&self, flags: &[String]) -> (String, Vec<String>) {
        ("topics-mcp".into(), flags.to_vec())
    }
    fn resolve_inherited_mcp(&self) -> InheritedMcp {
        InheritedMcp::default()
    }
    fn gateway_server_spec(&self, _: &str, _: &str) -> Option<Value> {
        None
    }
}
impl Dispatch for Host {
    fn is_dispatched(&self, _: &str) -> bool {
        lock(&self.card).is_some()
    }
}
impl HumanHold for Host {
    fn released_at(&self, key: &str) -> Option<i64> {
        lock(&self.released_at).get(key).copied()
    }
}
impl StopReasons for Host {
    fn cancelled(&self, cause: &str, detail: Option<&str>) -> Value {
        let mut end = json!({ "end": "cancelled", "cause": cause });
        if let Some(d) = detail {
            end["detail"] = d.into();
        }
        end
    }
}
impl ClaudeHooks for Host {
    fn topics_hooks(&self, _: &str) -> Value {
        json!({})
    }
    fn worktree_hooks(&self, _: &str) -> Value {
        json!({})
    }
    fn live_checkout_guard_hooks(&self) -> Value {
        json!({})
    }
}
impl AgentEnv for Host {
    fn agent_base_env(&self) -> BTreeMap<String, String> {
        BTreeMap::new()
    }
    fn ask_transport_ceiling_ms(&self) -> u64 {
        1
    }
}
impl ProviderHold for Host {
    fn hold_for_api_down(&self, _: i64) {
        lock(&self.api_down).push("hold");
    }
    fn lift_api_down_hold(&self, _: i64) {
        lock(&self.api_down).push("lift");
    }
}
impl Credentials for Host {
    fn read_files(&self) -> Result<Option<Value>, Error> {
        Ok(None)
    }
    fn read(&self) -> Task<'_, Result<Option<Value>, Error>> {
        Box::pin(async { Ok(None) })
    }
}
impl ClaudeSettings for Host {
    fn claude_model(&self) -> Option<String> {
        None
    }
    fn claude_max_tokens(&self) -> Option<f64> {
        None
    }
}

// ---------------------------------------------------------------- timers

struct Stopper(Arc<AtomicBool>);
impl TurnDeadline for Stopper {
    fn clear(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
    fn note_activity(&self) {}
}
struct Timers(Handle);
impl Deadlines for Timers {
    fn arm(&self, ms: u64, rearm: u64, waiting: Box<dyn Fn() -> bool + Send + Sync>, expired: Box<dyn FnOnce() + Send>) -> Box<dyn TurnDeadline> {
        let stopped = Arc::new(AtomicBool::new(false));
        let flag = stopped.clone();
        self.0.spawn(async move {
            let mut wait = ms;
            loop {
                pause(wait).await;
                if flag.load(Ordering::SeqCst) {
                    return;
                }
                if !waiting() {
                    break;
                }
                wait = rearm;
            }
            expired();
        });
        Box::new(Stopper(stopped))
    }
}

// ---------------------------------------------------------------- sinks and observers

#[derive(Default)]
pub(super) struct Tape(pub Mutex<Vec<(&'static str, Vec<Value>)>>);

impl StreamSink for Tape {
    fn emit(&self, event: StreamEvent) {
        lock(&self.0).push((event.method, event.args));
    }
}

impl Tape {
    pub fn new() -> Arc<Tape> {
        Arc::default()
    }
    pub fn methods(&self) -> Vec<&'static str> {
        lock(&self.0).iter().map(|c| c.0).collect()
    }
    pub fn all(&self, method: &str) -> Vec<Vec<Value>> {
        lock(&self.0).iter().filter(|c| c.0 == method).map(|c| c.1.clone()).collect()
    }
    pub fn count(&self, method: &str) -> usize {
        self.all(method).len()
    }
    pub fn text(&self) -> String {
        self.all("onTextDelta").iter().filter_map(|a| a[0].as_str().map(str::to_owned)).collect()
    }
    pub fn done(&self) -> Option<String> {
        self.all("onDone").first().and_then(|a| a[0]["result"].as_str().map(str::to_owned))
    }
    pub fn errors(&self) -> Vec<String> {
        self.all("onError").iter().filter_map(|a| a[0].as_str().map(str::to_owned)).collect()
    }
    /// The `turnEnd` of each `onAborted`.
    pub fn aborted(&self) -> Vec<Value> {
        self.all("onAborted").iter().map(|a| a[0]["turnEnd"].clone()).collect()
    }
    pub fn ended(&self) -> bool {
        self.methods().iter().any(|m| matches!(*m, "onDone" | "onError" | "onAborted"))
    }
}

pub(super) fn sink(t: &Arc<Tape>) -> Sink {
    t.clone()
}

type OnWake = Box<dyn FnMut(&str, WakeTicket) -> WokenAnswer + Send>;
type Changes = Vec<(String, Vec<crate::turn::persistent_process::OwedChange>)>;
type Closed = Vec<(String, Vec<String>, &'static str, bool)>;

#[derive(Default)]
pub(super) struct Watch {
    pub wake: Mutex<Option<OnWake>>,
    pub wakes: Mutex<Vec<(String, Vec<Value>, WakeTicket)>>,
    pub released: Mutex<Vec<String>>,
    pub cli: Mutex<Vec<(String, bool)>>,
    pub closed: Mutex<Closed>,
    pub ended: Mutex<Vec<(String, &'static str, bool)>>,
    pub owed: Mutex<Changes>,
}

impl EngineObservers for Watch {
    fn woken_turn(&self, key: &str, events: Vec<Value>, ticket: WakeTicket) -> Result<WokenAnswer, Error> {
        lock(&self.wakes).push((key.to_owned(), events, ticket));
        Ok(lock(&self.wake).as_mut().map_or(WokenAnswer::Declined, |f| f(key, ticket)))
    }
    fn turn_released(&self, key: &str) {
        lock(&self.released).push(key.to_owned());
    }
    fn cli_turn(&self, key: &str, open: bool) {
        lock(&self.cli).push((key.to_owned(), open));
    }
    fn background_closed(&self, key: &str, tasks: &[String], why: crate::turn::persistent_process::ClosedWhy, cron: bool) {
        lock(&self.closed).push((key.to_owned(), tasks.to_vec(), why.as_str(), cron));
    }
    fn process_ended(&self, key: &str, cause: &'static str, by_person: bool) {
        lock(&self.ended).push((key.to_owned(), cause, by_person));
    }
    fn config_owed(&self, key: &str, changes: &[crate::turn::persistent_process::OwedChange]) {
        lock(&self.owed).push((key.to_owned(), changes.to_vec()));
    }
}

// ---------------------------------------------------------------- the provider under test

pub(super) struct H {
    pub p: ClaudeCodeProvider,
    pub broker: Arc<FakeBroker>,
    pub host: Arc<Host>,
    pub obs: Arc<Watch>,
    pub db: PathBuf,
}

static SEQ: AtomicU64 = AtomicU64::new(0);

/// A database with the columns the provider reads, one topic per key.
fn database() -> PathBuf {
    let n = SEQ.fetch_add(1, Ordering::SeqCst);
    let path = std::env::temp_dir().join(format!("engine-test-{}-{n}.db", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = Connection::open(&path).expect("a test database");
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE claude_code_sessions (session_key TEXT PRIMARY KEY, claude_session_id TEXT, created_at TEXT, updated_at TEXT);
         CREATE TABLE topics (session_key TEXT, effort TEXT, model TEXT, provider TEXT, mcp_policy TEXT, autonomy_level TEXT);
         CREATE TABLE messages (id TEXT, session_key TEXT, role TEXT, content TEXT, parent_id TEXT, branch_index INTEGER, partial INTEGER);
         CREATE TABLE active_branches (parent_id TEXT, session_key TEXT, active_branch_index INTEGER);",
    )
    .expect("the test schema");
    path
}

impl H {
    pub fn new() -> H {
        H::with(|_| {})
    }

    pub fn with(set: impl FnOnce(&mut EngineOptions)) -> H {
        H::on(Arc::default(), set)
    }

    pub fn on(broker: Arc<FakeBroker>, set: impl FnOnce(&mut EngineOptions)) -> H {
        let (host, obs, db) = (Arc::<Host>::default(), Arc::<Watch>::default(), database());
        let p = build(&db, &broker, &host, &obs, set);
        H { p, broker, host, obs, db }
    }

    pub fn inner(&self) -> &Arc<Inner> {
        &self.p.inner
    }

    /// A pooled record with a child in the daemon, as Bun's `fakePP`.
    pub fn stub(&self, key: &str) -> u64 {
        lock(&self.broker.0).sessions.entry(key.to_owned()).or_insert_with(|| Session { alive: true, attached: true, ..Session::default() });
        let mut st = self.inner().lock();
        let id = self.inner().adopt_broker_process(&mut st, key);
        st.pool.insert(key.to_owned(), id);
        id
    }

    pub fn rec<R>(&self, key: &str, f: impl FnOnce(&mut Rec) -> R) -> R {
        let id = *self.inner().lock().pool.get(key).expect("a pooled record");
        self.inner().with(id, |_, rec| f(rec)).expect("the record")
    }

    pub fn pp<R>(&self, key: &str, f: impl FnOnce(&mut PersistentProcess) -> R) -> R {
        self.rec(key, |r| f(&mut r.pp))
    }

    pub fn pooled(&self, key: &str) -> bool {
        self.inner().lock().pool.contains_key(key)
    }

    pub fn parked(&self) -> usize {
        self.inner().lock().parked.len()
    }

    /// One event straight into the pooled record (`handleStreamEvent`).
    pub fn feed(&self, key: &str, event: Value) {
        let id = *self.inner().lock().pool.get(key).expect("a pooled record");
        self.inner().with(id, |st, rec| self.inner().handle_stream_event(st, rec, &event));
    }

    pub fn close(&self, key: &str, code: Option<i32>) {
        let id = *self.inner().lock().pool.get(key).expect("a pooled record");
        self.inner().with(id, |st, rec| {
            let alive = rec.pp.alive;
            self.inner().on_session_closed(st, rec, code, alive);
        });
    }

    pub fn kill(&self, key: &str, cause: crate::turn::persistent_process::KillCause) {
        let id = *self.inner().lock().pool.get(key).expect("a pooled record");
        self.inner().with(id, |st, rec| self.inner().kill_process(st, rec, cause));
    }

    pub fn send(&self, key: &str, text: &str, tape: &Arc<Tape>) -> tokio::task::JoinHandle<SendOutcome> {
        self.send_with(key, text, tape, json!({}))
    }

    pub fn send_with(&self, key: &str, text: &str, tape: &Arc<Tape>, options: Value) -> tokio::task::JoinHandle<SendOutcome> {
        let (p, key, text, sink) = (self.p.clone(), key.to_owned(), text.to_owned(), sink(tape));
        let options = SendOptions { run_id: None, options: options.as_object().cloned().unwrap_or_default() };
        tokio::spawn(async move { p.send(&key, &text, sink, options).await.expect("a send does not fail") })
    }

    /// Waits for the n-th user line to reach the child.
    pub async fn wrote(&self, key: &str, n: usize) {
        until("the write", || self.broker.written(key).len() >= n).await;
    }

    pub async fn abort(&self, key: &str, reason: AbortReason) {
        self.p.abort(key, reason).await;
    }
}

fn build(db: &Path, broker: &Arc<FakeBroker>, host: &Arc<Host>, obs: &Arc<Watch>, set: impl FnOnce(&mut EngineOptions)) -> ClaudeCodeProvider {
    let deps = EngineDeps {
        broker: broker.clone(),
        cursor: Arc::new(BridgeCursor),
        deadlines: Arc::new(Timers(Handle::current())),
        host: host.clone(),
        observers: obs.clone(),
        input: host.clone(),
        transcripts: host.clone(),
        mcp: host.clone(),
        dispatch: host.clone(),
        holds: host.clone(),
        stops: host.clone(),
        hooks: host.clone(),
        agent_env: host.clone(),
        api_hold: host.clone(),
        credentials: host.clone(),
        settings: host.clone(),
        app_root: std::env::temp_dir(),
        db: Some(Db::new(Some(db.to_path_buf()), ["claude_code_sessions".to_owned()])),
    };
    let mut options = EngineOptions::new(ProviderConfig::default());
    options.use_ai_bridge = true;
    set(&mut options);
    ClaudeCodeProvider::new(deps, options, Handle::current())
}

// ---------------------------------------------------------------- lines of a CLI

pub(super) fn init() -> Value {
    json!({ "type": "system", "subtype": "init" })
}
pub(super) fn said(text: &str) -> Value {
    json!({ "type": "assistant", "message": { "role": "assistant", "content": [{ "type": "text", "text": text }] } })
}
pub(super) fn result(text: &str) -> Value {
    json!({ "type": "result", "subtype": "success", "is_error": false, "num_turns": 1, "result": text, "duration_ms": 10 })
}
pub(super) fn tool_use(id: &str, name: &str, input: Value) -> Value {
    json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": id, "name": name, "input": input }] } })
}
pub(super) fn tool_result(id: &str, content: &str) -> Value {
    json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": content }] } })
}

/// The recorded session of `background-work.fixture.ts`.
pub(super) fn recorded_background() -> Vec<Value> {
    include_str!("../../../../../tests/fixtures/claude-cli-2.1.282-background-work.ndjson")
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect()
}
