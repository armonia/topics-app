//! `providers/native/provider.ts`: the "topics" provider. A session is its
//! history in memory and a turn is the loop of this crate, in this process.
//!
//! Not ported: the detached turn (`detached-turn.ts`), so a restart ends the
//! turn in flight and `reattach` finds nothing. `SendOptions` of the provider
//! contract carries no `slashContext`, `stableContext` or `messageRows`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::sync::watch;
use topics_server_core::js::now_ms;
use topics_server_providers::api as contract;
use topics_server_providers::api::{Handler, ProviderError, StreamEvent};
use topics_server_providers::core::turn_end::TURN_ENDS;
use topics_server_providers::registry::ports::Pricing;
use topics_server_providers::registry::small::{TurnUsage, NATIVE_USAGE};

use super::deps::ScopeFacts;
use super::engine::{Delegation, Threads};
use super::{facts, NativeAgent};
use crate::api::{AbortSignal, AgentMessage, AutonomyLevel, ChatRole, Content, StopCause, StreamHandler, ToolContext, ToolSpec, TurnEnd, TurnEndInfo};
use crate::engine::agent_loop::{run_agent_turn, AgentTurnOptions};
use crate::engine::compaction::{compact, CompactOptions, DEFAULT_CHARS_PER_TOKEN};
use crate::engine::context_window::Calibration;
use crate::engine::history_rehydrate::{rehydrate_history, REHYDRATE_WINDOW_TOKENS};
use crate::engine::request::{ping_prompt_cache, RoundSpec};
use crate::engine::sse::RoundUsage;
use crate::engine::{repair, Engine};
use crate::tools;

const SESSION_SWEEP: Duration = Duration::from_secs(60);
const KEEP_ALIVE_FOR_MS: i64 = 15 * 60_000;
const KEEP_ALIVE_EVERY_MS: i64 = 240_000;
const CACHE_LIFETIME_MS: i64 = 3_600_000;

fn session_ttl_ms() -> i64 {
    let minutes = std::env::var("TOPICS_NATIVE_SESSION_TTL_MIN").ok().and_then(|v| v.trim().parse::<f64>().ok()).filter(|n| *n != 0.0 && !n.is_nan()).unwrap_or(60.0);
    (minutes.max(1.0) * 60_000.0) as i64
}

// allow-italian: the note the model reads, byte for byte the Bun one.
const NO_WORKSPACE_NOTE: &str = "Questa conversazione non ha un progetto collegato, quindi non hai strumenti per leggere o modificare file. Puoi comunque leggere una pagina web e tenere la lista di cose da fare. Per il resto rispondi a voce; se serve lavorare su un progetto, di' all'utente di collegarne uno alla conversazione.";

const WORKING_RULES: &str = "How to work with files and commands:\n- Look at what a command will delete or overwrite before running it. A program that opens a file can rewrite it, even to only read it: when you could not recreate the file, inspect its bytes or work on a copy first.\n- When a result can be checked by running something, check it before you state it, installing what is missing if the machine allows it.\n- Report outcomes as they are: a failed step or a skipped check is said, with its output.";

/// `nativeSystemPrompt`.
pub fn system_prompt(workspace: bool, delegate: bool, language: &str) -> String {
    let mut parts = Vec::new();
    if !workspace {
        parts.push(NO_WORKSPACE_NOTE.to_string());
    } else {
        parts.push(WORKING_RULES.to_string());
        if delegate {
            parts.push(topics_server_agents_around::agents::delegation_policy::delegation_policy().to_string());
        }
    }
    parts.push(topics_server_chat::checks::topics_agent_prompt::language_directive(language).to_string());
    parts.join("\n\n")
}

struct Session {
    history: Vec<AgentMessage>,
    workspace: Option<String>,
    /// The turn in flight, and the channel that closes when it is over.
    turn: Option<(AbortSignal, watch::Receiver<()>)>,
    model: Option<String>,
    last_used_at: i64,
    calibration: Calibration,
    delegation: Option<Delegation>,
    keep_alive_chain: u64,
}

struct Inner {
    agent: Arc<NativeAgent>,
    default_workspace: Option<String>,
    model: Option<String>,
    sessions: Mutex<HashMap<String, Session>>,
    /// How many times each session has been built (`contextEpochs`).
    epochs: Mutex<HashMap<String, u64>>,
    stopped: AtomicBool,
    sweeping: AtomicBool,
}

#[derive(Clone)]
pub struct NativeProvider {
    inner: Arc<Inner>,
}

/// What `/compact` did on this engine.
#[derive(Debug, Clone, PartialEq)]
pub enum CompactNow {
    Compacted { before: u64, after: u64 },
    Busy,
    Nothing { before: u64 },
}

/// The loop's callbacks as the provider contract's events.
struct Events(Handler);

fn text(args: &[Value], at: usize) -> String {
    args.get(at).and_then(Value::as_str).unwrap_or("").to_string()
}

fn object(args: &[Value], at: usize) -> serde_json::Map<String, Value> {
    args.get(at).and_then(Value::as_object).cloned().unwrap_or_default()
}

fn decoded<T: serde::de::DeserializeOwned>(value: Option<&Value>) -> Option<T> {
    serde_json::from_value(value?.clone()).ok()
}

