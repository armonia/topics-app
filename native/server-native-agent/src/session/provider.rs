//! `provider.ts`: Topics talking to the model with nothing in between. A session
//! is an array of messages kept in memory, and each turn runs in the turn host.
//! The history is kept as JSON: the next turn must send it with the key order it
//! came in, or the prompt cache is written again.
//!
//! The server's own in-process loop (`TOPICS_NATIVE_DETACHED=0`) is not here:
//! only the TypeScript test suite can ask for it.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError, Weak};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use tokio::sync::{mpsc, oneshot, watch};
use topics_server_core::{js, Db};

use super::detached::{cause_text, detached_turn_end, Detached, DetachedTurnResult, ReattachOutcome, RunOptions, TurnError};
use super::journal::{truthy, OnUsage};
use super::spec::{ChatProcesses, Policy, ServerRef, TurnSpec};
use crate::access::usage_window::parse_iso;
use crate::access::Access;
use crate::api::{AbortSignal, AgentMessage, Content, StopCause, StreamHandler, ToolSpec};
use crate::engine::compaction::{compact, CompactOptions};
use crate::engine::deps::ImageNotes;
use crate::engine::history_rehydrate::{rehydrate_history, REHYDRATE_WINDOW_TOKENS};
use crate::engine::limited_history::fit_limited_history;
use crate::engine::repair::orphan_tool_use_ids;
use crate::engine::text::string_of;
use crate::engine::wire;
use crate::mcp::McpFleet;
use crate::ports::{EngineHost, SessionHost, SteerTarget, ThreadStore};
use crate::tools::deps::{self, HostedTurnResult, RoundUsage, TurnRunner};
use crate::tools::hosted::{ping_from_host, run_hosted_completion, CompletionAsk, HostedError, PingRequest};
use crate::tools::topics::{topics_tool_names, topics_tool_specs, TopicsToolContext};
use crate::tools::{coding_tools, workspace_free_tools, ToolDeps};

/// How long a session may sit idle before it leaves memory: as long as the API
/// cache lives, or the rebuilt history would write the whole prefix again.
fn session_ttl_ms(configured: Option<&String>) -> i64 {
    let minutes = configured.and_then(|v| v.trim().parse::<f64>().ok()).filter(|n| *n != 0.0 && !n.is_nan()).unwrap_or(60.0);
    (minutes.max(1.0) * 60_000.0) as i64
}
const SESSION_SWEEP: Duration = Duration::from_secs(60);

/// The keep-alive's clock.
#[derive(Debug, Clone, Copy)]
pub struct KeepAlive {
    pub every_ms: i64,
    /// An idle session is held warm for this long only.
    pub for_ms: i64,
    /// The prompt cache's life, from the start of the request that last touched it.
    pub cache_lifetime_ms: i64,
}

impl Default for KeepAlive {
    fn default() -> Self {
        Self { every_ms: 240_000, for_ms: 15 * 60_000, cache_lifetime_ms: 3_600_000 }
    }
}

const NO_WORKSPACE_NOTE: &str = "Questa conversazione non ha un progetto collegato, quindi non hai strumenti per leggere o modificare file. Puoi comunque leggere una pagina web e tenere la lista di cose da fare. Per il resto rispondi a voce; se serve lavorare su un progetto, di' all'utente di collegarne uno alla conversazione."; // allow-italian: text the model reads

const WORKING_RULES: &str = "How to work with files and commands:\n\
- Look at what a command will delete or overwrite before running it. A program that opens a file can rewrite it, even to only read it: when you could not recreate the file, inspect its bytes or work on a copy first.\n\
- When a result can be checked by running something, check it before you state it, installing what is missing if the machine allows it.\n\
- Report outcomes as they are: a failed step or a skipped check is said, with its output.";

pub struct SystemPromptArgs<'a> {
    pub base: Option<&'a str>,
    /// The chat has a project: no note about missing tools.
    pub workspace: bool,
    /// The coordinator: project-less by design, the note would lie.
    pub global_orchestrator: bool,
    pub language: &'a str,
    /// The delegation policy, when the chat can open sub-agents.
    pub delegation: Option<&'a str>,
}

/// `nativeSystemPrompt`. The language lives here: the route passes no system
/// prompt, and the inline directive is lost on a rebuilt history.
pub fn native_system_prompt(args: &SystemPromptArgs<'_>) -> String {
    let project = args.workspace && !args.global_orchestrator;
    let note = (!args.workspace && !args.global_orchestrator).then_some(NO_WORKSPACE_NOTE);
    let parts = [args.base, note, project.then_some(WORKING_RULES), args.delegation.filter(|_| project), Some(args.language)];
    parts.into_iter().flatten().filter(|p| !p.is_empty()).collect::<Vec<_>>().join("\n\n")
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CompactNow {
    Compacted { before: u64, after: u64 },
    Busy,
    Nothing { before: u64 },
}

impl CompactNow {
    /// The `CompactNowResult` of the TypeScript.
    pub fn to_value(self) -> Value {
        match self {
            CompactNow::Compacted { before, after } => json!({ "compacted": true, "before": before, "after": after }),
            CompactNow::Busy => json!({ "compacted": false, "reason": "busy" }),
            CompactNow::Nothing { before } => json!({ "compacted": false, "before": before, "reason": "nothing" }),
        }
    }
}

fn parsed(message: &Value) -> AgentMessage {
    serde_json::from_value(message.clone()).unwrap_or_else(|_| AgentMessage {
        role: if message["role"] == "assistant" { crate::api::ChatRole::Assistant } else { crate::api::ChatRole::User },
        content: Content::Text(string_of(message.get("content"))),
    })
}

/// `new` with the keys in the order `like` has them.
fn in_order_of(new: Value, like: &Value) -> Value {
    match (new, like) {
        (Value::Object(mut new), Value::Object(like)) => {
            let mut out = Map::new();
            for (key, old) in like {
                if let Some(value) = new.shift_remove(key) {
                    out.insert(key.clone(), in_order_of(value, old));
                }
            }
            out.extend(new);
            Value::Object(out)
        }
        (Value::Array(new), Value::Array(like)) => {
            Value::Array(new.into_iter().enumerate().map(|(i, v)| match like.get(i) { Some(old) => in_order_of(v, old), None => v }).collect())
        }
        (new, _) => new,
    }
}

/// `compactSessionNow`: the compaction a turn does near the ceiling, asked for
/// now. Refused while a turn runs: it would mix two versions of one conversation.
/// On an empty history the TypeScript throws (its tail clipping adds an
/// `undefined` message); `Err` is that message.
pub fn compact_session_now(history: &mut Vec<Value>, chars_per_token: Option<f64>, busy: bool, notes: &dyn ImageNotes) -> Result<CompactNow, String> {
    if busy {
        return Ok(CompactNow::Busy);
    }
    if history.is_empty() {
        return Err("undefined is not an object (evaluating 'm.content')".into());
    }
    let messages: Vec<AgentMessage> = history.iter().map(parsed).collect();
    let done = compact(&messages, CompactOptions { chars_per_token, ..CompactOptions::default() }, notes);
    if done.after >= done.before {
        return Ok(CompactNow::Nothing { before: done.before });
    }
    // Only the oldest turns are cut, so the tails line up.
    let offset = history.len().saturating_sub(done.messages.len());
    let next: Vec<Value> = done
        .messages
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let old = history.get(if i == 0 { 0 } else { i + offset });
            match old {
                Some(old) if messages.get(if i == 0 { 0 } else { i + offset }) == Some(m) => old.clone(),
                Some(old) => in_order_of(wire::message(m), old),
                None => wire::message(m),
            }
        })
        .collect();
    *history = next;
    Ok(CompactNow::Compacted { before: done.before, after: done.after })
}

