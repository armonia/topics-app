//! Drives the session group from `parity-session.test.ts`. One JSON command per
//! line on stdin, answered by `{"done":..,"id":..}`. While it runs, the driver
//! asks the test for every function outside the group (`{"call":..}` answered
//! by `{"ret":..}`). Turns run in the real turn host, under a broker of its own.

#[path = "../../tests/support/process_broker.rs"]
mod broker;

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use base64::Engine as _;
use serde_json::{json, Value};
use topics_server_native_agent::access::{Access, AccessPorts, Env};
use topics_server_native_agent::api::{StopCause, StreamHandler, ToolSpec};
use topics_server_native_agent::engine::deps::ImageNotes;
use topics_server_native_agent::ports::*;
use topics_server_native_agent::session::detached::{detached_turn_end, host_pool, process_env, DetachedTurnResult, HostLog};
use topics_server_native_agent::session::host_binary::{self, probe_turn_host, turn_host_binary, Lookup, TurnHost};
use topics_server_native_agent::session::journal::JournalReader;
use topics_server_native_agent::session::provider::{
    compact_session_now, native_system_prompt, CompleteOptions, Fleet, ProviderDeps, SendOptions, SystemPromptArgs,
};
use topics_server_native_agent::session::{Detached, NativeProvider, ProviderConfig};
use topics_server_native_agent::tools::deps::RoundUsage;
use topics_server_native_agent::tools::topics::TopicsArgs;
use topics_server_native_agent::wiring::{tool_deps, GuardPorts, ToolPorts};

fn say(line: &Value) {
    let mut out = std::io::stdout().lock();
    // A closed pipe ends the driver at the next read.
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}

static ANSWERS: OnceLock<Mutex<Receiver<Value>>> = OnceLock::new();

/// One outstanding question at a time; the stdin thread delivers the answer.
fn call(name: &str, args: Value) -> Value {
    let Some(answers) = ANSWERS.get() else { return Value::Null };
    let answers = answers.lock().unwrap_or_else(PoisonError::into_inner);
    say(&json!({ "call": name, "args": args }));
    answers.recv().map(|mut v| v["ret"].take()).unwrap_or(Value::Null)
}

fn text(v: &Value) -> Option<String> {
    v.as_str().map(str::to_owned)
}

struct Events;

impl StreamHandler for Events {
    fn event(&self, event: &str, args: Vec<Value>) {
        say(&json!({ "event": event, "args": args }));
    }
}

struct Outside;