/// The event of one callback; `None` for a name the contract does not have.
fn event_of(event: &str, args: &[Value]) -> Option<StreamEvent> {
    let id = || text(args, 0);
    Some(match event {
        "onTextDelta" => StreamEvent::TextDelta { text: text(args, 0), full_text: text(args, 1) },
        "onThinkingStart" => StreamEvent::ThinkingStart,
        "onThinkingDelta" => StreamEvent::ThinkingDelta { text: text(args, 0) },
        "onThinkingEnd" => StreamEvent::ThinkingEnd,
        "onToolStart" => StreamEvent::ToolStart { tool_call_id: id(), name: text(args, 1), args: Some(object(args, 2)) },
        "onToolExecStart" => StreamEvent::ToolExecStart { tool_call_id: id() },
        "onToolUpdate" => StreamEvent::ToolUpdate { tool_call_id: id(), partial_result: text(args, 1) },
        "onToolArgsUpdate" => {
            StreamEvent::ToolArgsUpdate { tool_call_id: id(), args: object(args, 1), partial: args.get(2).and_then(|o| o["partial"].as_bool()) }
        }
        "onToolActivity" => StreamEvent::ToolActivity { tool_call_id: id() },
        "onRetry" => StreamEvent::Retry(decoded(args.first())?),
        "onUserInputRequired" => StreamEvent::UserInputRequired { tool_call_id: id(), tool_name: text(args, 1), schema: decoded(args.get(2))? },
        "onToolResult" => StreamEvent::ToolResult { tool_call_id: id(), result: text(args, 1), is_error: args.get(2).and_then(Value::as_bool) },
        "onCompaction" => StreamEvent::Compaction { marker: decoded(args.first())? },
        "onDone" => StreamEvent::Done { message: decoded(args.first()) },
        "onAborted" => StreamEvent::Aborted { message: decoded(args.first()) },
        "onError" => StreamEvent::Error { error: text(args, 0) },
        _ => return None,
    })
}

impl StreamHandler for Events {
    fn event(&self, event: &str, args: Vec<Value>) {
        match event_of(event, &args) {
            Some(out) => self.0.event(out),
            None => eprintln!("[native] the event {event} has no form in the provider contract"),
        }
    }
}

/// A side call has nobody watching: it only keeps the text.
#[derive(Default)]
struct Heard(Mutex<String>);

impl StreamHandler for Heard {
    fn event(&self, event: &str, args: Vec<Value>) {
        if event == "onTextDelta" {
            crate::lock(&self.0).push_str(&text(&args, 0));
        }
    }
}

struct Prices;

impl Pricing for Prices {
    fn api_call_cost_usd(&self, model: Option<&str>, turn: &TurnUsage) -> Option<f64> {
        price(model, turn)
    }
    fn output_rates(&self, _: &str) -> Option<(f64, Option<f64>)> {
        None
    }
}

fn turn_usage(u: RoundUsage) -> TurnUsage {
    TurnUsage {
        input: u.input as f64,
        output: u.output as f64,
        cache_read: u.cache_read as f64,
        cache_write: u.cache_write as f64,
        cache_write_1h: u.cache_write_1h as f64,
    }
}

/// One round priced; `None` when the model has no price.
fn price(model: Option<&str>, turn: &TurnUsage) -> Option<f64> {
    let call = json!({ "input": turn.input, "output": turn.output, "cacheRead": turn.cache_read, "cacheWrite": turn.cache_write, "cacheWrite1h": turn.cache_write_1h });
    topics_server_metering::money::pricing::api_call_cost_usd(model, &call)
}

fn end_of(info: &TurnEndInfo, turn_id: Option<&str>) -> Option<contract::TurnEndInfo> {
    let mut end: contract::TurnEndInfo = serde_json::from_value(serde_json::to_value(info).ok()?).ok()?;
    end.turn_id = turn_id.map(str::to_string);
    Some(end)
}

fn record_end(session_key: &str, info: TurnEndInfo, turn_id: Option<&str>) {
    if let Some(end) = end_of(&info, turn_id) {
        TURN_ENDS.record_end(session_key, end);
    }
}

fn cancelled(cause: Option<StopCause>) -> TurnEndInfo {
    TurnEndInfo { end: TurnEnd::Cancelled, cause, detail: None, turn_id: None }
}

/// The notice of a turn that never ran because it was stopped.
fn say_aborted(handler: &Handler, cause: StopCause) {
    let message = json!({ "turnEnd": cancelled(Some(cause)) });
    handler.event(StreamEvent::Aborted { message: serde_json::from_value(message).ok() });
}

fn ends_with_answer(history: &[AgentMessage]) -> bool {
    match history.last() {
        Some(AgentMessage { role: ChatRole::Assistant, content: Content::Text(t) }) => !t.is_empty(),
        Some(AgentMessage { role: ChatRole::Assistant, content: Content::Blocks(b) }) => b.last().is_some_and(|b| b.kind == "text"),
        _ => false,
    }
}

