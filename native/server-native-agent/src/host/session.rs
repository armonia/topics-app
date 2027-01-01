//! `ports::SessionHost`: what the provider asks of the rest of the server.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};
use topics_server_agents_around::agents::delegation_policy as delegation;
use topics_server_claude_code::api::{Error, Task};
use topics_server_claude_code::ports::provider::Credentials;
use topics_server_chat::api::{StrayAnswer, SteerItem, TurnSteer};
use topics_server_chat::checks::global_orchestrator_session as orchestrator;
use topics_server_chat::checks::topics_agent_prompt as prompt;
use topics_server_core::rusqlite::Connection;
use topics_server_chat::checks::permission_policy;
use topics_server_providers::core::turn_end::TURN_ENDS;
use topics_server_providers::registry::small::{TurnUsage, NATIVE_USAGE};

use super::engine::Ids;
use super::{facts, NativeAgent};
use crate::ports::{AgentTurnProfile, HostFacts, SessionHost, SteerTarget, SubagentPolicy};
use crate::tools::deps::RoundUsage;

pub struct Sessions(pub Arc<NativeAgent>);

struct Prices;

impl topics_server_providers::registry::ports::Pricing for Prices {
    fn api_call_cost_usd(&self, model: Option<&str>, turn: &TurnUsage) -> Option<f64> {
        let call = json!({ "input": turn.input, "output": turn.output, "cacheRead": turn.cache_read, "cacheWrite": turn.cache_write, "cacheWrite1h": turn.cache_write_1h });
        topics_server_metering::money::pricing::api_call_cost_usd(model, &call)
    }
    fn output_rates(&self, _: &str) -> Option<(f64, Option<f64>)> {
        None
    }
}

fn turn_usage(u: RoundUsage) -> TurnUsage {
    TurnUsage { input: u.input, output: u.output, cache_read: u.cache_read, cache_write: u.cache_write, cache_write_1h: u.cache_write_1h }
}

/// The facts `host-guards.ts` sends to the turn host.
pub struct Facts(pub Arc<NativeAgent>);

impl HostFacts for Facts {
    fn production_root(&self) -> Option<String> {
        self.0.production_root()
    }
    fn worktree_root(&self) -> String {
        facts::worktree_root(&self.0.db)
    }
    fn deletable_folders_setting(&self) -> Option<String> {
        facts::settings(&self.0.db).deletable_folders
    }
    fn app_data_dir(&self) -> String {
        topics_server_core::dirs::app_data_dir().to_string_lossy().into_owned()
    }
}

fn steer_items(items: &Value) -> Vec<SteerItem> {
    items
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|i| Some(SteerItem { id: i["id"].as_str()?.into(), text: i["text"].as_str().unwrap_or("").into(), meta: i["meta"].clone() }))
        .collect()
}

/// One turn's target in the chat route's queue; inert when the route is not wired.
struct Target(Option<(TurnSteer, topics_server_chat::api::SteerTarget)>);

impl SteerTarget for Target {
    fn forward_to(&self, forward: Box<dyn Fn(Value) + Send + Sync>) {
        if let Some((steer, target)) = &self.0 {
            let forward = Arc::new(forward);
            steer.forward_to(
                target,
                Arc::new(move |item: SteerItem| {
                    let forward = forward.clone();
                    Box::new(move || forward(json!({ "id": item.id, "text": item.text, "meta": item.meta })))
                }),
            );
        }
    }
    fn close(&self, stopped_by_person: bool, journal_lost: bool) {
        if let Some((steer, target)) = &self.0 {
            steer.close(target, stopped_by_person, journal_lost);
        }
    }
}

impl Sessions {
    fn read<T>(&self, query: impl FnOnce(&Connection) -> T) -> Result<T, String> {
        self.0.db.read_blocking(|c| Ok(query(c))).map_err(|e| e.to_string())
    }
}

#[async_trait]
impl SessionHost for Sessions {
    fn newest_sonnet(&self) -> String {
        self.0.access.catalog.newest_claude_id("sonnet")
    }
    fn language_directive(&self) -> String {
        prompt::language_directive(facts::settings(&self.0.db).language()).to_string()
    }
    fn language_reminder(&self) -> String {
        prompt::language_reminder(facts::settings(&self.0.db).language())
    }
    fn delegation_policy(&self) -> String {
        delegation::delegation_policy().to_string()
    }
    fn delegation_state(&self, from: Option<&Value>) -> Value {
        let from = from.and_then(|v| serde_json::from_value(v.clone()).ok());
        serde_json::to_value(delegation::DelegationTracker::new(delegation::DELEGATION_NUDGE, from).state()).unwrap_or(Value::Null)
    }
    fn resolve_claude_effort(&self, topic_effort: Option<&str>) -> Option<String> {
        facts::settings(&self.0.db).effort(topic_effort)
    }
    fn resolve_claude_model(&self) -> Option<String> {
        facts::settings(&self.0.db).model()
    }
    fn turn_max_tokens(&self) -> u64 {
        facts::settings(&self.0.db).max_tokens()
    }
    fn native_model_id(&self, model: &str) -> String {
        topics_server_tasks::pure::task_coding_models::native_model_id(model).to_string()
    }