impl ProcessTree for Outside {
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

impl HostFacts for Outside {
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

impl ProtectedRoots for Outside {
    fn is_protected_root(&self, _: &str, _: &str, _: &str) -> bool {
        false
    }
}

impl ClaudeModels for Outside {
    fn parse(&self, id: &str) -> Option<(String, u32)> {
        let v = call("parseModel", json!([id]));
        Some((text(&v["family"])?, v["version"].as_u64()? as u32))
    }
    fn newest_tested(&self, family: &str) -> Option<String> {
        text(&call("newestTested", json!([family])))
    }
}

impl AtomicFiles for Outside {
    fn write(&self, path: &Path, data: &[u8], _mode: u32) -> std::io::Result<()> {
        std::fs::write(path, data)
    }
}

#[async_trait::async_trait]
impl SecurityCli for Outside {
    fn run_sync(&self, _: &[String]) -> SecurityOutput {
        SecurityOutput::default()
    }
    fn run_sync_with_input(&self, _: &[String], _: &str) -> SecurityOutput {
        SecurityOutput::default()
    }
    async fn run(&self, _: &[String]) -> SecurityOutput {
        SecurityOutput::default()
    }
}

impl ProviderHolds for Outside {
    fn provider_hold(&self, _: i64) -> Option<HoldView> {
        None
    }
    fn set_provider_hold(&self, _: f64, _: &str, _: &str, _: i64) {}
    fn clear_provider_hold(&self) {}
    fn record_plan_usage(&self, _: &Value, _: i64) {}
}

impl ProviderMemo for Outside {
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

impl ServerAddress for Outside {
    fn base_url(&self) -> String {
        text(&call("baseUrl", json!([]))).unwrap_or_default()
    }
    fn topics_home(&self) -> String {
        text(&call("topicsHome", json!([]))).unwrap_or_default()
    }
}

#[async_trait::async_trait]
impl TopicsHandlers for Outside {
    fn tools_for_profile(&self, profile: Option<&str>, cwd: Option<&str>) -> Vec<ToolSpec> {
        serde_json::from_value(call("toolsForProfile", json!([profile, cwd]))).unwrap_or_default()
    }
    fn tool_names(&self) -> Vec<String> {
        serde_json::from_value(call("toolNames", json!([]))).unwrap_or_default()
    }
    fn is_allowed_for_profile(&self, _: Option<&str>, _: &str) -> bool {
        false
    }
    async fn call(&self, _: &str, _: TopicsArgs, _: &serde_json::Map<String, Value>) -> Result<String, String> {
        Err("not in this test".into())
    }
}

#[async_trait::async_trait]
impl HeavySlots for Outside {
    async fn acquire(&self, _: &str, _: Option<topics_server_native_agent::api::AbortSignal>) -> Option<Box<dyn HeavyLease>> {
        None
    }
}

impl CommandRegistry for Outside {
    fn register(&self, _: NativeCommand) -> Box<dyn FnOnce() + Send> {
        Box::new(|| {})
    }
}

impl EngineHost for Outside {
    fn thinking_config(&self, _: &str, _: Option<&str>) -> ThinkingConfig {
        ThinkingConfig::default()
    }
    fn model_max_output_tokens(&self, _: &str) -> u64 {
        0
    }
    fn apply_prompt_cache(&self, _: &mut Value, _: bool) {}
    fn context_window_for(&self, _: &str) -> Option<u64> {
        None
    }
    fn image_size(&self, _: &[u8]) -> Option<(u64, u64)> {
        None
    }
    fn redact_secrets(&self, t: &str) -> String {
        text(&call("redactSecrets", json!([t]))).unwrap_or_default()
    }
    fn redact_deep(&self, value: Value) -> Value {
        call("redactDeep", json!([value]))
    }
    fn tool_call_result_text(&self, c: &Value) -> Option<String> {
        text(&call("toolCallResultText", json!([c])))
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

impl ImageNotes for Outside {
    fn image_size(&self, _: &[u8]) -> Option<(u64, u64)> {
        None
    }
    fn image_caption_path(&self, _: &str) -> Option<String> {
        None
    }
}

impl ThreadStore for Outside {
    fn load_active_thread(&self, key: &str) -> Result<Vec<Value>, String> {
        serde_json::from_value(call("loadActiveThread", json!([key]))).map_err(|e| e.to_string())
    }
}

#[async_trait::async_trait]
impl Fleet for Outside {
    async fn ensure(&self) {}
    fn tool_specs(&self) -> Vec<ToolSpec> {
        serde_json::from_value(call("mcpToolSpecs", json!([]))).unwrap_or_default()
    }
    fn status(&self) -> Value {
        json!({})
    }
    fn close(&self) {}
}

struct Steer(String);

impl SteerTarget for Steer {
    fn forward_to(&self, _: Box<dyn Fn(Value) + Send + Sync>) {
        say(&json!({ "note": "steerForward", "key": self.0 }));
    }
    fn close(&self, stopped_by_person: bool, journal_lost: bool) {
        call("steerClose", json!([self.0, stopped_by_person, journal_lost]));
    }
}

fn usage_json(u: RoundUsage) -> Value {
    serde_json::to_value(u).unwrap_or_default()
}

/// The database of `init`, for what the server host reads from it itself.
static DB: OnceLock<topics_server_core::Db> = OnceLock::new();

#[async_trait::async_trait]
impl SessionHost for Outside {
    /// As the server host answers it (`host/session.rs`).
    fn policy_autonomy(&self, key: &str) -> Option<String> {
        use topics_server_chat::checks::permission_policy;
        let read = DB.get()?.read_blocking(|c| {
            Ok(permission_policy::has_policy_columns(c).then(|| permission_policy::session_row(c, key)).flatten().map(|(_, policy, project)| {
                let effective = permission_policy::effective_policy_for_topic(c, policy.as_deref(), project.as_deref());
                permission_policy::legacy_autonomy_for_policy(effective).to_string()
            }))
        });
        read.ok().flatten()
    }

    fn newest_sonnet(&self) -> String {
        text(&call("newestTested", json!(["sonnet"]))).unwrap_or_default()
    }
    fn language_directive(&self) -> String {
        text(&call("languageDirective", json!([]))).unwrap_or_default()
    }
    fn language_reminder(&self) -> String {
        text(&call("languageReminder", json!([]))).unwrap_or_default()
    }
    fn delegation_policy(&self) -> String {
        text(&call("delegationPolicy", json!([]))).unwrap_or_default()
    }
    fn delegation_state(&self, from: Option<&Value>) -> Value {
        call("delegationState", json!([from]))
    }
    fn resolve_claude_effort(&self, topic: Option<&str>) -> Option<String> {
        text(&call("resolveEffort", json!([topic])))
    }
    fn resolve_claude_model(&self) -> Option<String> {
        text(&call("resolveModel", json!([])))
    }
    fn turn_max_tokens(&self) -> u64 {
        call("turnMaxTokens", json!([])).as_u64().unwrap_or(0)
    }
    fn native_model_id(&self, model: &str) -> String {
        text(&call("nativeModelId", json!([model]))).unwrap_or_default()
    }
    fn topic_workspace(&self, key: &str) -> Option<String> {
        text(&call("topicWorkspace", json!([key])))
    }
    fn session_workspace(&self, bound: Option<&str>, key: &str) -> Option<String> {
        text(&call("sessionWorkspace", json!([bound, key])))
    }
    async fn ensure_isolated_workspace(&self, bound: Option<&str>, key: &str) -> Result<(), String> {
        text(&call("ensureWorkspace", json!([bound, key]))).map_or(Ok(()), Err)
    }
    fn host_guards(&self) -> Value {
        call("hostGuards", json!([]))
    }
    fn level_for(&self, raw: Option<&str>) -> String {
        text(&call("levelFor", json!([raw]))).unwrap_or_default()
    }
    fn is_global_orchestrator_session(&self, key: &str) -> Result<bool, String> {
        Ok(call("isGlobal", json!([key])) == true)
    }
    fn is_eligible_global_orchestrator_session(&self, key: &str) -> Result<bool, String> {
        Ok(call("isEligible", json!([key])) == true)
    }
    fn issue_session_token_file(&self, home: &str, key: &str) -> Result<(), String> {
        call("issueToken", json!([home, key]));
        Ok(())
    }
    fn agent_turn(&self, workspace: Option<&str>, _fleet: bool, _global: bool, continuation: bool) -> AgentTurnProfile {
        let ceiling = call("compactAt", json!([workspace, continuation])).as_f64();
        AgentTurnProfile { compact_at_tokens: ceiling, filter: Arc::new(|_, specs| specs) }
    }
    fn subagent_policy(&self, key: &str) -> Option<SubagentPolicy> {
        let v = call("subagentPolicy", json!([key]));
        v.is_object().then(|| SubagentPolicy {
            allowed: serde_json::from_value(v["allowed"].clone()).ok(),
            no_delegation: v["noDelegation"] == true,
        })
    }
    fn tool_allowed_by_policy(&self, policy: &SubagentPolicy, name: &str) -> bool {
        call("toolAllowed", json!([{ "allowed": policy.allowed, "noDelegation": policy.no_delegation }, name])) == true
    }
    fn provider_hold(&self) -> Value {
        call("providerHold", json!([]))
    }
    fn open_steer_target(&self, key: &str) -> Arc<dyn SteerTarget> {
        Arc::new(Steer(key.into()))
    }
    fn steer_taken(&self, _: &str, _: &Value) {}
    fn steer_left_by_host(&self, _: &str, _: &Value, _: bool) {}
    fn record_turn_usage(&self, key: &str, usage: RoundUsage, model: &str) {
        call("recordUsage", json!([key, usage_json(usage), model]));
    }
    fn record_turn_end(&self, key: &str, info: Value) {
        call("recordTurnEnd", json!([key, info]));
    }
    fn api_call_cost_usd(&self, model: &str, usage: RoundUsage) -> Option<f64> {
        call("costUsd", json!([model, usage_json(usage)])).as_f64()
    }
    fn final_text_of_history(&self, history: Option<&[Value]>) -> Option<String> {
        text(&call("finalText", json!([history])))
    }
    fn deliver_stray_answer(&self, key: &str, answer: &str, _: Option<i64>) {
        call("deliverStray", json!([key, answer]));
    }
    fn dead_store_is_open_rows_turn(&self, end_offset: u64, created_at: Option<i64>, row_since: Option<i64>) -> bool {
        call("deadStore", json!([end_offset, created_at, row_since])) == true
    }
    fn detect_user_input_request(&self, name: &str, input: &Value) -> Option<Value> {
        Some(call("detectAsk", json!([name, input]))).filter(|v| !v.is_null())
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

struct World {
    provider: NativeProvider,
}

fn world(a: &Value) -> World {
    let outside = Arc::new(Outside);
    let access = Arc::new(Access::new(
        Env::process(),
        AccessPorts { files: outside.clone(), security: outside.clone(), holds: outside.clone(), models: outside.clone() },
    ));
    let broker = broker::ProcessBroker::new(Some(Arc::new(|id, line| say(&json!({ "note": "wrote", "id": id, "line": line })))));
    let turn_host = Arc::new(TurnHost::new(Lookup::here(PathBuf::from(a["tree"].as_str().unwrap_or_default()))));
    let ports = ToolPorts { topics: outside.clone(), heavy: outside.clone(), commands: outside.clone(), memo: outside.clone(), server: outside.clone(), processes: outside.clone() };
    let guards = GuardPorts { facts: outside.clone(), protected: outside.clone(), live: None };
    let env = Arc::new(process_env);
    let host: Arc<dyn SessionHost> = outside.clone();
    let _ = DB.set(topics_server_core::Db::new(a["db"].as_str().map(PathBuf::from), Vec::new()));
    let detached = Detached::new(Arc::new(broker), turn_host, host.clone(), outside.clone(), outside.clone(), env);
    let tools = tool_deps(ports, guards, detached.clone());
    let deps = ProviderDeps {
        host,
        engine_host: outside.clone(),
        threads: Some(outside.clone()),
        images: outside.clone(),
        access,
        fleet: outside,
        tools,
        detached,
        db: topics_server_core::Db::new(a["db"].as_str().map(PathBuf::from), Vec::new()),
        keep_alive: Default::default(),
    };
    let config = ProviderConfig { default_workspace: text(&a["defaultWorkspace"]), model: text(&a["model"]) };
    World { provider: NativeProvider::new(config, deps) }
}

fn send_options(a: &Value) -> SendOptions {
    SendOptions {
        model: text(&a["model"]),
        history: a["history"].as_array().cloned().unwrap_or_default(),
        system_prompt: text(&a["systemPrompt"]),
        message_rows: a["messageRows"].as_u64().unwrap_or(1) as usize,
        slash_context: text(&a["slashContext"]),
        stable_context: text(&a["stableContext"]),
        turn_id: text(&a["turnId"]),
        continuation: a["continuation"] == true,
    }
}

fn cause(v: &Value) -> StopCause {
    serde_json::from_value(v.clone()).unwrap_or(StopCause::User)
}

async fn run(world: Arc<OnceLock<World>>, op: String, a: Value) -> Value {
    let key = a["sessionKey"].as_str().unwrap_or_default().to_string();
    let env = || serde_json::from_value(a["env"].clone()).unwrap_or_default();
    match op.as_str() {
        "init" => {
            let _ = world.set(self::world(&a));
            Value::Null
        }
        "journal" => {
            let detect = Arc::new(|name: &str, input: &Value| Some(call("detectAsk", json!([name, input]))).filter(|v| !v.is_null()));
            let on_usage = Arc::new(|u: &Value, model: Option<&str>| say(&json!({ "event": "usage", "args": [u, model] })));
            let mut reader = JournalReader::new(Some(Arc::new(Events)), detect, Some(on_usage), None);
            for chunk in a["chunks"].as_array().into_iter().flatten() {
                reader.push_bytes(&base64::engine::general_purpose::STANDARD.decode(chunk.as_str().unwrap_or_default()).unwrap_or_default());
            }
            let s = reader.state;
            let mut asks: Vec<_> = s.open_asks.into_iter().collect();
            asks.sort();
            json!({ "started": s.started, "model": s.model, "terminal": s.terminal, "end": s.end, "openAsks": asks, "rounds": s.rounds, "lastRequestAt": s.last_request_at })
        }
        "hostBinary" => {
            let lookup = Lookup {
                tree: PathBuf::from(a["tree"].as_str().unwrap_or_default()),
                exec_path: PathBuf::from(a["execPath"].as_str().unwrap_or_default()),
                windows: a["platform"] == "win32",
            };
            let bin = turn_host_binary(&env(), &lookup);
            json!({
                "bin": bin,
                "missing": host_binary::missing_host_message(&bin, &lookup.tree),
                "failed": host_binary::host_spawn_failed_message(&bin, "why", &lookup.tree),
                "brokerOff": host_binary::BROKER_OFF_MESSAGE,
            })
        }
        "probe" => json!(probe_turn_host(a["bin"].as_str().unwrap_or_default(), std::time::Duration::from_millis(a["timeoutMs"].as_u64().unwrap_or(15_000))).await),
        "boot" => {
            let lookup = Lookup { tree: PathBuf::from(a["tree"].as_str().unwrap_or_default()), exec_path: "/nowhere/bun".into(), windows: false };
            json!(TurnHost::new(lookup).boot(&env(), true).await)
        }
        "pool" => host_pool(&env()).map_or(Value::Null, |p| json!({ "key": p.key, "max": p.max, "lifetime": p.lifetime })),
        "hostLog" => {
            let mut log = HostLog::default();
            let mut lines = Vec::new();
            for chunk in a["chunks"].as_array().into_iter().flatten() {
                let bytes = base64::engine::general_purpose::STANDARD.decode(chunk.as_str().unwrap_or_default()).unwrap_or_default();
                lines.extend(log.push(a["id"].as_str().unwrap_or_default(), &bytes));
            }
            lines.into_iter().map(|(out, line)| json!([if out { "out" } else { "err" }, line])).collect()
        }
        "detachedEnd" => detached_turn_end(&DetachedTurnResult {
            terminal: Some(a["terminal"].clone()).filter(|t| !t.is_null()),
            exit_code: a["exitCode"].as_i64(),
            ..Default::default()
        }),
        "systemPrompt" => native_system_prompt(&SystemPromptArgs {
            base: a["base"].as_str(),
            workspace: a["workspace"] == true,
            global_orchestrator: a["globalOrchestrator"] == true,
            language: a["language"].as_str().unwrap_or_default(),
            delegation: a["delegation"].as_str(),
        })
        .into(),
        "compactHistory" => {
            let mut history = a["history"].as_array().cloned().unwrap_or_default();
            let done = compact_session_now(&mut history, a["charsPerToken"].as_f64(), a["busy"] == true, &Outside);
            let result = done.map_or_else(|e| json!({ "throws": e }), |d| d.to_value());
            json!({ "result": result, "history": topics_server_core::js::stringify(&Value::Array(history)) })
        }
        _ => {
            let Some(world) = world.get() else { return json!({ "error": "no provider" }) };
            let p = &world.provider;
            match op.as_str() {
                "send" => json!(p.send_chat(&key, a["message"].as_str().unwrap_or_default(), Arc::new(Events), send_options(&a["options"])).await),
                "abort" => {
                    p.abort(&key, cause(&a["reason"])).await;
                    Value::Null
                }
                "complete" => {
                    let o = &a["options"];
                    let options = CompleteOptions {
                        model: text(&o["model"]),
                        reasoning_effort: text(&o["reasoningEffort"]),
                        purpose: text(&o["purpose"]),
                        timeout_ms: o["timeoutMs"].as_u64(),
                    };
                    match p.complete(a["messages"].as_array().map(Vec::as_slice).unwrap_or_default(), &options).await {
                        Ok(out) => out,
                        Err(e) => json!({ "throws": e.to_string() }),
                    }
                }
                "compactNow" => p.compact_now(&key).map_or_else(|e| json!({ "throws": e }), |d| d.to_value()),
                "reset" => {
                    p.reset_session(&key);
                    Value::Null
                }
                "epoch" => json!(p.context_epoch(&key)),
                "probes" => json!({
                    "owns": p.owns_session(&key),
                    "alive": p.is_turn_process_alive(&key),
                    "detached": p.turn_runs_detached(&key),
                    "hasLive": p.has_live_session(&key).await,
                    "reattach": p.reattach_enabled(),
                }),
                "models" => json!({
                    "default": p.default_model(),
                    "completion": p.completion_model(a["model"].as_str()),
                }),
                "diagnose" => p.diagnose().await,
                "stop" => {
                    p.stop();
                    Value::Null
                }
                _ => json!({ "error": format!("unknown op {op}") }),
            }
        }
    }
}

#[tokio::main]
async fn main() {
    let (answer, answers) = channel::<Value>();
    let _ = ANSWERS.set(Mutex::new(answers));
    let (op, mut ops) = tokio::sync::mpsc::unbounded_channel::<Value>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            let sent = if v.get("ret").is_some() { answer.send(v).is_ok() } else { op.send(v).is_ok() };
            if !sent {
                break;
            }
        }
    });
    let world: Arc<OnceLock<World>> = Arc::default();
    while let Some(mut request) = ops.recv().await {
        let (world, id) = (world.clone(), request["id"].take());
        let op = request["op"].as_str().unwrap_or_default().to_string();
        let args = request["args"].take();
        tokio::spawn(async move {
            let done = run(world, op, args).await;
            say(&json!({ "done": done, "id": id }));
        });
    }
}