/// The new message after what the history holds: a trailing `user` takes it in.
fn append_user(history: &mut Vec<AgentMessage>, message: &str) {
    match history.last_mut() {
        Some(AgentMessage { role: ChatRole::User, content: Content::Text(t) }) => *t = format!("{t}\n\n{message}"),
        Some(AgentMessage { role: ChatRole::User, content: Content::Blocks(b) }) => {
            b.push(crate::api::Block { kind: "text".into(), text: Some(message.to_string()), ..Default::default() })
        }
        _ => history.push(AgentMessage { role: ChatRole::User, content: Content::Text(message.to_string()) }),
    }
}

impl NativeProvider {
    pub fn new(agent: Arc<NativeAgent>, default_workspace: Option<String>, model: Option<String>) -> Self {
        let provider = Self {
            inner: Arc::new(Inner {
                agent: agent.clone(),
                default_workspace: default_workspace.filter(|w| !w.is_empty()),
                model: model.filter(|m| !m.is_empty()),
                sessions: Mutex::default(),
                epochs: Mutex::default(),
                stopped: AtomicBool::new(false),
                sweeping: AtomicBool::new(false),
            }),
        };
        let weak = Arc::downgrade(&provider.inner);
        // What the sweep of the chat checkouts must leave alone.
        agent.locks.set_live_source(Some(Box::new(move || match weak.upgrade() {
            Some(inner) => crate::lock(&inner.sessions).iter().filter(|(_, s)| s.turn.is_some()).map(|(k, _)| super::tools::scratch_id(k)).collect(),
            None => Vec::new(),
        })));
        agent.note_provider(&provider);
        provider
    }

    pub(super) fn downgrade(&self) -> WeakProvider {
        WeakProvider(Arc::downgrade(&self.inner))
    }