/// `pruneDanglingToolUses`, on the JSON.
fn prune_dangling_tool_uses(history: &mut Vec<Value>) {
    let messages: Vec<AgentMessage> = history.iter().map(parsed).collect();
    let orphans: HashSet<String> = orphan_tool_use_ids(&messages).into_iter().collect();
    if orphans.is_empty() {
        return;
    }
    history.retain_mut(|m| {
        if m["role"] != "assistant" {
            return true;
        }
        let Some(blocks) = m.get_mut("content").and_then(Value::as_array_mut) else { return true };
        let before = blocks.len();
        blocks.retain(|b| !(b["type"] == "tool_use" && b["id"].as_str().is_some_and(|id| orphans.contains(id))));
        blocks.len() == before || !blocks.is_empty()
    });
}

fn text_block(text: &str) -> Value {
    json!({ "type": "text", "text": text })
}

/// The new message joins an unanswered `user` at the tail, keeping the roles
/// alternating; a skill's context goes in a block of its own before it.
pub fn append_user_message(history: &mut Vec<Value>, message: &str, slash_context: Option<&str>) {
    let slash = slash_context.filter(|c| !c.is_empty());
    let mut blocks: Vec<Value> = slash.into_iter().map(text_block).collect();
    blocks.push(text_block(message));
    if let Some(content) = history.last_mut().filter(|m| m["role"] == "user").and_then(|m| m.get_mut("content")) {
        match content {
            Value::String(first) => {
                *content = match slash {
                    None => format!("{first}\n\n{message}").into(),
                    Some(_) => std::iter::once(text_block(first)).chain(blocks).collect::<Vec<_>>().into(),
                };
                return;
            }
            Value::Array(existing) => {
                existing.extend(blocks);
                return;
            }
            _ => {}
        }
    }
    let content = if slash.is_some() { Value::Array(blocks) } else { message.into() };
    history.push(json!({ "role": "user", "content": content }));
}

/// `endHistory`: an `end` without a history must not erase the session's.
fn end_history(end: &Value) -> Option<Vec<Value>> {
    end["history"].as_array().cloned()
}

/// Whether a ping can follow: the last message is an answer ending with text.
fn ends_with_answer(history: &[Value]) -> bool {
    let Some(last) = history.last().filter(|m| m["role"] == "assistant") else { return false };
    match &last["content"] {
        Value::String(s) => !s.is_empty(),
        Value::Array(blocks) => blocks.last().is_some_and(|b| b["type"] == "text"),
        _ => false,
    }
}

/// `sessionIsEvictable`.
pub fn session_is_evictable(running: bool, last_used_at: i64, now: i64, ttl_ms: i64) -> bool {
    !running && now - last_used_at > ttl_ms
}

/// The MCP fleet, as the provider reads it.
#[async_trait]
pub trait Fleet: Send + Sync {
    async fn ensure(&self);
    fn tool_specs(&self) -> Vec<ToolSpec>;
    fn status(&self) -> Value;
    fn close(&self);
}

#[async_trait]
impl Fleet for McpFleet {
    async fn ensure(&self) {
        McpFleet::ensure(self).await;
    }
    fn tool_specs(&self) -> Vec<ToolSpec> {
        McpFleet::tool_specs(self)
    }
    fn status(&self) -> Value {
        McpFleet::status(self)
    }
    fn close(&self) {
        McpFleet::close(self);
    }
}

#[async_trait]
impl<F: Fleet + ?Sized> Fleet for &'static F {
    async fn ensure(&self) {
        (**self).ensure().await;
    }
    fn tool_specs(&self) -> Vec<ToolSpec> {
        (**self).tool_specs()
    }
    fn status(&self) -> Value {
        (**self).status()
    }
    fn close(&self) {
        (**self).close();
    }
}

#[derive(Debug, Clone, Default)]
pub struct ProviderConfig {
    /// The root of a session with no project of its own.
    pub default_workspace: Option<String>,
    pub model: Option<String>,
}

pub struct ProviderDeps {
    pub host: Arc<dyn SessionHost>,
    pub engine_host: Arc<dyn EngineHost>,
    pub threads: Option<Arc<dyn ThreadStore>>,
    pub images: Arc<dyn ImageNotes>,
    pub access: Arc<Access>,
    pub fleet: Arc<dyn Fleet>,
    /// What the tools reach outside; `turns` is replaced by `detached`.
    pub tools: ToolDeps,
    pub detached: Detached,
    /// Read only: `topics` and `messages`.
    pub db: Db,
    pub keep_alive: KeepAlive,
}

/// The options of `sendChat`.
#[derive(Debug, Clone, Default)]
pub struct SendOptions {
    pub model: Option<String>,
    /// The caller's history, `{ role, content }` each: it wins over memory.
    pub history: Vec<Value>,
    pub system_prompt: Option<String>,
    /// How many of the thread's last user rows the message is made of.
    pub message_rows: usize,
    pub slash_context: Option<String>,
    pub stable_context: Option<String>,
    pub turn_id: Option<String>,
    pub continuation: bool,
}

/// The options of `complete`.
#[derive(Debug, Clone, Default)]
pub struct CompleteOptions {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub purpose: Option<String>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone)]
struct Running {
    signal: AbortSignal,
    id: u64,
    done: watch::Receiver<bool>,
}

struct Session {
    history: Vec<Value>,
    /// `None`: the topic has no project, so no file tools.
    workspace: Option<String>,
    running: Option<Running>,
    detached: bool,
    model: Option<String>,
    stable_context: Option<String>,
    last_used_at: i64,
    /// `{ charsPerToken, calibrated }`, as the host writes it.
    calibration: Value,
    delegation: Option<Value>,
    /// Dropped to end the keep-alive's wait.
    keep_alive: Option<oneshot::Sender<()>>,
    /// Which keep-alive chain is the live one.
    keep_alive_chain: u64,
    turns: u64,
}

impl Session {
    fn end_keep_alive(&mut self) {
        self.keep_alive = None;
        self.keep_alive_chain += 1;
    }

    fn chars_per_token(&self) -> Option<f64> {
        self.calibration["charsPerToken"].as_f64()
    }
}

type Shared = Arc<Mutex<Session>>;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// How many times each session was built in this process. Never pruned:
/// forgetting a key would hand the next rebuild an epoch already seen.
static CONTEXT_EPOCHS: LazyLock<Mutex<HashMap<String, u64>>> = LazyLock::new(Mutex::default);

#[derive(Default)]
struct State {
    sessions: HashMap<String, Shared>,
    stopped: bool,
    /// Sessions whose turn runs detached and that this server is following.
    detached_live: HashSet<String>,
    /// Sessions waiting for a turn nobody followed, with the Stop pressed meanwhile.
    stray_waits: HashMap<String, Option<StopCause>>,
    /// Sessions whose turn is being prepared: its checkout is made, its history is read.
    preparing: HashMap<String, Preparing>,
    sweeper: Option<oneshot::Sender<()>>,
}

/// How long a turn that prepares counts as alive: on a loaded Mac a checkout took minutes,
/// and the chat read «timed out» for a turn that then ran to its end.
const PREPARING_MAX_MS: i64 = 15 * 60_000;

/// The Stop pressed while a send prepares: there is no turn to tell yet.
type EarlyStop = Arc<Mutex<Option<StopCause>>>;

#[derive(Default)]
struct Preparing {
    since: i64,
    /// One each: a Stop frees the chat at once, and the message written after it is not stopped with it.
    sends: Vec<EarlyStop>,
}