    fn topic_workspace(&self, session_key: &str) -> Option<String> {
        facts::topic_workspace(&self.0.db, session_key)
    }
    fn session_workspace(&self, bound: Option<&str>, session_key: &str) -> Option<String> {
        crate::guard::session_workspace(bound, session_key, self.0.production_root().as_deref(), None, &self.0.checkouts())
    }
    async fn ensure_isolated_workspace(&self, bound: Option<&str>, session_key: &str) -> Result<(), String> {
        crate::guard::ensure_isolated_workspace(bound, session_key, self.0.production_root().as_deref(), None, &self.0.checkouts()).await.map(|_| ())
    }
    fn host_guards(&self) -> Value {
        serde_json::to_value(crate::guard::host_guards(&Facts(self.0.clone()))).unwrap_or(Value::Null)
    }
    fn level_for(&self, raw: Option<&str>) -> String {
        serde_json::to_value(crate::guard::level_for(raw)).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_else(|| "auto-apply".into())
    }

    fn is_global_orchestrator_session(&self, session_key: &str) -> Result<bool, String> {
        self.read(|c| orchestrator::is_global_orchestrator_session(c, session_key))
    }
    fn is_eligible_global_orchestrator_session(&self, session_key: &str) -> Result<bool, String> {
        self.read(|c| orchestrator::is_eligible_global_orchestrator_session(c, session_key))
    }
    fn issue_session_token_file(&self, topics_home: &str, session_key: &str) -> Result<(), String> {
        topics_server_metering::machine::session_token::issue_session_token_file(std::path::Path::new(topics_home), session_key).map_err(|e| e.to_string())
    }

    fn agent_turn(&self, workspace: Option<&str>, fleet_allowed: bool, global_orchestrator: bool, continuation: bool) -> AgentTurnProfile {
        let ceilings = if global_orchestrator { Default::default() } else { facts::compaction_ceilings() };
        let wanted = fleet_allowed || (!continuation && !ceilings.is_empty());
        let agents = if !global_orchestrator && wanted { registry_agents() } else { Vec::new() };
        let compact_at_tokens = if continuation {
            None
        } else {
            topics_server_prompt::agents::resolve_agent_id_for_workspace(workspace, &agents).and_then(|id| ceilings.get(id).copied())
        };
        let workspace = workspace.map(str::to_string);
        let turn_agents = if fleet_allowed { agents } else { Vec::new() };
        AgentTurnProfile {
            compact_at_tokens,
            filter: Arc::new(move |status, specs| {
                let fleet: Vec<topics_server_prompt::agents::FleetServer> = serde_json::from_value(status["servers"].clone()).unwrap_or_default();
                let filters = facts::agent_tools().filters;
                topics_server_prompt::agents::turn_tool_specs_for(workspace.as_deref(), &turn_agents, &filters, &fleet, specs, |t| &t.name)
            }),
        }
    }
    fn subagent_policy(&self, session_key: &str) -> Option<SubagentPolicy> {
        let found = facts::tool_policy(&self.0.db, session_key)?;
        Some(SubagentPolicy { allowed: found.allowed.map(|a| a.into_iter().collect()), no_delegation: found.no_delegation })
    }
    fn is_limited_chat(&self, session_key: &str) -> bool {
        facts::is_limited_chat(&self.0.db, session_key)
    }
    fn topic_model(&self, session_key: &str) -> Option<String> {
        facts::topic_row(&self.0.db, session_key)?.model.filter(|m| !m.is_empty())
    }
    fn tool_allowed_by_policy(&self, policy: &SubagentPolicy, name: &str) -> bool {
        let policy = facts::ToolPolicy { allowed: policy.allowed.as_ref().map(|a| a.iter().cloned().collect()), no_delegation: policy.no_delegation };
        policy.allows(name)
    }