    fn sessions(&self) -> std::sync::MutexGuard<'_, HashMap<String, Session>> {
        crate::lock(&self.inner.sessions)
    }

    fn production_root(&self) -> Option<String> {
        self.inner.agent.production_root()
    }

    /// The bound folder, before the production isolation.
    fn bound_workspace(&self, session_key: &str) -> Option<String> {
        facts::topic_workspace(&self.inner.agent.db, session_key).or_else(|| self.inner.default_workspace.clone())
    }

    /// The folder the session's tools work in, as the topic says now.
    fn workspace(&self, session_key: &str) -> Option<String> {
        crate::guard::session_workspace(
            self.bound_workspace(session_key).as_deref(),
            session_key,
            self.production_root().as_deref(),
            None,
            &self.inner.agent.checkouts(),
        )
    }

    fn engine(&self, scope: ScopeFacts) -> Engine {
        self.inner.agent.engine(scope)
    }

    fn scope_facts(&self) -> ScopeFacts {
        let db = &self.inner.agent.db;
        ScopeFacts {
            production_root: self.production_root(),
            worktree_root: facts::worktree_root(db),
            deletable_folders: crate::guard::split_erasable_folders(facts::settings(db).deletable_folders.as_deref()),
        }
    }

    /// Builds the session if it is not there, from the stored thread.
    fn ensure_session(&self, session_key: &str) {
        let workspace = self.workspace(session_key);
        if let Some(session) = self.sessions().get_mut(session_key) {
            session.last_used_at = now_ms();
            session.workspace = workspace;
            return;
        }
        let engine = self.engine(ScopeFacts::default());
        let store = Threads(self.inner.agent.db.clone());
        let history = rehydrate_history(Some(&store), session_key, 1, Some(REHYDRATE_WINDOW_TOKENS), engine.host.as_ref(), &engine);
        let mut sessions = self.sessions();
        if !sessions.contains_key(session_key) {
            *crate::lock(&self.inner.epochs).entry(session_key.to_string()).or_default() += 1;
            sessions.insert(
                session_key.to_string(),
                Session {
                    history,
                    workspace,
                    turn: None,
                    model: None,
                    last_used_at: now_ms(),
                    calibration: Calibration { chars_per_token: DEFAULT_CHARS_PER_TOKEN, calibrated: false },
                    delegation: None,
                    keep_alive_chain: 0,
                },
            );
        }
    }

    /// One turn per session: whatever still runs is superseded and awaited.
    async fn supersede(&self, session_key: &str) {
        loop {
            let Some((signal, mut done)) = self.sessions().get(session_key).and_then(|s| s.turn.clone()) else { return };
            eprintln!("[native] {session_key}: a turn is still in flight, superseding it before starting the next one");
            signal.abort(Some(StopCause::Superseded));
            // Ends with an error when the turn's sender is dropped.
            let _ = done.changed().await;
            if let Some(session) = self.sessions().get_mut(session_key) {
                if session.turn.as_ref().is_some_and(|(_, d)| d.has_changed().is_err()) {
                    session.turn = None;
                }
            }
        }
    }

    pub fn compact_now(&self, session_key: &str) -> CompactNow {
        self.ensure_session(session_key);
        let engine = self.engine(ScopeFacts::default());
        let mut sessions = self.sessions();
        let Some(session) = sessions.get_mut(session_key) else { return CompactNow::Nothing { before: 0 } };
        if session.turn.is_some() {
            return CompactNow::Busy;
        }
        let options = CompactOptions {
            window_tokens: None,
            overhead_chars: 0,
            chars_per_token: Some(session.calibration.chars_per_token),
            compact_at: None,
            compact_to: None,
            clip_at: None,
        };
        let c = compact(&session.history, options, &engine);
        if c.after >= c.before {
            return CompactNow::Nothing { before: c.before };
        }
        session.history = c.messages;
        CompactNow::Compacted { before: c.before, after: c.after }
    }

    fn sweep(&self) {
        let (now, ttl) = (now_ms(), session_ttl_ms());
        self.sessions().retain(|_, s| s.turn.is_some() || now - s.last_used_at <= ttl);
    }

    /// The tools one turn offers, composed again at every round.
    fn turn_tools(&self, session_key: &str, workspace: Option<&str>, topics: Option<&TopicsTurn>, fleet_allowed: bool, policy: Option<facts::ToolPolicy>) -> Arc<dyn Fn() -> Vec<ToolSpec> + Send + Sync> {
        let agent = self.inner.agent.clone();
        let has_project = facts::topic_workspace(&agent.db, session_key).is_some();
        let workspace = workspace.map(str::to_string);
        let profile = topics.map(|t| t.profile.clone());
        let agents = if fleet_allowed { registry_agents() } else { Vec::new() };
        let filters = facts::agent_tools().filters;
        Arc::new(move || {
            let mut all = if workspace.is_some() { tools::coding_tools() } else { tools::workspace_free_tools() };
            if let Some(profile) = &profile {
                all.extend(tools::topics::topics_tool_specs(&agent.tool_deps(), profile.as_deref(), Some(has_project), workspace.as_deref()));
            }
            if fleet_allowed {
                let fleet: Vec<topics_server_prompt::agents::FleetServer> = serde_json::from_value(agent.fleet.status()["servers"].clone()).unwrap_or_default();
                all.extend(topics_server_prompt::agents::turn_tool_specs_for(workspace.as_deref(), &agents, &filters, &fleet, agent.fleet.tool_specs(), |t: &ToolSpec| &t.name));
            }
            if let Some(policy) = &policy {
                all.retain(|t| policy.allows(&t.name));
            }
            all
        })
    }

    /// `topicsContext`: who this session is to the Topics tools.
    fn topics_turn(&self, session_key: &str, row: Option<&facts::TopicRow>) -> Option<TopicsTurn> {
        let row = row?;
        let home = topics_server_core::dirs::topics_home();
        if let Err(e) = topics_server_metering::machine::session_token::issue_session_token_file(&home, session_key) {
            eprintln!("[native] no session token for {session_key}: {e}");
            return None;
        }
        Some(TopicsTurn { profile: (row.mcp_policy.as_deref() == Some("bridge-only")).then(|| "dispatch".to_string()) })
    }

    async fn drive(&self, session_key: String, handler: Handler, options: contract::SendOptions, abort: AbortSignal) {
        let agent = self.inner.agent.clone();
        let steer = agent.steer();
        let target = steer.as_ref().map(|s| s.open(&session_key));
        let events: Arc<dyn StreamHandler> = Arc::new(Events(handler.clone()));
        let turn_id = options.turn_id.clone();

        let (workspace, history, mut calibration, mut delegation, session_model) = {
            let mut sessions = self.sessions();
            let Some(s) = sessions.get_mut(&session_key) else { return };
            (s.workspace.clone(), std::mem::take(&mut s.history), s.calibration, s.delegation.take(), s.model.clone())
        };
        let mut history = history;

        let row = facts::topic_row(&agent.db, &session_key);
        let topics = self.topics_turn(&session_key, row.as_ref());
        let settings = facts::settings(&agent.db);
        let fleet_allowed = row.as_ref().and_then(|r| r.mcp_policy.as_deref()) != Some("bridge-only");
        if fleet_allowed {
            agent.fleet.ensure().await;
        }
        let policy = facts::tool_policy(&agent.db, &session_key);
        let offered = self.turn_tools(&session_key, workspace.as_deref(), topics.as_ref(), fleet_allowed, policy.clone());
        let ceilings = facts::compaction_ceilings();
        let compact_at = if options.continuation || ceilings.is_empty() {
            None
        } else {
            topics_server_prompt::agents::resolve_agent_id_for_workspace(workspace.as_deref(), &registry_agents()).and_then(|id| ceilings.get(id).copied())
        };
        let model = self.turn_model(session_model.as_deref(), &settings);
        let effort = settings.effort(row.as_ref().and_then(|r| r.effort.as_deref()));
        let max_tokens = settings.max_tokens();
        let delegate = topics.is_some() && !policy.as_ref().is_some_and(|p| p.no_delegation);
        let system = system_prompt(workspace.is_some(), delegate, settings.language());
        if workspace.is_some() && delegate {
            delegation.get_or_insert_with(Delegation::new);
        }
        let engine = self.engine(self.scope_facts());
        let requested_at = Arc::new(AtomicI64::new(now_ms()));
        let autonomy: AutonomyLevel = crate::guard::level_for(row.as_ref().and_then(|r| r.autonomy_level.as_deref()));
        let topics_context = topics.as_ref().map(|t| {
            json!({
                "baseUrl": agent.address.base_url_text(),
                "sessionKey": session_key,
                "topicsHome": topics_server_core::dirs::topics_home().to_string_lossy(),
                "profile": t.profile,
            })
        });
        let (usage_key, usage_model, usage_handler, at) = (session_key.clone(), model.clone(), handler.clone(), requested_at.clone());
        let turn_options = AgentTurnOptions {
            model: model.clone(),
            effort: effort.clone(),
            max_tokens: Some(max_tokens),
            system: Some(system.clone()),
            reminder: Some(topics_server_chat::checks::topics_agent_prompt::language_reminder(settings.language())),
            compact_at_tokens: compact_at,
            tools: Some(offered.clone()),
            tool_context: ToolContext {
                workspace: workspace.clone().unwrap_or_default(),
                signal: Some(abort.clone()),
                session_key: Some(session_key.clone()),
                ..ToolContext::default()
            },
            topics: topics_context,
            allow_tool: policy.map(|p| Arc::new(move |name: &str| p.allows(name)) as Arc<dyn Fn(&str) -> bool + Send + Sync>),
            autonomy: Some(autonomy),
            hooks: Some(Arc::new(super::engine::Hooks)),
            session_id: Some(session_key.clone()),
            signal: Some(abort.clone()),
            on_round_usage: Some(Arc::new(move |u: RoundUsage| {
                NATIVE_USAGE.record(&usage_key, turn_usage(u), Some(&usage_model), &Prices);
                let call = json!({
                    "inputTokens": u.input + u.cache_read + u.cache_write,
                    "outputTokens": u.output,
                    "cacheRead": u.cache_read,
                    "cacheCreation": u.cache_write,
                    "cacheCreation1h": u.cache_write_1h,
                    "model": usage_model,
                });
                if let Ok(usage) = serde_json::from_value(call) {
                    usage_handler.event(StreamEvent::CallUsage { usage });
                }
            })),
            on_request_start: Some(Arc::new(move || at.store(now_ms(), Ordering::Relaxed))),
            take_steer: steer.clone().zip(target.clone()).map(|(steer, target)| {
                Arc::new(move || Ok(steer.take(&target))) as Arc<dyn Fn() -> Result<Vec<String>, String> + Send + Sync>
            }),
            one_shot: false,
            retry_policy: None,
            headers_timeout_ms: None,
        };
        let tracker = delegation.as_mut().map(|d| d as &mut dyn crate::ports::DelegationTracker);
        let outcome = run_agent_turn(&engine, turn_options, &mut history, &mut calibration, tracker, events).await;

        match outcome {
            Ok(out) => record_end(&session_key, out.turn_end, turn_id.as_deref()),
            Err(_) if abort.aborted() => {
                let cause = abort.cause();
                record_end(&session_key, cancelled(cause), turn_id.as_deref());
                let message = json!({ "result": "", "turnEnd": cancelled(cause) });
                handler.event(StreamEvent::Aborted { message: serde_json::from_value(message).ok() });
            }
            Err(error) => {
                let detail = error.message().to_string();
                handler.event(StreamEvent::Error { error: detail.clone() });
                let end = TurnEndInfo { end: TurnEnd::Error, cause: Some(StopCause::ProviderError), detail: Some(detail), turn_id: None };
                record_end(&session_key, end, turn_id.as_deref());
            }
        }
        if let (Some(steer), Some(target)) = (&steer, &target) {
            steer.close(target, abort.aborted() && abort.cause() == Some(StopCause::User), false);
        }
        let warm = ends_with_answer(&history);
        let chain = {
            let mut sessions = self.sessions();
            // A reset while the turn ran dropped the session: nothing to give back.
            let Some(s) = sessions.get_mut(&session_key) else { return };
            s.history = history;
            s.calibration = calibration;
            s.delegation = delegation;
            s.last_used_at = now_ms();
            s.turn = None;
            s.keep_alive_chain
        };
        if warm && std::env::var("TOPICS_CACHE_KEEPALIVE").as_deref() != Ok("off") {
            let spec = RoundSpec { model, effort, max_tokens: Some(max_tokens), system: Some(system), one_shot: false };
            self.keep_warm(session_key, chain, spec, offered, engine, requested_at.load(Ordering::Relaxed));
        }
    }

    /// A ping every four minutes while the person reads, within the first quarter of an hour.
    fn keep_warm(&self, session_key: String, chain: u64, spec: RoundSpec, offered: Arc<dyn Fn() -> Vec<ToolSpec> + Send + Sync>, engine: Engine, requested_at: i64) {
        let weak = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            let ended_at = now_ms();
            let mut touched_at = requested_at;
            let mut pings = 0;
            loop {
                let due = touched_at + KEEP_ALIVE_EVERY_MS;
                if now_ms() - touched_at >= CACHE_LIFETIME_MS || due - ended_at > KEEP_ALIVE_FOR_MS {
                    return;
                }
                tokio::time::sleep(Duration::from_millis((due - now_ms()).max(0) as u64)).await;
                let waiting = |inner: &Weak<Inner>| {
                    let inner = inner.upgrade()?;
                    let sessions = crate::lock(&inner.sessions);
                    let s = sessions.get(&session_key)?;
                    (s.turn.is_none() && s.keep_alive_chain == chain).then(|| (s.history.clone(), s.workspace.clone()))
                };
                let expired = now_ms() - touched_at >= CACHE_LIFETIME_MS || now_ms() - ended_at > KEEP_ALIVE_FOR_MS;
                let Some((history, workspace)) = waiting(&weak).filter(|_| !expired) else { return };
                let Ok(Some(token)) = engine.deps.get_access_token().await else { return };
                let started_at = now_ms();
                match ping_prompt_cache(&engine, &spec, &history, Some(offered()), &token, workspace.as_deref()).await {
                    Ok((input, cache_read, cache_write)) => {
                        touched_at = started_at;
                        pings += 1;
                        println!("[native] keepalive: session_key={session_key} ping={pings} input={input} cache_read={cache_read} cache_write={cache_write}");
                    }
                    Err(e) => {
                        eprintln!("[native] keepalive failed for {session_key}: {e}");
                        return;
                    }
                }
            }
        });
    }

    fn turn_model(&self, session_model: Option<&str>, settings: &facts::Settings) -> String {
        let access = self.inner.agent.access;
        let asked = session_model
            .map(str::to_string)
            .or_else(|| settings.model())
            .or_else(|| self.inner.model.clone())
            .unwrap_or_else(|| access.catalog.newest_claude_id("sonnet"));
        access.catalog.served_model_id(topics_server_tasks::pure::task_coding_models::native_model_id(&asked), None, None)
    }

    /// `true` while a turn of this session runs.
    pub fn turn_alive(&self, session_key: &str) -> bool {
        self.sessions().get(session_key).is_some_and(|s| s.turn.is_some())
    }
}