/// One send that prepares, until it has claimed its session or given up.
struct Prepares<'a> {
    provider: &'a NativeProvider,
    session_key: &'a str,
    stop: EarlyStop,
}

impl Prepares<'_> {
    fn stopped(&self) -> Option<StopCause> {
        *lock(&self.stop)
    }
}

impl Drop for Prepares<'_> {
    fn drop(&mut self) {
        let mut state = self.provider.state();
        if let Some(preparing) = state.preparing.get_mut(self.session_key) {
            preparing.sends.retain(|stop| !Arc::ptr_eq(stop, &self.stop));
            if preparing.sends.is_empty() {
                state.preparing.remove(self.session_key);
            }
        }
    }
}

struct Inner {
    config: ProviderConfig,
    deps: ProviderDeps,
    state: Mutex<State>,
}

#[derive(Clone)]
pub struct NativeProvider {
    inner: Arc<Inner>,
}

enum Adopted {
    None,
    Followed,
    Stopped(StopCause),
}

/// The request a keep-alive renews, apart from the history.
struct Warm {
    model: String,
    effort: Option<String>,
    system: Option<String>,
    tools: Arc<dyn Fn() -> Vec<ToolSpec> + Send + Sync>,
}

/// The hosted ping with the session's history as it is: its key order is part
/// of the cached prefix.
struct RawHistory {
    turns: Detached,
    history: Vec<Value>,
}

#[async_trait]
impl TurnRunner for RawHistory {
    async fn run_detached_turn(
        &self,
        mut spec: Value,
        handler: Arc<dyn StreamHandler>,
        signal: Option<AbortSignal>,
        on_usage: deps::OnUsage,
    ) -> Result<HostedTurnResult, String> {
        if let Some(history) = spec.get_mut("history") {
            *history = Value::Array(self.history.clone());
        }
        self.turns.run_detached_turn(spec, handler, signal, on_usage).await
    }
}

fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        Value::from(n as i64)
    } else {
        Value::from(n)
    }
}

fn cancelled(cause: StopCause) -> Value {
    json!({ "end": "cancelled", "cause": cause })
}

fn with_turn_id(mut info: Value, turn_id: Option<&str>) -> Value {
    if let (Some(map), Some(id)) = (info.as_object_mut(), turn_id) {
        map.insert("turnId".into(), id.into());
    }
    info
}

/// Releases the turn's claim on its session, however the turn's future ends.
struct Claim {
    session: Shared,
    id: u64,
    done: watch::Sender<bool>,
}

impl Drop for Claim {
    fn drop(&mut self) {
        let mut session = lock(&self.session);
        // Only its own handle: a newer claimant's stays where it is.
        if session.running.as_ref().is_some_and(|r| r.id == self.id) {
            session.running = None;
            // Idle counts from the end of the turn.
            session.last_used_at = js::now_ms();
        }
        drop(session);
        let _ = self.done.send(true);
    }
}

