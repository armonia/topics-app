//! Fakes of the session group: a broker whose store the test writes, the
//! server's functions reduced to constants, and a scripted model on 127.0.0.1.
#![allow(dead_code)]

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use topics_server_native_agent::access::{Access, AccessPorts, Env};
use topics_server_native_agent::api::{AbortSignal, AgentMessage, ChatRole, Content, StreamHandler, ToolSpec};
use topics_server_native_agent::engine::agent_loop::{run_agent_turn, AgentTurnOptions};
use topics_server_native_agent::engine::context_window::Calibration;
use topics_server_native_agent::engine::deps::ImageNotes;
use topics_server_native_agent::engine::Engine;
use topics_server_native_agent::ports::*;
use topics_server_native_agent::session::host_binary::{Lookup, TurnHost};
use topics_server_native_agent::session::provider::{Fleet, KeepAlive, ProviderDeps};
use topics_server_native_agent::session::{Detached, NativeProvider, ProviderConfig};
use topics_server_native_agent::tools::deps::RoundUsage;
use topics_server_native_agent::tools::topics::TopicsArgs;
use topics_server_native_agent::wiring::{tool_deps, GuardPorts, ToolPorts, Wiring};

#[path = "access_fakes.rs"]
mod access_fakes;

pub fn scratch(name: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!("session-{name}-{}-{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

// ── The handler ────────────────────────────────────────────────────────────

#[derive(Default)]
pub struct Heard(Mutex<Vec<(String, Vec<Value>)>>);

impl Heard {
    pub fn new() -> Arc<Self> {
        Arc::default()
    }
    pub fn names(&self) -> Vec<String> {
        self.0.lock().unwrap().iter().map(|(n, _)| n.clone()).collect()
    }
    pub fn last(&self) -> (String, Vec<Value>) {
        self.0.lock().unwrap().last().cloned().unwrap()
    }
    pub fn args_of(&self, name: &str) -> Vec<Vec<Value>> {
        self.0.lock().unwrap().iter().filter(|(n, _)| n == name).map(|(_, a)| a.clone()).collect()
    }
    pub fn texts(&self) -> Vec<String> {
        self.args_of("onTextDelta").iter().map(|a| a[0].as_str().unwrap().to_string()).collect()
    }
}

impl StreamHandler for Heard {
    fn event(&self, event: &str, args: Vec<Value>) {
        self.0.lock().unwrap().push((event.into(), args));
    }
}

/// The journal of a turn that answers `text` and ends.
pub fn answer(text: &str) -> Vec<Value> {
    vec![
        json!({ "e": "text", "d": text }),
        json!({ "e": "done" }),
        json!({ "e": "end", "history": [{ "role": "user", "content": "q" }, { "role": "assistant", "content": text }] }),
    ]
}

// ── The broker ─────────────────────────────────────────────────────────────

#[derive(Default)]
struct Session {
    store: Vec<u8>,
    alive: bool,
    exit_code: Option<i64>,
    attached: bool,
}

#[derive(Default)]
struct Table {
    sessions: HashMap<String, Session>,
    sinks: HashMap<String, Arc<dyn BrokerSink>>,
    hooks: Vec<Arc<dyn Fn() + Send + Sync>>,
    lines: Vec<String>,
    killed: Vec<String>,
    answers: VecDeque<Vec<Value>>,
    exit_after: Option<Option<i64>>,
    refuse: Option<String>,
    no_pid: bool,
    /// The next line dies with the socket it was written to.
    lose_next: bool,
    /// The spawn is acknowledged late, and the session unknown until then.
    slow_spawn: bool,
    /// The store cannot be read back: an attach replays nothing.
    unreadable: bool,
    /// How many times the sessions were listed.
    listed: usize,
    unreachable: Option<String>,
}

/// The first line written to a spawned session is its spec: it is answered with
/// the next scripted journal, when there is one.
#[derive(Default)]
pub struct MemoryBroker(Mutex<Table>);

impl MemoryBroker {
    pub fn answer_with(&self, answers: Vec<Vec<Value>>) {
        self.0.lock().unwrap().answers.extend(answers);
    }
    pub fn exit_after_answer(&self, code: Option<i64>) {
        self.0.lock().unwrap().exit_after = Some(code);
    }
    pub fn refuse(&self, why: &str) {
        self.0.lock().unwrap().refuse = Some(why.into());
    }
    pub fn no_pid(&self) {
        let mut t = self.0.lock().unwrap();
        t.refuse = None;
        t.no_pid = true;
    }
    pub fn lose_next_line(&self) {
        self.0.lock().unwrap().lose_next = true;
    }
    pub fn slow_spawn(&self) {
        self.0.lock().unwrap().slow_spawn = true;
    }
    pub fn unreadable(&self) {
        self.0.lock().unwrap().unreadable = true;
    }
    pub fn listed(&self) -> usize {
        self.0.lock().unwrap().listed
    }
    pub fn unreachable(&self, why: &str) {
        self.0.lock().unwrap().unreachable = Some(why.into());
    }
    pub fn lines(&self) -> Vec<String> {
        self.0.lock().unwrap().lines.clone()
    }
    pub fn specs(&self) -> Vec<String> {
        self.lines().into_iter().filter(|l| l.starts_with("{\"v\":1")).collect()
    }
    pub fn killed(&self, id: &str) -> bool {
        self.0.lock().unwrap().killed.iter().any(|k| k == id)
    }

    pub async fn line_containing(&self, part: &str) {
        for _ in 0..500 {
            if self.lines().iter().any(|l| l.contains(part)) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("no line with {part}: {:?}", self.lines());
    }

    pub async fn spec_written(&self) {
        self.line_containing("\"v\":1").await;
        // The follow arms its reconnect right after the write.
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    /// A store left in the broker from before.
    pub fn store(&self, id: &str, events: &[Value], alive: bool) {
        let store = events.iter().map(|e| format!("{e}\n")).collect::<String>().into_bytes();
        self.0.lock().unwrap().sessions.insert(id.into(), Session { store, alive, exit_code: (!alive).then_some(0), attached: false });
    }

    pub fn feed(&self, id: &str, events: &[Value]) {
        for event in events {
            let bytes = format!("{event}\n").into_bytes();
            let (sink, offset) = {
                let mut t = self.0.lock().unwrap();
                let Some(s) = t.sessions.get_mut(id) else { return };
                let offset = s.store.len() as u64;
                s.store.extend_from_slice(&bytes);
                let attached = s.attached;
                (t.sinks.get(id).filter(|_| attached).cloned(), offset)
            };
            if let Some(sink) = sink {
                sink.on_data(&bytes, offset);
            }
        }
    }

    pub fn exit(&self, id: &str, code: Option<i64>) {
        let (sink, end) = {
            let mut t = self.0.lock().unwrap();
            let Some(s) = t.sessions.get_mut(id) else { return };
            s.alive = false;
            s.exit_code = code;
            let end = s.store.len() as u64;
            (t.sinks.get(id).cloned(), end)
        };
        if let Some(sink) = sink {
            sink.on_exit(code, Some(end));
        }
    }

    pub fn drop_socket(&self) {
        self.0.lock().unwrap().sessions.values_mut().for_each(|s| s.attached = false);
    }

    pub fn reconnect(&self) {
        let hooks = self.0.lock().unwrap().hooks.clone();
        hooks.iter().for_each(|h| h());
    }
}

#[async_trait::async_trait]
impl Broker for MemoryBroker {
    async fn ensure_connected(&self) -> Result<(), String> {
        self.0.lock().unwrap().unreachable.clone().map_or(Ok(()), Err)
    }
    fn register_handlers(&self, id: &str, sink: Arc<dyn BrokerSink>) {
        self.0.lock().unwrap().sinks.insert(id.into(), sink);
    }
    fn unregister(&self, id: &str) {
        self.0.lock().unwrap().sinks.remove(id);
    }
    async fn spawn(&self, id: &str, _request: SpawnRequest) -> Result<Option<u32>, SpawnError> {
        let slow = self.0.lock().unwrap().slow_spawn;
        if slow {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let mut t = self.0.lock().unwrap();
        if let Some(why) = &t.refuse {
            return Err(SpawnError::Refused(why.clone()));
        }
        if t.no_pid {
            return Ok(None);
        }
        t.sessions.insert(id.into(), Session { alive: true, attached: true, ..Session::default() });
        Ok(Some(1))
    }
    fn write(&self, id: &str, line: &str) -> Result<(), String> {
        let answer = {
            let mut t = self.0.lock().unwrap();
            t.lines.push(line.into());
            if std::mem::take(&mut t.lose_next) {
                return Ok(());
            }
            let spec = line.starts_with("{\"v\":1");
            spec.then(|| t.answers.pop_front()).flatten().map(|a| (a, t.exit_after.take()))
        };
        if let Some((events, exit)) = answer {
            self.feed(id, &events);
            if let Some(code) = exit {
                self.exit(id, code);
            }
        }
        Ok(())
    }
    fn kill(&self, id: &str) {
        let mut t = self.0.lock().unwrap();
        t.killed.push(id.into());
        t.sessions.remove(id);
    }
    fn detach(&self, id: &str) {
        if let Some(s) = self.0.lock().unwrap().sessions.get_mut(id) {
            s.attached = false;
        }
    }
    async fn attach_whole(&self, id: &str, offset: u64, _tries: Option<u32>) -> Result<Attached, String> {
        let (sink, bytes, attached) = {
            let mut t = self.0.lock().unwrap();
            let sink = t.sinks.get(id).filter(|_| !t.unreadable).cloned();
            let Some(s) = t.sessions.get_mut(id) else { return Ok(Attached { alive: false, missing: true, exit_code: None, end_offset: 0 }) };
            s.attached = true;
            let bytes = s.store.get(offset as usize..).unwrap_or_default().to_vec();
            (sink, bytes, Attached { alive: s.alive, missing: false, exit_code: s.exit_code, end_offset: s.store.len() as u64 })
        };
        if let Some(sink) = sink.filter(|_| !bytes.is_empty()) {
            sink.on_data(&bytes, offset);
        }
        Ok(attached)
    }
    async fn has_live_session(&self, id: &str) -> Result<bool, String> {
        Ok(self.0.lock().unwrap().sessions.get(id).is_some_and(|s| s.alive))
    }
    async fn list(&self) -> Result<Vec<BrokerSession>, String> {
        let mut t = self.0.lock().unwrap();
        t.listed += 1;
        Ok(t.sessions.iter().map(|(id, s)| BrokerSession { id: id.clone(), alive: s.alive, end_offset: s.store.len() as u64, created_at: None }).collect())
    }
    fn on_reconnect(&self, hook: Box<dyn Fn() + Send + Sync>) -> Box<dyn FnOnce() + Send> {
        self.0.lock().unwrap().hooks.push(Arc::from(hook));
        Box::new(|| {})
    }
}

// ── The server's own functions ─────────────────────────────────────────────

#[derive(Default)]
pub struct Host {
    strays: Mutex<Vec<String>>,
    turn_ends: AtomicUsize,
    /// While set, a chat's checkout is not ready until it is notified.
    pub checkout: Mutex<Option<Arc<tokio::sync::Notify>>>,
}

impl Host {
    pub fn turn_ends(&self) -> usize {
        self.turn_ends.load(Ordering::SeqCst)
    }

    pub fn stray_answers(&self) -> Vec<String> {
        self.strays.lock().unwrap().clone()
    }
}

struct NoSteer;

impl SteerTarget for NoSteer {
    fn forward_to(&self, _: Box<dyn Fn(Value) + Send + Sync>) {}
    fn close(&self, _: bool, _: bool) {}
}

#[async_trait::async_trait]
impl SessionHost for Host {
    fn newest_sonnet(&self) -> String {
        "claude-sonnet-5-5".into()
    }
    fn language_directive(&self) -> String {
        "directive".into()
    }
    fn language_reminder(&self) -> String {
        "reminder".into()
    }
    fn delegation_policy(&self) -> String {
        "policy".into()
    }
    fn delegation_state(&self, _: Option<&Value>) -> Value {
        json!({ "inline": 0, "next": 25 })
    }
    fn resolve_claude_effort(&self, _: Option<&str>) -> Option<String> {
        None
    }
    fn resolve_claude_model(&self) -> Option<String> {
        None
    }
    fn turn_max_tokens(&self) -> u64 {
        64_000
    }
    fn native_model_id(&self, model: &str) -> String {
        model.into()
    }
    fn topic_workspace(&self, _: &str) -> Option<String> {
        None
    }
    fn session_workspace(&self, bound: Option<&str>, _: &str) -> Option<String> {
        bound.map(str::to_owned)
    }
    async fn ensure_isolated_workspace(&self, _: Option<&str>, _: &str) -> Result<(), String> {
        let wait = self.checkout.lock().unwrap().clone();
        if let Some(wait) = wait {
            wait.notified().await;
        }
        Ok(())
    }
    fn host_guards(&self) -> Value {
        json!({})
    }
    fn level_for(&self, _: Option<&str>) -> String {
        "auto-apply".into()
    }
    fn is_global_orchestrator_session(&self, _: &str) -> Result<bool, String> {
        Ok(false)
    }
    fn is_eligible_global_orchestrator_session(&self, _: &str) -> Result<bool, String> {
        Ok(false)
    }
    fn issue_session_token_file(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn agent_turn(&self, _: Option<&str>, _: bool, _: bool, _: bool) -> AgentTurnProfile {
        AgentTurnProfile { compact_at_tokens: None, filter: Arc::new(|_, specs| specs) }
    }
    fn subagent_policy(&self, _: &str) -> Option<SubagentPolicy> {
        None
    }
    fn tool_allowed_by_policy(&self, _: &SubagentPolicy, _: &str) -> bool {
        true
    }
    fn provider_hold(&self) -> Value {
        Value::Null
    }
    fn open_steer_target(&self, _: &str) -> Arc<dyn SteerTarget> {
        Arc::new(NoSteer)
    }
    fn steer_taken(&self, _: &str, _: &Value) {}
    fn steer_left_by_host(&self, _: &str, _: &Value, _: bool) {}
    fn record_turn_usage(&self, _: &str, _: RoundUsage, _: &str) {}
    fn record_turn_end(&self, _: &str, _: Value) {
        self.turn_ends.fetch_add(1, Ordering::SeqCst);
    }
    fn api_call_cost_usd(&self, _: &str, _: RoundUsage) -> Option<f64> {
        Some(1.0)
    }
    fn final_text_of_history(&self, history: Option<&[Value]>) -> Option<String> {
        history?.last()?["content"].as_str().map(str::to_owned)
    }
    fn deliver_stray_answer(&self, _: &str, text: &str, _: Option<i64>) {
        self.strays.lock().unwrap().push(text.into());
    }
    fn dead_store_is_open_rows_turn(&self, _: u64, _: Option<i64>, since: Option<i64>) -> bool {
        since.is_some()
    }
    fn detect_user_input_request(&self, _: &str, _: &Value) -> Option<Value> {
        None
    }
    fn ai_bridge_enabled(&self) -> bool {
        true
    }
    fn quiet_skip(&self, _: &str) -> bool {
        true
    }
    fn claude_subscription(&self) -> Value {
        Value::Null
    }
}

/// Everything else outside the crate, answering nothing.
pub struct Nothing;

impl ProcessTree for Nothing {
    fn kill_tree(&self, pid: u32) {
        if let Some(pid) = i32::try_from(pid).ok().filter(|p| *p > 0) {
            #[cfg(unix)]
            // SAFETY: a plain signal to the group of a child this test started.
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
            #[cfg(not(unix))]
            let _ = pid;
        }
    }
}

impl HostFacts for Nothing {
    fn production_root(&self) -> Option<String> {
        None
    }
    fn worktree_root(&self) -> String {
        String::new()
    }
    fn deletable_folders_setting(&self) -> Option<String> {
        None
    }
    fn app_data_dir(&self) -> String {
        String::new()
    }
}

impl ProtectedRoots for Nothing {
    fn is_protected_root(&self, _: &str, _: &str, _: &str) -> bool {
        false
    }
}

impl ClaudeModels for Nothing {
    fn parse(&self, _: &str) -> Option<(String, u32)> {
        None
    }
    fn newest_tested(&self, _: &str) -> Option<String> {
        Some("claude-sonnet-5-5".into())
    }
}
impl ProviderMemo for Nothing {
    fn provider_hold(&self, _: i64) -> Option<ProviderHold> {
        None
    }
    fn set_provider_hold(&self, _: i64, _: &str, _: &str, _: i64) {}
    fn clear_provider_hold(&self) {}
    fn plan_usage_observed_at(&self) -> Option<i64> {
        None
    }
    fn record_plan_usage(&self, _: Value, _: i64) {}
    fn last_api_answer_ms(&self) -> i64 {
        0
    }
    fn lift_api_down_hold(&self, _: i64) {}
}
impl ServerAddress for Nothing {
    fn base_url(&self) -> String {
        "http://127.0.0.1:1".into()
    }
    fn topics_home(&self) -> String {
        "/nowhere".into()
    }
}
#[async_trait::async_trait]
impl TopicsHandlers for Nothing {
    fn tools_for_profile(&self, _: Option<&str>, _: Option<&str>) -> Vec<ToolSpec> {
        Vec::new()
    }
    fn tool_names(&self) -> Vec<String> {
        Vec::new()
    }
    fn is_allowed_for_profile(&self, _: Option<&str>, _: &str) -> bool {
        false
    }
    async fn call(&self, _: &str, _: TopicsArgs, _: &Map<String, Value>) -> Result<String, String> {
        Err("not wired".into())
    }
}
#[async_trait::async_trait]
impl HeavySlots for Nothing {
    async fn acquire(&self, _: &str, _: Option<AbortSignal>) -> Option<Box<dyn HeavyLease>> {
        None
    }
}
impl CommandRegistry for Nothing {
    fn register(&self, _: NativeCommand) -> Box<dyn FnOnce() + Send> {
        Box::new(|| {})
    }
}
impl EngineHost for Nothing {
    fn thinking_config(&self, _: &str, _: Option<&str>) -> ThinkingConfig {
        ThinkingConfig::default()
    }
    fn model_max_output_tokens(&self, _: &str) -> u64 {
        64_000
    }
    fn apply_prompt_cache(&self, _: &mut Value, _: bool) {}
    fn context_window_for(&self, _: &str) -> Option<u64> {
        None
    }
    fn image_size(&self, _: &[u8]) -> Option<(u64, u64)> {
        None
    }
    fn redact_secrets(&self, text: &str) -> String {
        text.into()
    }
    fn redact_deep(&self, value: Value) -> Value {
        value
    }
    fn tool_call_result_text(&self, _: &Value) -> Option<String> {
        None
    }
    fn is_credit_exhausted(&self, _: u16, _: &str) -> bool {
        false
    }
    fn detect_user_input_request(&self, _: &str, _: &Value) -> Option<Value> {
        None
    }
    fn extract_partial_tool_args(&self, _: &str, _: &str) -> Option<serde_json::Map<String, Value>> {
        None
    }
    fn provider_held(&self) -> bool {
        false
    }
    fn lift_api_down_hold(&self) {}
}
impl ImageNotes for Nothing {
    fn image_size(&self, _: &[u8]) -> Option<(u64, u64)> {
        None
    }
    fn image_caption_path(&self, _: &str) -> Option<String> {
        None
    }
}
#[async_trait::async_trait]
impl Fleet for Nothing {
    async fn ensure(&self) {}
    fn tool_specs(&self) -> Vec<ToolSpec> {
        Vec::new()
    }
    fn status(&self) -> Value {
        json!({})
    }
    fn close(&self) {}
}

// ── The world ──────────────────────────────────────────────────────────────

pub struct World {
    pub broker: Arc<MemoryBroker>,
    pub host: Arc<Host>,
    pub detached: Detached,
    home: PathBuf,
    env: BTreeMap<String, String>,
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

impl World {
    pub fn new() -> Self {
        let home = scratch("home");
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::write(
            home.join(".claude/.credentials.json"),
            json!({ "claudeAiOauth": { "accessToken": "fake", "refreshToken": "r", "expiresAt": 4_102_444_800_000u64 } }).to_string(),
        )
        .unwrap();
        let env: BTreeMap<String, String> = [
            ("HOME".to_string(), home.to_string_lossy().into_owned()),
            // Any file that exists: the broker is in memory.
            ("TOPICS_TURN_HOST_BIN".to_string(), std::env::current_exe().unwrap().to_string_lossy().into_owned()),
        ]
        .into();
        let broker = Arc::new(MemoryBroker::default());
        let host = Arc::new(Host::default());
        let turn_host = Arc::new(TurnHost::new(Lookup::here(home.clone())));
        let read = env.clone();
        let detached = Detached::new(broker.clone(), turn_host, host.clone(), Arc::new(Nothing), Arc::new(Nothing), Arc::new(move || read.clone()));
        Self { broker, host, detached, home, env }
    }

    pub fn access(&self, api: Option<String>) -> Arc<Access> {
        let (env, home) = (self.env.clone(), self.home.to_string_lossy().into_owned());
        let lookup = move |name: &str| match name {
            "HOME" => Some(home.clone()),
            "TOPICS_CREDENTIALS_KEYCHAIN" => Some("0".into()),
            "ANTHROPIC_BASE_URL" => api.clone(),
            other => env.get(other).cloned(),
        };
        let ports = AccessPorts {
            files: Arc::new(access_fakes::Files),
            security: Arc::new(access_fakes::Security(None)),
            holds: Arc::new(access_fakes::Holds::default()),
            models: Arc::new(Nothing),
        };
        Arc::new(Access::new(Env::new(lookup, false), ports))
    }

    fn tool_ports(&self) -> ToolPorts {
        let none = Arc::new(Nothing);
        ToolPorts { topics: none.clone(), heavy: none.clone(), commands: none.clone(), memo: none.clone(), server: none.clone(), processes: none }
    }

    fn guard_ports(&self) -> GuardPorts {
        let none = Arc::new(Nothing);
        GuardPorts { facts: none.clone(), protected: none, live: None }
    }

    pub fn provider(&self) -> NativeProvider {
        self.build(KeepAlive::default(), None)
    }

    /// A provider that finds these rows when it rebuilds a conversation.
    pub fn provider_over(&self, rows: Vec<Value>) -> NativeProvider {
        self.build(KeepAlive::default(), Some(Arc::new(Rows(rows, Arc::default()))))
    }

    /// The same, and how many times they were read.
    pub fn provider_counting_reads(&self, rows: Vec<Value>) -> (NativeProvider, Arc<AtomicUsize>) {
        let reads = Arc::new(AtomicUsize::new(0));
        (self.build(KeepAlive::default(), Some(Arc::new(Rows(rows, reads.clone())))), reads)
    }

    pub fn provider_with_keep_alive(&self, every_ms: i64, for_ms: i64) -> NativeProvider {
        self.build(KeepAlive { every_ms, for_ms, cache_lifetime_ms: 3_600_000 }, None)
    }

    fn build(&self, keep_alive: KeepAlive, threads: Option<Arc<dyn ThreadStore>>) -> NativeProvider {
        let none = Arc::new(Nothing);
        let deps = ProviderDeps {
            host: self.host.clone(),
            engine_host: none.clone(),
            threads,
            images: none.clone(),
            access: self.access(None),
            fleet: none,
            tools: tool_deps(self.tool_ports(), self.guard_ports(), self.detached.clone()),
            detached: self.detached.clone(),
            db: topics_server_core::Db::new(None, Vec::new()),
            keep_alive,
        };
        NativeProvider::new(ProviderConfig::default(), deps)
    }
}

pub async fn run_wired_turn(w: &World, api: &FakeApi, workspace: &Path, handler: Arc<Heard>) -> Vec<AgentMessage> {
    let wiring = Wiring { access: w.access(Some(api.url.clone())), fleet: None, tools: tool_deps(w.tool_ports(), w.guard_ports(), w.detached.clone()), guards: w.guard_ports() };
    let engine = Engine { host: Arc::new(Nothing), deps: Arc::new(wiring), client: reqwest::Client::new() };
    let mut history = vec![AgentMessage { role: ChatRole::User, content: Content::Text("read it".into()) }];
    let mut options = AgentTurnOptions { model: "claude-sonnet-5-5".into(), ..AgentTurnOptions::default() };
    options.tool_context.workspace = workspace.to_string_lossy().into_owned();
    run_agent_turn(&engine, options, &mut history, &mut Calibration::default(), None, handler).await.unwrap();
    history
}

// ── The model ──────────────────────────────────────────────────────────────

pub struct FakeApi {
    pub url: String,
    bodies: Arc<Mutex<Vec<String>>>,
}

fn sse(events: &[Value]) -> String {
    events.iter().map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap())).collect()
}

fn round(block: Value, delta: Value, stop: &str) -> String {
    sse(&[
        json!({ "type": "message_start", "message": { "usage": { "input_tokens": 1 } } }),
        json!({ "type": "content_block_start", "index": 0, "content_block": block }),
        json!({ "type": "content_block_delta", "index": 0, "delta": delta }),
        json!({ "type": "content_block_stop", "index": 0 }),
        json!({ "type": "message_delta", "delta": { "stop_reason": stop }, "usage": { "output_tokens": 1 } }),
        json!({ "type": "message_stop" }),
    ])
}

pub fn sse_tool(name: &str, input: &str) -> String {
    round(json!({ "type": "tool_use", "id": "tu_1", "name": name, "input": {} }), json!({ "type": "input_json_delta", "partial_json": input }), "tool_use")
}

pub fn sse_text(text: &str) -> String {
    round(json!({ "type": "text", "text": "" }), json!({ "type": "text_delta", "text": text }), "end_turn")
}

impl FakeApi {
    pub fn bodies(&self) -> Vec<String> {
        self.bodies.lock().unwrap().clone()
    }

    pub async fn start(answers: Vec<String>) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let bodies: Arc<Mutex<Vec<String>>> = Arc::default();
        let seen = bodies.clone();
        let mut answers: VecDeque<String> = answers.into();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let n = socket.read(&mut chunk).await.unwrap_or(0);
                    request.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&request).into_owned();
                    let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
                    let length = head
                        .lines()
                        .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok()))
                        .unwrap_or(0);
                    if body.len() >= length || n == 0 {
                        seen.lock().unwrap().push(body.to_string());
                        break;
                    }
                }
                let answer = answers.pop_front().unwrap_or_default();
                let reply = format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}", answer.len());
                let _ = socket.write_all(reply.as_bytes()).await;
            }
        });
        Self { url, bodies }
    }
}

/// The engine as `run_wired_turn` wires it, for a test that builds the history itself.
pub fn wired_engine(w: &World, api: &FakeApi) -> Engine {
    let wiring = Wiring { access: w.access(Some(api.url.clone())), fleet: None, tools: tool_deps(w.tool_ports(), w.guard_ports(), w.detached.clone()), guards: w.guard_ports() };
    Engine { host: Arc::new(Nothing), deps: Arc::new(wiring), client: reqwest::Client::new() }
}

/// A stored thread held in memory.
struct Rows(Vec<Value>, Arc<AtomicUsize>);

impl ThreadStore for Rows {
    fn load_active_thread(&self, _session_key: &str) -> Result<Vec<Value>, String> {
        self.1.fetch_add(1, Ordering::SeqCst);
        Ok(self.0.clone())
    }
}