struct TopicsTurn {
    profile: Option<String>,
}

/// A handle that does not keep a replaced provider alive.
#[derive(Clone)]
pub struct WeakProvider(Weak<Inner>);

impl WeakProvider {
    pub fn upgrade(&self) -> Option<NativeProvider> {
        self.0.upgrade().map(|inner| NativeProvider { inner })
    }
}

/// The agents of the channel engine, for the filter and the compaction ceiling.
fn registry_agents() -> Vec<topics_server_prompt::agents::AgentRecord> {
    let channels = std::env::var("JARVIS_CHANNELS_HOME").ok().filter(|v| !v.trim().is_empty());
    let home = topics_server_core::dirs::home();
    let registry = topics_server_prompt::agents::registry_home(channels.as_deref().map(str::trim), &home);
    let expand = |p: &str| match p.strip_prefix('~').filter(|r| r.is_empty() || r.starts_with('/')) {
        Some(rest) => format!("{}{rest}", home.to_string_lossy()),
        None => p.to_string(),
    };
    topics_server_prompt::agents::read_agents(&registry, expand).unwrap_or_default()
}

fn global_coordinator(agent: &NativeAgent, session_key: &str) -> bool {
    let key = session_key.to_string();
    facts::read(&agent.db, |c| Ok(topics_server_chat::checks::global_orchestrator_session::is_global_orchestrator_session(c, &key))).unwrap_or(false)
}