    fn provider_hold(&self) -> Value {
        serde_json::to_value(self.0.holds.current(topics_server_core::js::now_ms())).unwrap_or(Value::Null)
    }
    fn open_steer_target(&self, session_key: &str) -> Arc<dyn SteerTarget> {
        Arc::new(Target(self.0.services.steer().map(|s| {
            let target = s.open(session_key);
            (s, target)
        })))
    }
    fn steer_taken(&self, session_key: &str, items: &Value) {
        if let Some(steer) = self.0.services.steer() {
            steer.taken(session_key, &steer_items(items));
        }
    }
    fn steer_left_by_host(&self, session_key: &str, items: &Value, stopped_by_person: bool) {
        if let Some(steer) = self.0.services.steer() {
            steer.left_by_host(session_key, &steer_items(items), stopped_by_person);
        }
    }
    fn record_turn_usage(&self, session_key: &str, usage: RoundUsage, model: &str) {
        NATIVE_USAGE.record(session_key, turn_usage(usage), Some(model), &Prices);
    }
    fn policy_autonomy(&self, session_key: &str) -> Option<String> {
        self.0.db.read_blocking(|c| {
            Ok(permission_policy::has_policy_columns(c)
                .then(|| permission_policy::session_row(c, session_key))
                .flatten()
                .map(|(_, policy, project)| {
                    let effective = permission_policy::effective_policy_for_topic(c, policy.as_deref(), project.as_deref());
                    permission_policy::legacy_autonomy_for_policy(effective).to_string()
                }))
        })
        .ok()
        .flatten()
    }
    fn record_turn_end(&self, session_key: &str, info: Value) {
        match serde_json::from_value(info) {
            Ok(info) => TURN_ENDS.record_end(session_key, info),
            Err(e) => eprintln!("[native] {session_key}: the end of the turn cannot be read: {e}"),
        }
    }
    fn record_turn_end_unless_deposited(&self, session_key: &str, info: Value) {
        match serde_json::from_value(info) {
            Ok(info) => TURN_ENDS.record_unless_deposited(session_key, info),
            Err(e) => eprintln!("[native] {session_key}: the end of the turn cannot be read: {e}"),
        }
    }
    fn api_call_cost_usd(&self, model: &str, usage: RoundUsage) -> Option<f64> {
        use topics_server_providers::registry::ports::Pricing;
        Prices.api_call_cost_usd(Some(model), &turn_usage(usage))
    }
    fn final_text_of_history(&self, history: Option<&[Value]>) -> Option<String> {
        topics_server_chat::turn::stray_turn_answer::final_text_of_history(&Value::Array(history?.to_vec()))
    }
    fn deliver_stray_answer(&self, session_key: &str, text: &str, started_at: Option<i64>) {
        match self.0.services.stray_answers() {
            Some(sink) => sink.deliver(&StrayAnswer { session_key: session_key.into(), text: text.into(), started_at }),
            None => eprintln!("[native] {session_key}: not wired: server-chat::StrayAnswers, the answer of the turn nobody followed stays off its row"),
        }
    }
    fn dead_store_is_open_rows_turn(&self, end_offset: u64, created_at: Option<i64>, row_since: Option<i64>) -> bool {
        let f = |v: Option<i64>| v.map(|v| v as f64);
        topics_server_chat::resume::boot_native_turns::dead_store_is_open_rows_turn(end_offset as f64, f(created_at), f(row_since))
    }
    fn detect_user_input_request(&self, name: &str, input: &Value) -> Option<Value> {
        let schema = topics_server_providers::openai::ask_user::detect_user_input_request(name, input, &Ids)?;
        serde_json::to_value(schema).ok()
    }
    fn ai_bridge_enabled(&self) -> bool {
        std::env::var("TOPICS_AI_BRIDGE").map_or(true, |v| v != "0")
    }
    fn quiet_skip(&self, what: &str) -> bool {
        let skip = super::quiet(what);
        if skip {
            println!("[quiet] {what}: off (TOPICS_QUIET=1)");
        }
        skip
    }
    fn claude_subscription(&self) -> Value {
        let plan = self.0.subscription.read(&Login(self.0.clone()));
        serde_json::to_value(plan).unwrap_or(Value::Null)
    }
    async fn refresh_claude_subscription(&self) {
        self.0.subscription.refresh(&Login(self.0.clone())).await;
    }
}

/// The credential the engine signs in with, for the two labels of the plan.
struct Login(Arc<NativeAgent>);

impl Credentials for Login {
    fn read_files(&self) -> Result<Option<Value>, Error> {
        Ok(self.0.access.auth.read_credentials(false).map(|s| s.creds.to_json()))
    }
    fn read(&self) -> Task<'_, Result<Option<Value>, Error>> {
        Box::pin(async move { Ok(self.0.access.auth.read_credentials_off_loop().await.map(|s| s.creds.to_json())) })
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