impl NativeProvider {
    pub const NAME: &'static str = "topics";
    pub const CAPABILITIES: [&'static str; 8] = ["streaming", "coding-tasks", "tools", "thinking", "sessions", "abort", "tool-phases", "history"];
    pub const CONTEXT_STRATEGY: &'static str = "inline-system";

    pub fn new(config: ProviderConfig, mut deps: ProviderDeps) -> Self {
        deps.tools.turns = Arc::new(deps.detached.clone());
        Self { inner: Arc::new(Inner { config, deps, state: Mutex::default() }) }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        lock(&self.inner.state)
    }

    fn deps(&self) -> &ProviderDeps {
        &self.inner.deps
    }

    fn env(&self, name: &str) -> Option<String> {
        self.deps().detached.env().remove(name)
    }

    fn session(&self, session_key: &str) -> Option<Shared> {
        self.state().sessions.get(session_key).cloned()
    }

    /// `connected`: there is a credential on this machine.
    pub fn connected(&self) -> bool {
        !self.state().stopped && self.deps().access.auth.has_credentials()
    }

    pub fn start(&self) {
        let (cancel, mut cancelled) = oneshot::channel::<()>();
        {
            let mut state = self.state();
            state.stopped = false;
            if !self.deps().host.quiet_skip("MCP fleet warm-up") {
                let fleet = self.deps().fleet.clone();
                tokio::spawn(async move { fleet.ensure().await });
            }
            if state.sweeper.is_some() {
                return;
            }
            state.sweeper = Some(cancel);
        }
        let provider: Weak<Inner> = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut cancelled => return,
                    () = tokio::time::sleep(SESSION_SWEEP) => {}
                }
                let Some(inner) = provider.upgrade() else { return };
                NativeProvider { inner }.sweep_idle_sessions(js::now_ms());
            }
        });
    }

    pub fn stop(&self) {
        let mut state = self.state();
        state.stopped = true;
        state.sweeper = None;
        // A detached turn is not ours to end: the next server finds it again.
        self.deps().detached.detach_all(&state.detached_live);
        state.detached_live.clear();
        for session in state.sessions.values() {
            let session = lock(session);
            if let Some(running) = session.running.as_ref().filter(|_| !session.detached) {
                running.signal.abort(Some(StopCause::ServerShutdown));
            }
        }
        state.sessions.clear();
        drop(state);
        self.deps().fleet.close();
    }

    /// Removes the sessions idle past the TTL, never one with a turn running.
    pub fn sweep_idle_sessions(&self, now: i64) -> usize {
        let ttl = session_ttl_ms(self.env("TOPICS_NATIVE_SESSION_TTL_MIN").as_ref());
        let mut state = self.state();
        let before = state.sessions.len();
        state.sessions.retain(|_, s| {
            let s = lock(s);
            !session_is_evictable(s.running.is_some(), s.last_used_at, now, ttl)
        });
        before - state.sessions.len()
    }

    async fn topic_column(&self, sql: &'static str, session_key: &str) -> Option<Option<String>> {
        let key = session_key.to_string();
        let row = self.deps().db.read(move |db| {
            let mut statement = db.prepare(sql)?;
            let mut rows = statement.query([key])?;
            match rows.next()? {
                Some(row) => Ok(Some(row.get::<_, Option<String>>(0)?)),
                None => Ok(None),
            }
        });
        row.await.ok().flatten()
    }

    /// The context of the Topics tools, or `None` when this session has none.
    async fn topics_context(&self, session_key: &str) -> Option<TopicsToolContext> {
        // No row = no topic: the Topics tools have nothing to do with it.
        let mcp_policy = self.topic_column("SELECT mcp_policy FROM topics WHERE session_key = ? LIMIT 1", session_key).await?;
        let host = &self.deps().host;
        let raw = host.is_global_orchestrator_session(session_key).ok()?;
        let eligible = raw && host.is_eligible_global_orchestrator_session(session_key).ok()?;
        // A mapped-but-corrupt coordinator is never an ordinary dispatch chat.
        if raw && !eligible {
            return None;
        }
        let server = &self.deps().tools.server;
        let topics_home = server.topics_home();
        // The in-process tools sign the session routes with this session's token.
        host.issue_session_token_file(&topics_home, session_key).ok()?;
        let profile = if eligible {
            Some("global-orchestrator".to_string())
        } else {
            (mcp_policy.as_deref() == Some("bridge-only")).then(|| "dispatch".to_string())
        };
        Some(TopicsToolContext { base_url: server.base_url(), session_key: session_key.into(), topics_home: Some(topics_home), profile, call_id: None })
    }

    pub fn owns_session(&self, session_key: &str) -> bool {
        let state = self.state();
        state.sessions.contains_key(session_key) || state.detached_live.contains(session_key)
    }

    pub fn is_turn_process_alive(&self, session_key: &str) -> bool {
        if self.session(session_key).is_some_and(|s| lock(&s).running.is_some()) {
            return true;
        }
        let state = self.state();
        state.detached_live.contains(session_key) || state.preparing.get(session_key).is_some_and(|p| js::now_ms() - p.since < PREPARING_MAX_MS)
    }

    fn prepares<'a>(&'a self, session_key: &'a str) -> Prepares<'a> {
        let mut state = self.state();
        let preparing = state.preparing.entry(session_key.into()).or_default();
        preparing.since = js::now_ms();
        let stop = EarlyStop::default();
        preparing.sends.push(stop.clone());
        drop(state);
        Prepares { provider: self, session_key, stop }
    }

    /// The turn hosts of this provider's chats (`Detached::host_pids`).
    pub fn turn_host_pids(&self) -> Vec<u32> {
        self.deps().detached.host_pids()
    }

    /// What the watchdogs ask before they extend a silent turn (`Detached::resync`).
    pub async fn resync_stream(&self, session_key: &str) -> bool {
        self.deps().detached.resync(session_key, js::now_ms()).await
    }

    /// Touching the session closes the gap in which a sweep could evict it after the route composed the turn.
    pub fn context_epoch(&self, session_key: &str) -> u64 {
        let built = lock(&CONTEXT_EPOCHS).get(session_key).copied().unwrap_or(0);
        let Some(live) = self.session(session_key) else { return built + 1 };
        lock(&live).last_used_at = js::now_ms();
        built
    }

    fn bound_workspace(&self, session_key: &str) -> Option<String> {
        self.deps()
            .host
            .topic_workspace(session_key)
            .filter(|w| !w.is_empty())
            .or_else(|| self.inner.config.default_workspace.clone())
            .filter(|w| !w.is_empty())
    }

    /// The folder a session's tools work in, as the topic says now.
    fn resolve_workspace(&self, session_key: &str) -> Option<String> {
        let bound = self.bound_workspace(session_key);
        self.deps().host.session_workspace(bound.as_deref(), session_key)
    }

    /// The model a turn really runs on, from the one asked for.
    fn served_model(&self, asked: Option<String>) -> String {
        let deps = self.deps();
        deps.access.served_model(asked, deps.host.as_ref(), self.inner.config.model.as_deref())
    }

    fn session_for(&self, session_key: &str, message_rows: usize, model: Option<&str>) -> Shared {
        // A fresh session is not a new conversation: after a restart or an
        // eviction the DB is the only place it survived.
        self.session_with(session_key, || {
            let deps = self.deps();
            let limited = deps.host.is_limited_chat(session_key);
            let history = rehydrate_history(
                deps.threads.as_deref(),
                session_key,
                message_rows.max(1),
                (!limited).then_some(REHYDRATE_WINDOW_TOKENS),
                deps.engine_host.as_ref(),
                deps.images.as_ref(),
            );
            // A limited chat was made to read a history whole: its cap is the window of its model (CHAT-FORK-07).
            let history = if limited {
                let model = self.served_model(model.map(str::to_owned).or_else(|| deps.host.topic_model(session_key)));
                fit_limited_history(&history, &model, deps.engine_host.as_ref(), deps.images.as_ref())
            } else {
                history
            };
            history.iter().map(wire::message).collect()
        })
    }

    /// The chat's session, made with `history` when there is none.
    fn session_with(&self, session_key: &str, history: impl FnOnce() -> Vec<Value>) -> Shared {
        // Read at every turn: a worktree can go while the session lives.
        let workspace = self.resolve_workspace(session_key);
        if let Some(existing) = self.session(session_key) {
            let mut session = lock(&existing);
            session.last_used_at = js::now_ms();
            session.workspace = workspace;
            drop(session);
            return existing;
        }
        *lock(&CONTEXT_EPOCHS).entry(session_key.into()).or_default() += 1;
        let fresh = Session {
            history: history(),
            workspace,
            running: None,
            detached: false,
            model: None,
            stable_context: None,
            last_used_at: js::now_ms(),
            calibration: json!({ "charsPerToken": 4, "calibrated": false }),
            delegation: None,
            keep_alive: None,
            keep_alive_chain: 0,
            turns: 0,
        };
        self.state().sessions.entry(session_key.into()).or_insert_with(|| Arc::new(Mutex::new(fresh))).clone()
    }

    /// One turn of a chat, to its end. `false` = the message was not sent: the
    /// turn was stopped before it could start.
    pub async fn send_chat(&self, session_key: &str, message: &str, handler: Arc<dyn StreamHandler>, options: SendOptions) -> bool {
        let deps = self.deps();
        // The provider boundary repeats the fence of the HTTP routes.
        if deps.host.is_global_orchestrator_session(session_key).unwrap_or(false) {
            handler.event("onError", vec!["the global coordinator is Codex-only; reopen it from the Kanban".into()]);
            return true;
        }
        let prepares = self.prepares(session_key);
        // Every turn: a checkout removed while the session lives is made again.
        if let Err(error) = deps.host.ensure_isolated_workspace(self.bound_workspace(session_key).as_deref(), session_key).await {
            handler.event("onError", vec![error.into()]);
            return true;
        }
        // The history of a long chat is read and measured whole.
        let session = topics_server_core::off_the_loop(|| self.session_for(session_key, options.message_rows, options.model.as_deref()));
        let adopted = self.adopt_stray_turn(session_key, &session).await;
        if let Adopted::Stopped(cause) = adopted {
            handler.event("onAborted", vec![json!({ "turnEnd": cancelled(cause) })]);
            return false;
        }
        let (claim, signal) = loop {
            self.supersede_live_turn(session_key, &session, &prepares).await;
            if let Some(cause) = prepares.stopped() {
                handler.event("onAborted", vec![json!({ "turnEnd": cancelled(cause) })]);
                return false;
            }
            // A stopped engine starts no turn. No await from here to the claim.
            if self.state().stopped {
                handler.event("onAborted", vec![json!({ "turnEnd": cancelled(StopCause::ServerShutdown) })]);
                return false;
            }
            let mut s = lock(&session);
            // Another caller claimed between the wait and this lock: supersede it in turn.
            if s.running.is_some() {
                continue;
            }
            // The caller's history wins, except over a turn just adopted: the rows lag behind it.
            if !matches!(adopted, Adopted::Followed) && !options.history.is_empty() {
                s.history = options
                    .history
                    .iter()
                    .map(|m| {
                        let role = if m["role"] == "assistant" { "assistant" } else { "user" };
                        let content = match &m["content"] {
                            Value::Null => String::new(),
                            content => string_of(Some(content)),
                        };
                        json!({ "role": role, "content": content })
                    })
                    .collect();
            }
            append_user_message(&mut s.history, message, options.slash_context.as_deref());
            // Repaired here: both sources of a history pass through.
            prune_dangling_tool_uses(&mut s.history);
            let signal = AbortSignal::default();
            let (done, waiting) = watch::channel(false);
            s.turns += 1;
            let id = s.turns;
            s.running = Some(Running { signal: signal.clone(), id, done: waiting });
            s.end_keep_alive();
            if let Some(model) = options.model.clone().filter(|m| !m.is_empty()) {
                s.model = Some(model);
            }
            if let Some(context) = &options.stable_context {
                s.stable_context = Some(context.clone());
            }
            drop(s);
            break (Claim { session: session.clone(), id, done }, signal);
        };
        // A Stop between the last look and the claim found no turn to tell.
        if let Some(cause) = prepares.stopped() {
            signal.abort(Some(cause));
        }
        drop(prepares);
        self.drive_turn(session_key, &session, handler, &options, &signal).await;
        drop(claim);
        true
    }

    /// A turn left running that nothing re-adopted is followed to its end and
    /// its conversation becomes the session's.
    async fn adopt_stray_turn(&self, session_key: &str, session: &Shared) -> Adopted {
        let detached = self.deps().detached.clone();
        {
            let mut state = self.state();
            if !detached.enabled() || state.detached_live.contains(session_key) || state.stray_waits.contains_key(session_key) {
                return Adopted::None;
            }
            state.stray_waits.insert(session_key.into(), None);
            state.detached_live.insert(session_key.into());
        }
        let on_usage: OnUsage = {
            let (host, key, session) = (self.deps().host.clone(), session_key.to_string(), session.clone());
            Arc::new(move |u: &Value, model: Option<&str>| {
                let usage = serde_json::from_value::<RoundUsage>(u.clone()).unwrap_or_default();
                let model = model.map(str::to_owned).or_else(|| lock(&session).model.clone()).unwrap_or_else(|| host.newest_sonnet());
                host.record_turn_usage(&key, usage, &model);
            })
        };
        let mut started_at = None;
        let end = detached.await_stray(session_key, Some(on_usage), |created| started_at = created).await;
        let adopted = match &end {
            Ok(Some(end)) => {
                let kept = end_history(end);
                if let Some(kept) = &kept {
                    lock(session).history.clone_from(kept);
                }
                // Its answer goes on its own row too, unless a person stopped it.
                let host = &self.deps().host;
                let text = if truthy(&end["stoppedByPerson"]) { None } else { host.final_text_of_history(kept.as_deref()) };
                if let Some(text) = text.filter(|t| !t.is_empty()) {
                    host.deliver_stray_answer(session_key, &text, started_at);
                }
                self.keep_from_end(&mut lock(session), end);
                true
            }
            Ok(None) => false,
            Err(error) => {
                eprintln!("[native] {session_key}: could not follow the turn left running: {error}");
                false
            }
        };
        let mut state = self.state();
        let stopped = state.stray_waits.remove(session_key).flatten();
        if !state.stopped {
            state.detached_live.remove(session_key);
        }
        match stopped {
            Some(cause) => Adopted::Stopped(cause),
            None if adopted => Adopted::Followed,
            None => Adopted::None,
        }
    }

    /// What an `end` carries for the next turns, apart from the history.
    fn keep_from_end(&self, session: &mut Session, end: &Value) {
        if truthy(&end["calibration"]) {
            session.calibration = end["calibration"].clone();
        }
        if truthy(&end["delegation"]) {
            session.delegation = Some(self.deps().host.delegation_state(Some(&end["delegation"])));
        }
    }

    /// One turn per session: whatever still runs here is a zombie, aborted and awaited.
    async fn supersede_live_turn(&self, session_key: &str, session: &Shared, prepares: &Prepares<'_>) {
        loop {
            let live = lock(session).running.clone();
            let Some(mut live) = live else { return };
            // Read after `running`: a message already stopped must not end the one written after it.
            if prepares.stopped().is_some() {
                return;
            }
            eprintln!("[native] {session_key}: a turn is still in flight, superseding it before starting the next one");
            live.signal.abort(Some(StopCause::Superseded));
            let _ = live.done.wait_for(|done| *done).await;
        }
    }

    fn usage_listener(&self, session_key: &str, handler: Option<Arc<dyn StreamHandler>>, fallback: String) -> OnUsage {
        let (host, key) = (self.deps().host.clone(), session_key.to_string());
        Arc::new(move |u: &Value, journal_model: Option<&str>| {
            // The journal's model wins: after a restart nothing in memory knows it.
            let model = journal_model.map_or_else(|| fallback.clone(), str::to_owned);
            let usage = serde_json::from_value::<RoundUsage>(u.clone()).unwrap_or_default();
            host.record_turn_usage(&key, usage, &model);
            if let Some(handler) = &handler {
                handler.event("onCallUsage", vec![json!({
                    "inputTokens": number(usage.input + usage.cache_read + usage.cache_write),
                    "outputTokens": number(usage.output),
                    "cacheRead": number(usage.cache_read),
                    "cacheCreation": number(usage.cache_write),
                    "cacheCreation1h": number(usage.cache_write_1h),
                    "model": model,
                })]);
            }
        })
    }

    async fn drive_turn(&self, session_key: &str, session: &Shared, handler: Arc<dyn StreamHandler>, options: &SendOptions, signal: &AbortSignal) {
        // A message written in this chat from here joins the turn at its next round.
        let steer: Arc<dyn SteerTarget> = self.deps().host.open_steer_target(session_key);
        let journal_lost = self.run_turn(session_key, session, &handler, options, signal, &steer).await;
        // Stop stops: what was written meanwhile is not sent on by itself.
        steer.close(signal.aborted() && signal.cause() == Some(StopCause::User), journal_lost);
    }

    /// The turn proper; `true` = its journal ended without `end`.
    async fn run_turn(
        &self,
        session_key: &str,
        session: &Shared,
        handler: &Arc<dyn StreamHandler>,
        options: &SendOptions,
        signal: &AbortSignal,
        steer: &Arc<dyn SteerTarget>,
    ) -> bool {
        let deps = self.deps();
        let host = deps.host.clone();
        let workspace = lock(session).workspace.clone().filter(|w| !w.is_empty());
        let topics = self.topics_context(session_key).await;
        let global = topics.as_ref().is_some_and(|t| t.profile.as_deref() == Some("global-orchestrator"));
        let has_project = host.topic_workspace(session_key).is_some_and(|w| !w.is_empty());
        let mcp_policy = self.topic_column("SELECT mcp_policy FROM topics WHERE session_key = ? LIMIT 1", session_key).await.flatten();
        let fleet_allowed = !global && mcp_policy.as_deref() != Some("bridge-only");
        if fleet_allowed {
            deps.fleet.ensure().await;
        }
        let policy = if global { None } else { host.subagent_policy(session_key) };
        let limited = host.is_limited_chat(session_key);
        let profile = host.agent_turn(workspace.as_deref(), fleet_allowed, global, options.continuation);
        let turn_mcp = {
            let (fleet, filter) = (deps.fleet.clone(), profile.filter.clone());
            Arc::new(move || filter(&fleet.status(), fleet.tool_specs()))
        };
        let own_tools = {
            let (tool_deps, topics, workspace) = (deps.tools.clone(), topics.clone(), workspace.clone());
            Arc::new(move || -> Vec<ToolSpec> {
                if global {
                    return topics_tool_specs(&tool_deps, Some("global-orchestrator"), None, None);
                }
                // No workspace does not mean no tools: two resolve no path.
                let mut all = if workspace.is_some() { coding_tools() } else { workspace_free_tools() };
                if let Some(t) = &topics {
                    all.extend(topics_tool_specs(&tool_deps, t.profile.as_deref(), Some(has_project), workspace.as_deref()));
                }
                all
            })
        };
        // The whole list as a keep-alive composes it, live.
        let tools: Arc<dyn Fn() -> Vec<ToolSpec> + Send + Sync> = {
            let (own, mcp, policy, host) = (own_tools.clone(), turn_mcp.clone(), policy.clone(), host.clone());
            Arc::new(move || {
                let mut all = own();
                if fleet_allowed {
                    all.extend(mcp());
                }
                if let Some(policy) = policy.as_ref().filter(|_| !global) {
                    all.retain(|t| host.tool_allowed_by_policy(policy, &t.name));
                }
                all
            })
        };
        // Read at every turn: a change in Settings applies from the next message.
        let session_model = lock(session).model.clone();
        let model = self.served_model(session_model);
        let topic_effort = self.topic_column("SELECT effort FROM topics WHERE session_key = ? LIMIT 1", session_key).await.flatten();
        let effort = host.resolve_claude_effort(topic_effort.as_deref());
        let max_tokens = host.turn_max_tokens();
        // The stored level can lag the policy (a leftover «yolo» under a stricter default): the policy decides.
        let autonomy = match deps.host.policy_autonomy(session_key) {
            Some(level) => Some(level),
            None => self.topic_column("SELECT autonomy_level FROM topics WHERE session_key = ? LIMIT 1", session_key).await.flatten(),
        };
        let delegate = topics.is_some() && !policy.as_ref().is_some_and(|p| p.no_delegation);
        let delegation_text = delegate.then(|| host.delegation_policy());
        let server = &deps.tools.server;
        // Read now: the route wrote this turn's row, with who sent it, before calling.
        let person_words = topics_server_core::off_the_loop(|| deps.threads.as_deref().and_then(|t| t.person_words(session_key)));
        let spec = {
            let mut s = lock(session);
            let prompt = native_system_prompt(&SystemPromptArgs {
                base: options.system_prompt.as_deref(),
                workspace: workspace.is_some(),
                global_orchestrator: global,
                language: &host.language_directive(),
                delegation: delegation_text.as_deref(),
            });
            let system = [Some(prompt), s.stable_context.clone()].into_iter().flatten().filter(|p| !p.is_empty()).collect::<Vec<_>>().join("\n\n");
            // Only where spawn_agent exists: a nudge toward a missing tool is noise.
            let delegation = (workspace.is_some() && delegate && !global).then(|| {
                s.delegation.get_or_insert_with(|| host.delegation_state(None)).clone()
            });
            TurnSpec {
                v: 1,
                session_key: session_key.into(),
                model: model.clone(),
                effort: effort.clone(),
                max_tokens,
                system,
                reminder: host.language_reminder(),
                history: s.history.clone(),
                calibration: s.calibration.clone(),
                // The folder a limited chat reads from may belong to an agent: its history is what it was made for.
                compact_at_tokens: profile.compact_at_tokens.filter(|_| !limited),
                person_words,
                delegation,
                tools: own_tools(),
                mcp_tools: if !global && fleet_allowed { turn_mcp() } else { Vec::new() },
                policy: policy.as_ref().map(Policy::from),
                limited,
                autonomy: host.level_for(autonomy.as_deref()),
                workspace: workspace.clone().unwrap_or_default(),
                topics: topics.clone(),
                topics_tools: topics.is_some().then(|| topics_tool_names(&deps.tools)),
                server: ServerRef { base_url: server.base_url(), topics_home: server.topics_home() },
                hold: host.provider_hold(),
                guards: host.host_guards(),
                processes: ChatProcesses { server_pid: std::process::id(), owned: deps.tools.commands.owned_processes(session_key) },
            }
        };
        let requested_at = js::now_ms();
        // Steered messages go to the host one after another, in the order written.
        let (forward, mut waiting) = mpsc::unbounded_channel::<Value>();
        let on_started: Box<dyn FnOnce() + Send> = {
            let (steer, detached, key) = (steer.clone(), deps.detached.clone(), session_key.to_string());
            Box::new(move || {
                tokio::spawn(async move {
                    while let Some(item) = waiting.recv().await {
                        detached.steer(&key, item).await;
                    }
                });
                steer.forward_to(Box::new(move |item| {
                    let _ = forward.send(item);
                }));
            })
        };
        // The session keeps the conversation: the copies made to send it go with the sending.
        let (wire, system) = (spec.to_value(), spec.system.clone());
        drop(spec);
        let outcome = self
            .run_detached(session_key, session, wire, handler, signal, &model, on_started)
            .await;
        let turn_id = options.turn_id.as_deref();
        match outcome {
            Ok(r) => {
                let mut lost = false;
                if let Some(end) = &r.end {
                    let kept = end_history(end);
                    let mut s = lock(session);
                    if let Some(kept) = &kept {
                        s.history.clone_from(kept);
                    }
                    self.keep_from_end(&mut s, end);
                    drop(s);
                    // No conversation came back: a ping on the old one would be a guess.
                    if kept.is_some() {
                        let warm = Warm { model, effort, system: Some(system), tools };
                        self.keep_cache_warm(session_key, session, warm, r.last_request_at.unwrap_or(requested_at));
                    }
                } else {
                    // The process died and its history with it: the next turn
                    // rebuilds it from the DB.
                    lost = true;
                    self.state().sessions.remove(session_key);
                }
                deps.host.record_turn_end_unless_deposited(session_key, with_turn_id(detached_turn_end(&r), turn_id));
                lost
            }
            Err(detail) => {
                // A Stop we asked for is no fault: who asked travels in the signal.
                if signal.aborted() {
                    let end = signal.cause().map_or_else(|| json!({ "end": "cancelled" }), cancelled);
                    deps.host.record_turn_end(session_key, with_turn_id(end.clone(), turn_id));
                    handler.event("onAborted", vec![json!({ "result": "", "turnEnd": end })]);
                } else {
                    handler.event("onError", vec![detail.clone().into()]);
                    let end = json!({ "end": "error", "cause": "provider-error", "detail": detail });
                    deps.host.record_turn_end(session_key, with_turn_id(end, turn_id));
                }
                false
            }
        }
    }

    /// The turn in its own process. One that cannot start fails in the chat with
    /// the reason, it never moves into the server.
    #[allow(clippy::too_many_arguments)]
    async fn run_detached(
        &self,
        session_key: &str,
        session: &Shared,
        spec: Value,
        handler: &Arc<dyn StreamHandler>,
        signal: &AbortSignal,
        model: &str,
        on_started: Box<dyn FnOnce() + Send>,
    ) -> Result<DetachedTurnResult, String> {
        lock(session).detached = true;
        self.state().detached_live.insert(session_key.into());
        let options = RunOptions {
            on_usage: Some(self.usage_listener(session_key, Some(handler.clone()), model.into())),
            signal: Some(signal.clone()),
            env: None,
            on_started: Some(on_started),
        };
        let result = self.deps().detached.run(spec, handler.clone(), options).await;
        lock(session).detached = false;
        // A turn still running at shutdown stays in the broker for the next server.
        let mut state = self.state();
        if !state.stopped {
            state.detached_live.remove(session_key);
        }
        drop(state);
        result.map_err(|error| {
            eprintln!("[native] {session_key}: {error}");
            match error {
                TurnError::Start(why) => why,
                TurnError::Broker(why) => format!("The turn could not start: the process that hosts the turns did not answer ({why}). Try again in a minute. If it keeps happening, that process is stuck: end the one with \"ai-bridge\" in its command line and Topics starts a new one at the next message. Restarting the server does not replace it."),
            }
        })
    }

    /// Finds a turn again after a server restart.
    pub async fn reattach(&self, session_key: &str, handler: Arc<dyn StreamHandler>) -> ReattachOutcome {
        let detached = self.deps().detached.clone();
        if !detached.enabled() && !self.deps().host.ai_bridge_enabled() {
            handler.event("onError", vec!["the turn's process is gone: native turns do not run in their own process here".into()]);
            return ReattachOutcome::Dead;
        }
        let fallback = self.session(session_key).and_then(|s| lock(&s).model.clone()).unwrap_or_else(|| self.deps().host.newest_sonnet());
        let on_usage = self.usage_listener(session_key, Some(handler.clone()), fallback);
        let (outcome, done) = match detached.reattach(session_key, Some(handler.clone()), Some(on_usage)).await {
            Ok(found) => found,
            Err(why) => {
                eprintln!("[native] {session_key}: reattach failed: {why}");
                handler.event("onError", vec![format!("could not find the turn's process again: {why}").into()]);
                return ReattachOutcome::Dead;
            }
        };
        if outcome == ReattachOutcome::Dead {
            return outcome;
        }
        self.state().detached_live.insert(session_key.into());
        let (provider, key) = (self.clone(), session_key.to_string());
        tokio::spawn(async move {
            let result = done.wait().await;
            provider.adopt_reattached_end(&key, result);
        });
        outcome
    }

    fn adopt_reattached_end(&self, session_key: &str, result: DetachedTurnResult) {
        {
            let mut state = self.state();
            if !state.stopped {
                state.detached_live.remove(session_key);
            }
        }
        // The conversation the turn ended with is the session's from now on.
        if let Some(end) = &result.end {
            let kept = end_history(end);
            let session = match &kept {
                // Rebuilt from the rows it would be thrown away two lines below, and a long
                // chat takes seconds and hundreds of megabytes to rebuild.
                Some(kept) => self.session_with(session_key, || kept.clone()),
                None => topics_server_core::off_the_loop(|| self.session_for(session_key, 1, None)),
            };
            let mut s = lock(&session);
            if let Some(kept) = &kept {
                s.history.clone_from(kept);
            }
            self.keep_from_end(&mut s, end);
            drop(s);
            let warm = &end["warm"];
            let stopped = self.state().stopped;
            if kept.is_some() && truthy(warm) && !stopped {
                let tools: Vec<ToolSpec> = serde_json::from_value(warm["tools"].clone()).unwrap_or_default();
                let warm = Warm {
                    model: warm["model"].as_str().unwrap_or_default().into(),
                    effort: warm["effort"].as_str().map(str::to_owned),
                    system: warm["system"].as_str().map(str::to_owned),
                    tools: Arc::new(move || tools.clone()),
                };
                self.keep_cache_warm(session_key, &session, warm, result.last_request_at.unwrap_or_else(js::now_ms));
            }
        }
        self.deps().host.record_turn_end(session_key, detached_turn_end(&result));
    }

    pub fn reattach_enabled(&self) -> bool {
        self.deps().detached.enabled()
    }

    /// This server follows a turn that outlives a restart. Not while a turn left
    /// running is awaited: the new message exists only in this process.
    pub fn turn_runs_detached(&self, session_key: &str) -> bool {
        let state = self.state();
        state.detached_live.contains(session_key) && !state.stray_waits.contains_key(session_key)
    }

    /// When the session's open (partial) row was created, epoch ms.
    pub async fn open_row_since(&self, session_key: &str) -> Option<i64> {
        let key = session_key.to_string();
        let row = self.deps().db.read(move |db| {
            let mut statement = db.prepare("SELECT timestamp FROM messages WHERE session_key = ? AND partial = 1 ORDER BY sort_order DESC LIMIT 1")?;
            let mut rows = statement.query([key])?;
            match rows.next()? {
                Some(row) => Ok(Some(row.get::<_, Option<String>>(0)?.unwrap_or_default())),
                None => Ok(None),
            }
        });
        let timestamp = row.await.ok().flatten()?;
        Some(parse_iso(&timestamp).filter(|t| t.is_finite()).map_or(0, |t| t as i64))
    }

    /// Whether the broker still has a turn for this session (the dispatcher's probe).
    pub async fn has_live_session(&self, session_key: &str) -> bool {
        let detached = &self.deps().detached;
        if !detached.enabled() {
            return false;
        }
        let id = super::detached::broker_id_for(session_key);
        let Ok(list) = detached.broker().list().await else { return false };
        let Some(info) = list.into_iter().find(|x| x.id == id) else { return false };
        if info.alive {
            return true;
        }
        // Ended while no server listened: re-adopting reads the ending, but
        // only when the store is at least as new as the open row.
        let since = self.open_row_since(session_key).await;
        self.deps().host.dead_store_is_open_rows_turn(info.end_offset, info.created_at, since)
    }

    pub async fn live_detached_sessions(&self) -> Result<Vec<String>, String> {
        let detached = &self.deps().detached;
        if !detached.enabled() {
            return Ok(Vec::new());
        }
        detached.live_sessions().await
    }

    pub async fn abort(&self, session_key: &str, reason: StopCause) {
        let followed = {
            let mut state = self.state();
            if let Some(waiting) = state.stray_waits.get_mut(session_key) {
                *waiting = Some(reason);
            }
            for stop in state.preparing.get(session_key).into_iter().flat_map(|p| &p.sends) {
                *lock(stop) = Some(reason);
            }
            state.detached_live.contains(session_key)
        };
        // After the mark: a send that claims meanwhile is seen here, or sees the mark.
        let running = self.session(session_key).and_then(|s| lock(&s).running.clone());
        // A turn found again after a restart has no controller here.
        if followed && running.is_none() {
            let signal = AbortSignal::default();
            signal.abort(Some(reason));
            self.deps().detached.abort(session_key, &cause_text(&signal)).await;
            return;
        }
        if let Some(running) = running {
            running.signal.abort(Some(reason));
        }
    }

    /// `complete()`: no tools, outside any session. The usage goes back with the text.
    pub async fn complete(&self, messages: &[Value], options: &CompleteOptions) -> Result<Value, HostedError> {
        let history: Vec<AgentMessage> = messages
            .iter()
            .map(|m| AgentMessage {
                role: if m["role"] == "assistant" { crate::api::ChatRole::Assistant } else { crate::api::ChatRole::User },
                content: Content::Text(match &m["content"] {
                    Value::Null => String::new(),
                    content => string_of(Some(content)),
                }),
            })
            .collect();
        let model = self.completion_model(options.model.as_deref());
        // Priced round by round: some models pick the rate card per request.
        let priced = Arc::new(Mutex::new(Some(0.0f64)));
        let on_round: deps::OnUsage = {
            let (priced, host, model) = (priced.clone(), self.deps().host.clone(), model.clone());
            Arc::new(move |round: RoundUsage| {
                let usd = host.api_call_cost_usd(&model, round);
                let mut total = lock(&priced);
                *total = total.zip(usd).map(|(a, b)| a + b);
            })
        };
        let signal = options.timeout_ms.filter(|ms| *ms > 0).map(|ms| {
            let signal = AbortSignal::default();
            let timer = signal.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(ms)).await;
                timer.abort(None);
            });
            signal
        });
        let ask = CompletionAsk {
            purpose: options.purpose.clone(),
            history,
            model: model.clone(),
            effort: options.reasoning_effort.clone(),
            workspace: self.inner.config.default_workspace.clone().unwrap_or_default(),
            signal,
        };
        let out = run_hosted_completion(&self.deps().tools, ask, on_round).await?;
        let u = out.usage;
        let mut usage = json!({
            "promptTokens": number(u.input + u.cache_read + u.cache_write),
            "completionTokens": number(u.output),
            "cacheReadTokens": number(u.cache_read),
            "cacheCreationTokens": number(u.cache_write),
            "cacheCreation1hTokens": number(u.cache_write_1h),
            "model": model,
        });
        if let Some(cost) = *lock(&priced) {
            usage["costUsd"] = number(cost);
        }
        Ok(json!({ "content": out.text, "usage": usage }))
    }

    /// The model `complete()` runs: the one asked for, else the configured one.
    pub fn completion_model(&self, requested: Option<&str>) -> String {
        let requested = requested.map_or_else(|| self.default_model(), str::to_owned);
        self.deps().access.catalog.served_model_id(&self.deps().host.native_model_id(&requested), None, None)
    }

    /// The live setting, as every turn reads it.
    pub fn default_model(&self) -> String {
        self.deps()
            .host
            .resolve_claude_model()
            .or_else(|| self.inner.config.model.clone())
            .unwrap_or_else(|| self.deps().access.catalog.newest_claude_id("sonnet"))
    }

    fn keep_cache_warm(&self, session_key: &str, session: &Shared, warm: Warm, requested_at: i64) {
        let off = self.env("TOPICS_CACHE_KEEPALIVE").is_some_and(|v| v == "off");
        let (chain, mut ended) = {
            let mut s = lock(session);
            s.end_keep_alive();
            if off || !ends_with_answer(&s.history) {
                return;
            }
            let (cancel, ended) = oneshot::channel::<()>();
            s.keep_alive = Some(cancel);
            (s.keep_alive_chain, ended)
        };
        let times = self.deps().keep_alive;
        let provider: Weak<Inner> = Arc::downgrade(&self.inner);
        let session: Weak<Mutex<Session>> = Arc::downgrade(session);
        let key = session_key.to_string();
        let ended_at = js::now_ms();
        tokio::spawn(async move {
            let mut touched_at = requested_at;
            let mut pings = 0u32;
            loop {
                let now = js::now_ms();
                // A ping after the cache expired would write the prefix again.
                if now - touched_at >= times.cache_lifetime_ms {
                    return;
                }
                let due = touched_at + times.every_ms;
                if due - ended_at > times.for_ms {
                    return;
                }
                tokio::select! {
                    _ = &mut ended => return,
                    () = tokio::time::sleep(Duration::from_millis((due - now).max(0) as u64)) => {}
                }
                // Still this session, this chain, no turn running, not expired: a timer can fire late.
                let ready = || {
                    let provider = NativeProvider { inner: provider.upgrade()? };
                    let session = session.upgrade()?;
                    let current = provider.session(&key).is_some_and(|s| Arc::ptr_eq(&s, &session));
                    let s = lock(&session);
                    let now = js::now_ms();
                    let waiting = current && s.running.is_none() && s.keep_alive_chain == chain;
                    let fresh = now - touched_at < times.cache_lifetime_ms && now - ended_at <= times.for_ms;
                    let request = (s.history.clone(), s.workspace.clone());
                    drop(s);
                    (waiting && fresh).then_some((provider, request))
                };
                let Some((provider, _)) = ready() else { return };
                match provider.deps().access.auth.access_token().await {
                    Ok(Some(token)) if !token.is_empty() => {}
                    // Signed out since the turn: nothing to keep warm.
                    Ok(_) => return,
                    Err(e) => {
                        eprintln!("[native] keepalive failed for {key}: {e}");
                        return;
                    }
                }
                let Some((provider, (history, workspace))) = ready() else { return };
                let started_at = js::now_ms();
                match provider.ping(&warm, history, workspace.as_deref()).await {
                    Ok(u) => {
                        touched_at = started_at;
                        pings += 1;
                        println!(
                            "[native] keepalive: at={} session_key={key} ping={pings} input={} cache_read={} cache_write={}",
                            js::iso_time(js::now_ms()),
                            u.input,
                            u.cache_read,
                            u.cache_write
                        );
                    }
                    Err(e) => {
                        eprintln!("[native] keepalive failed for {key}: {e}");
                        return;
                    }
                }
            }
        });
    }

    async fn ping(&self, warm: &Warm, history: Vec<Value>, workspace: Option<&str>) -> Result<RoundUsage, HostedError> {
        let request = PingRequest {
            model: warm.model.clone(),
            effort: warm.effort.clone(),
            system: warm.system.clone(),
            history: Vec::new(),
            tools: Some((warm.tools)()),
        };
        let mut tools = self.deps().tools.clone();
        tools.turns = Arc::new(RawHistory { turns: self.deps().detached.clone(), history });
        ping_from_host(&tools, request, workspace).await
    }

    /// `/compact` typed in a chat on this engine.
    pub fn compact_now(&self, session_key: &str) -> Result<CompactNow, String> {
        let session = self.session_for(session_key, 1, None);
        let mut s = lock(&session);
        let (chars_per_token, busy) = (s.chars_per_token(), s.running.is_some());
        compact_session_now(&mut s.history, chars_per_token, busy, self.deps().images.as_ref())
    }

    pub fn reset_session(&self, session_key: &str) {
        self.state().sessions.remove(session_key);
    }

    pub async fn list_models(&self) -> Vec<String> {
        let catalog = &self.deps().access.catalog;
        let live = catalog.live_model_ids().await;
        catalog.native_catalog(Some(&live))
    }

    /// The windows `/v1/models` declares for this catalog.
    pub fn context_windows(&self) -> Vec<(String, f64)> {
        let catalog = &self.deps().access.catalog;
        catalog.declared_windows(&catalog.native_catalog(None), &catalog.cached_live_models())
    }

    pub fn subscription(&self) -> Value {
        self.deps().host.claude_subscription()
    }

    pub async fn refresh_subscription(&self) {
        self.deps().host.refresh_claude_subscription().await;
    }

    pub async fn diagnose(&self) -> Value {
        let auth = &self.deps().access.auth;
        let present = auth.read_credentials_off_loop().await.is_some();
        let mut requirement = json!({ "key": "claude-oauth", "label": "Credenziali Claude", "present": present }); // allow-italian: shown in Settings
        if !present {
            requirement["hint"] = "Nessun login trovato. Esegui `claude` e fai /login una volta: il runtime legge quel file.".into(); // allow-italian: shown in Settings
            return json!({ "name": Self::NAME, "status": "unavailable", "requirements": [requirement], "lastError": "nessuna credenziale" }); // allow-italian: shown in Settings
        }
        // Validity is really checked here: a person asked whether it works.
        let (status, error) = match auth.access_token().await {
            Ok(Some(token)) if !token.is_empty() => ("ready", auth.unsaved_credentials_error()),
            Ok(_) => ("unavailable", Some("token non rinnovabile: rifai /login con la CLI".to_string())), // allow-italian: shown in Settings
            Err(e) => ("unavailable", Some(e.to_string())),
        };
        let mut out = json!({ "name": Self::NAME, "status": status, "requirements": [requirement] });
        if let Some(error) = error {
            out["lastError"] = error.into();
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers RT-08
    #[test]
    fn a_session_idle_past_the_limit_leaves_and_a_running_one_never_does() {
        let ttl = session_ttl_ms(None);
        assert!(session_is_evictable(false, 0, ttl + 1, ttl));
        assert!(!session_is_evictable(false, 0, ttl, ttl));
        assert!(!session_is_evictable(true, 0, ttl * 100, ttl));
        assert_eq!(session_ttl_ms(Some(&"0.1".into())), 60_000);
        assert_eq!(session_ttl_ms(Some(&"abc".into())), 3_600_000);
    }

    #[test]
    fn the_message_joins_an_unanswered_one_and_a_skill_context_comes_before_it() {
        let mut history = vec![json!({ "role": "user", "content": "old" })];
        append_user_message(&mut history, "new", None);
        assert_eq!(history[0]["content"], "old\n\nnew");
        append_user_message(&mut history, "/recap", Some("context"));
        assert_eq!(history[0]["content"], json!([text_block("old\n\nnew"), text_block("context"), text_block("/recap")]));
    }
}