#[async_trait]
impl contract::Provider for NativeProvider {
    fn name(&self) -> &str {
        "topics"
    }
    fn capabilities(&self) -> &[contract::Capability] {
        use contract::Capability::*;
        &[Streaming, CodingTasks, Tools, Thinking, Sessions, Abort, ToolPhases, History]
    }
    fn context_strategy(&self) -> Option<contract::ContextStrategy> {
        Some(contract::ContextStrategy::InlineSystem)
    }
    fn connected(&self) -> bool {
        !self.inner.stopped.load(Ordering::Relaxed) && self.inner.agent.access.auth.has_credentials()
    }

    fn start(&self) {
        self.inner.stopped.store(false, Ordering::Relaxed);
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        self.inner.agent.warm_up_fleet();
        if self.inner.sweeping.swap(true, Ordering::Relaxed) {
            return;
        }
        let weak = Arc::downgrade(&self.inner);
        runtime.spawn(async move {
            loop {
                tokio::time::sleep(SESSION_SWEEP).await;
                let Some(inner) = weak.upgrade() else { return };
                if inner.stopped.load(Ordering::Relaxed) {
                    inner.sweeping.store(false, Ordering::Relaxed);
                    return;
                }
                NativeProvider { inner }.sweep();
            }
        });
    }

    async fn stop(&self) {
        self.inner.stopped.store(true, Ordering::Relaxed);
        {
            let mut sessions = self.sessions();
            for s in sessions.values() {
                if let Some((signal, _)) = &s.turn {
                    signal.abort(Some(StopCause::ServerShutdown));
                }
            }
            sessions.clear();
        }
        // The stdio MCP servers are children of this process.
        self.inner.agent.fleet.close();
    }

    async fn send_chat(&self, session_key: &str, message: &str, handler: Handler, options: contract::SendOptions) -> Result<contract::SendOutcome, ProviderError> {
        let not_sent = contract::SendOutcome { run_id: None, not_sent: Some(true) };
        if global_coordinator(&self.inner.agent, session_key) {
            handler.event(StreamEvent::Error { error: "the global coordinator is Codex-only; reopen it from the Kanban".into() });
            return Ok(Default::default());
        }
        // Every turn: a checkout removed while the session lives is made again, or the turn fails.
        let isolated = crate::guard::ensure_isolated_workspace(
            self.bound_workspace(session_key).as_deref(),
            session_key,
            self.production_root().as_deref(),
            None,
            &self.inner.agent.checkouts(),
        )
        .await;
        if let Err(error) = isolated {
            handler.event(StreamEvent::Error { error });
            return Ok(Default::default());
        }
        let (done, watch) = watch::channel(());
        let abort = AbortSignal::default();
        loop {
            self.ensure_session(session_key);
            self.supersede(session_key).await;
            if self.inner.stopped.load(Ordering::Relaxed) {
                say_aborted(&handler, StopCause::ServerShutdown);
                return Ok(not_sent);
            }
            // The check and the claim are one step under the lock.
            let mut sessions = self.sessions();
            let Some(session) = sessions.get_mut(session_key) else { continue };
            if session.turn.is_some() {
                continue;
            }
            if let Some(history) = options.history.as_ref().filter(|h| !h.is_empty()) {
                session.history = history
                    .iter()
                    .map(|m| AgentMessage {
                        role: if m.role == contract::ChatRole::Assistant { ChatRole::Assistant } else { ChatRole::User },
                        content: Content::Text(m.content.clone()),
                    })
                    .collect();
            }
            append_user(&mut session.history, message);
            repair::prune_dangling_tool_uses(&mut session.history);
            session.turn = Some((abort.clone(), watch));
            session.keep_alive_chain += 1;
            if let Some(model) = options.model.as_ref().filter(|m| !m.is_empty()) {
                session.model = Some(model.clone());
            }
            break;
        }
        // On its own task: a caller that stops waiting does not cut the turn.
        let (provider, key) = (self.clone(), session_key.to_string());
        let turn = tokio::spawn(async move {
            let _done = done;
            provider.drive(key, handler, options, abort).await;
        });
        if let Err(error) = turn.await {
            // A turn that died keeps no claim on its session.
            if let Some(s) = self.sessions().get_mut(session_key) {
                s.turn = None;
            }
            return Err(ProviderError(format!("the turn stopped: {error}")));
        }
        Ok(Default::default())
    }

    async fn abort(&self, session_key: &str, _run_id: Option<&str>, reason: contract::AbortReason) -> Result<(), ProviderError> {
        use contract::AbortReason as R;
        let cause = match reason {
            R::User => StopCause::User,
            R::Watchdog => StopCause::Watchdog,
            R::ServerShutdown => StopCause::ServerShutdown,
            R::Stall => StopCause::Stall,
            R::Superseded => StopCause::Superseded,
            R::WallClock => StopCause::WallClock,
        };
        if let Some((signal, _)) = self.sessions().get(session_key).and_then(|s| s.turn.as_ref()) {
            signal.abort(Some(cause));
        }
        Ok(())
    }

    /// A completion out of the session: titles, digests. No tool is offered.
    async fn complete(&self, messages: Vec<contract::ChatMessage>, options: contract::CompletionOptions) -> Result<contract::CompletionResult, ProviderError> {
        let mut history: Vec<AgentMessage> = messages
            .into_iter()
            .map(|m| AgentMessage { role: if m.role == contract::ChatRole::Assistant { ChatRole::Assistant } else { ChatRole::User }, content: Content::Text(m.content) })
            .collect();
        let model = self.completion_model(&options).unwrap_or_default();
        // Each round priced on its own; `None` as soon as one cannot be.
        let priced = Arc::new(Mutex::new(Some(0.0f64)));
        let signal = options.timeout_ms.filter(|ms| *ms > 0).map(|ms| {
            let signal = AbortSignal::default();
            let timer = signal.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(ms)).await;
                timer.abort(None);
            });
            signal
        });
        let (sum, priced_model) = (priced.clone(), model.clone());
        let turn = AgentTurnOptions {
            model: model.clone(),
            effort: options.reasoning_effort.clone(),
            signal,
            tools: Some(Arc::new(Vec::new)),
            // Nothing is offered, so nothing runs, whatever the answer asks.
            allow_tool: Some(Arc::new(|_: &str| false)),
            autonomy: Some(AutonomyLevel::Ask),
            one_shot: true,
            tool_context: ToolContext { workspace: self.inner.default_workspace.clone().unwrap_or_default(), ..ToolContext::default() },
            on_round_usage: Some(Arc::new(move |u: RoundUsage| {
                let usd = price(Some(&priced_model), &turn_usage(u));
                let mut total = crate::lock(&sum);
                *total = total.zip(usd).map(|(a, b)| a + b);
            })),
            ..AgentTurnOptions::default()
        };
        let engine = self.engine(ScopeFacts::default());
        let heard = Arc::new(Heard::default());
        let mut calibration = Calibration::default();
        let out = run_agent_turn(&engine, turn, &mut history, &mut calibration, None, heard.clone()).await.map_err(|e| ProviderError(e.message().to_string()))?;
        let u = out.usage;
        let content = if out.text.is_empty() { crate::lock(&heard.0).clone() } else { out.text };
        let cost_usd = *crate::lock(&priced);
        Ok(contract::CompletionResult {
            content,
            usage: Some(contract::CompletionUsage {
                prompt_tokens: (u.input + u.cache_read + u.cache_write) as f64,
                completion_tokens: u.output as f64,
                cache_read_tokens: Some(u.cache_read as f64),
                cache_creation_tokens: Some(u.cache_write as f64),
                cache_creation_1h_tokens: Some(u.cache_write_1h as f64),
                model: Some(model),
                cost_usd,
            }),
            error: (out.turn_end.end == TurnEnd::Error).then(|| out.turn_end.detail.unwrap_or_else(|| "error".into())),
        })
    }

    fn is_turn_process_alive(&self, session_key: &str) -> Option<bool> {
        Some(self.turn_alive(session_key))
    }
    fn owns_session(&self, session_key: &str) -> Option<bool> {
        Some(self.sessions().contains_key(session_key))
    }
    async fn reset_session(&self, session_key: &str) -> Result<(), ProviderError> {
        self.sessions().remove(session_key);
        Ok(())
    }
    fn context_epoch(&self, session_key: &str) -> Option<u64> {
        let built = crate::lock(&self.inner.epochs).get(session_key).copied().unwrap_or(0);
        match self.sessions().get_mut(session_key) {
            Some(live) => {
                live.last_used_at = now_ms();
                Some(built)
            }
            None => Some(built + 1),
        }
    }

    fn completion_model(&self, options: &contract::CompletionOptions) -> Option<String> {
        let asked = options.model.clone().or_else(|| contract::Provider::default_model(self))?;
        Some(self.inner.agent.access.catalog.served_model_id(topics_server_tasks::pure::task_coding_models::native_model_id(&asked), None, None))
    }
    fn default_model(&self) -> Option<String> {
        let settings = facts::settings(&self.inner.agent.db);
        Some(settings.model().or_else(|| self.inner.model.clone()).unwrap_or_else(|| self.inner.agent.access.catalog.newest_claude_id("sonnet")))
    }
    async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
        let catalog = &self.inner.agent.access.catalog;
        let live = catalog.live_model_ids().await;
        Some(Ok(catalog.native_catalog(Some(&live))))
    }
    fn model_context_windows(&self) -> std::collections::BTreeMap<String, f64> {
        let catalog = &self.inner.agent.access.catalog;
        catalog.declared_windows(&catalog.native_catalog(None), &catalog.cached_live_models()).into_iter().collect()
    }
    async fn diagnose(&self) -> Option<contract::Diagnostic> {
        let auth = &self.inner.agent.access.auth;
        let present = auth.read_credentials_off_loop().await.is_some();
        // allow-italian: the labels the settings screen shows.
        let requirement = contract::Requirement {
            key: "claude-oauth".into(),
            label: "Credenziali Claude".into(), // allow-italian: settings screen
            present,
            hint: (!present).then(|| "Nessun login trovato. Esegui `claude` e fai /login una volta: il runtime legge quel file.".into()), // allow-italian: settings screen
        };
        let (status, last_error) = if !present {
            (contract::ProviderStatus::Unavailable, Some("nessuna credenziale".to_string())) // allow-italian: settings screen
        } else {
            match auth.access_token().await {
                Ok(Some(_)) => (contract::ProviderStatus::Ready, auth.unsaved_credentials_error()),
                Ok(None) => (contract::ProviderStatus::Unavailable, Some("token non rinnovabile: rifai /login con la CLI".into())), // allow-italian: settings screen
                Err(e) => (contract::ProviderStatus::Unavailable, Some(e.to_string())),
            }
        };
        Some(contract::Diagnostic {
            name: "topics".into(),
            status,
            is_default: None,
            binary_path: None,
            version: None,
            models_count: None,
            requirements: vec![requirement],
            last_error,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_callbacks_of_the_loop_become_events_of_the_contract() {
        let done = json!({"result":"ok","turnEnd":{"end":"end_turn"},"usage":{"inputTokens":3}});
        let Some(StreamEvent::Done { message: Some(message) }) = event_of("onDone", &[done]) else { panic!("no done") };
        assert_eq!(message.result.as_deref(), Some("ok"));
        let Some(StreamEvent::ToolResult { is_error, .. }) = event_of("onToolResult", &[json!("t1"), json!("no"), json!(true)]) else { panic!() };
        assert_eq!(is_error, Some(true));
        for (name, args) in [
            ("onRetry", vec![json!({"attempt":1,"maxAttempts":2,"delayMs":5,"reason":"r"})]),
            ("onCompaction", vec![json!({"trigger":"auto","preTokens":9,"postTokens":1})]),
            ("onUserInputRequired", vec![json!("t"), json!("ask_user_question"), json!({"kind":"raw","rawInput":{}})]),
        ] {
            assert!(event_of(name, &args).is_some(), "{name}");
        }
    }

    #[test]
    fn a_waiting_user_row_takes_the_new_message_in() {
        let mut history = vec![AgentMessage { role: ChatRole::User, content: Content::Text("a".into()) }];
        append_user(&mut history, "b");
        assert_eq!(history, [AgentMessage { role: ChatRole::User, content: Content::Text("a\n\nb".into()) }]);
    }
}
