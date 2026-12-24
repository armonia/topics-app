//! The parity driver's operations of this group (`registry.*`), with fake
//! implementations of the ports.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::api::{Capability, ChatMessage, CompletionOptions, CompletionResult, Diagnostic, Handler, Provider, ProviderError, SendOptions, SendOutcome};

use super::config::ProviderConfig;
use super::init::{free_models_configured, init_providers, resolve_acp_agents};
use super::ports::*;
use super::registry::Registry;
use super::resolve::{resolve_topic_provider, RegistryLookup, RouteVia, TopicChoice, TopicsEngine};
use super::small::*;
use super::snapshot::{label_for, SnapshotManager};

/// What a fake provider of each name does, and what the machine holds.
#[derive(Default)]
struct World(Mutex<Value>);

impl World {
    fn get(&self, key: &str) -> Value {
        self.0.lock().unwrap_or_else(|p| p.into_inner())[key].clone()
    }

    fn merge(&self, patch: &Value) {
        let mut world = self.0.lock().unwrap_or_else(|p| p.into_inner());
        if !world.is_object() {
            *world = json!({});
        }
        if let (Some(world), Some(patch)) = (world.as_object_mut(), patch.as_object()) {
            world.extend(patch.clone());
        }
    }

    fn list(&self, key: &str) -> Vec<String> {
        serde_json::from_value(self.get(key)).unwrap_or_default()
    }

    fn text(&self, key: &str) -> Option<String> {
        self.get(key).as_str().map(str::to_string)
    }
}

struct Fake {
    name: String,
    world: Arc<World>,
    capabilities: Vec<Capability>,
    stopped: AtomicBool,
}

impl Fake {
    fn spec(&self, key: &str) -> Value {
        self.world.get("specs")[&self.name][key].clone()
    }

    fn holds(&self, key: &str, session: &str) -> bool {
        self.spec(key).as_array().is_some_and(|a| a.iter().any(|s| s == session))
    }
}

#[async_trait]
impl Provider for Fake {
    fn name(&self) -> &str {
        &self.name
    }
    fn capabilities(&self) -> &[Capability] {
        &self.capabilities
    }
    fn connected(&self) -> bool {
        !self.stopped.load(Ordering::SeqCst) && self.spec("connected") != Value::Bool(false)
    }
    fn start(&self) {}
    async fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
    }
    async fn send_chat(&self, _: &str, _: &str, _: Handler, _: SendOptions) -> Result<SendOutcome, ProviderError> {
        Ok(SendOutcome::default())
    }
    async fn complete(&self, _: Vec<ChatMessage>, _: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        Ok(CompletionResult::default())
    }
    fn owns_session(&self, session: &str) -> Option<bool> {
        (!self.spec("owns").is_null()).then(|| self.holds("owns", session))
    }
    fn is_turn_process_alive(&self, session: &str) -> Option<bool> {
        (!self.spec("alive").is_null()).then(|| self.holds("alive", session))
    }
    async fn has_pending_send(&self, session: &str) -> bool {
        self.holds("pending", session)
    }
    async fn try_diagnose(&self) -> Option<Result<Diagnostic, ProviderError>> {
        let mut spec = self.spec("diagnose");
        if let Some(message) = spec.as_str() {
            return Some(Err(ProviderError(message.into())));
        }
        let fields = spec.as_object_mut()?;
        fields.insert("name".into(), Value::from(self.name.as_str()));
        Some(serde_json::from_value(spec).map_err(|e| ProviderError(e.to_string())))
    }
    async fn list_models(&self) -> Option<Result<Vec<String>, ProviderError>> {
        let spec = self.spec("models");
        if spec.is_null() {
            return None;
        }
        Some(serde_json::from_value(spec).map_err(|e| ProviderError(e.to_string())))
    }
    fn default_model(&self) -> Option<String> {
        self.spec("defaultModel").as_str().map(str::to_string)
    }
    fn effort_tier(&self) -> Option<String> {
        self.spec("effortTier").as_str().map(str::to_string)
    }
    fn label(&self) -> Option<String> {
        self.spec("label").as_str().map(str::to_string)
    }
    fn fast_mode(&self) -> Option<Value> {
        Some(self.spec("fastMode")).filter(|v| !v.is_null())
    }
    fn declared_context_windows(&self) -> Option<Value> {
        Some(self.spec("contextWindows")).filter(|v| !v.is_null())
    }
    fn model_info(&self, _: &[String]) -> Option<Value> {
        Some(self.spec("modelInfo")).filter(|v| !v.is_null())
    }
    fn subscription(&self) -> Option<Value> {
        Some(self.spec("subscription")).filter(|v| !v.is_null())
    }
}

struct Fakes {
    world: Arc<World>,
    /// Every config the factory was given.
    built: Arc<Mutex<Vec<Value>>>,
}

impl ProviderFactory for Fakes {
    fn create(&self, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
        self.built.lock().unwrap_or_else(|p| p.into_inner()).push(Value::Object(config.0.clone()));
        let name = config.provider_name();
        if let Some(error) = self.world.get("specs")[&name]["createError"].as_str() {
            return Err(error.into());
        }
        let capabilities = serde_json::from_value(self.world.get("specs")[&name]["capabilities"].clone()).unwrap_or_default();
        Ok(Arc::new(Fake { name, world: self.world.clone(), capabilities, stopped: AtomicBool::new(false) }))
    }
    fn update(&self, _: &Arc<dyn Provider>, config: &ProviderConfig) -> Result<(), String> {
        self.built.lock().unwrap_or_else(|p| p.into_inner()).push(json!({ "updated": config.0 }));
        Ok(())
    }
}

impl RegistrySettings for World {
    fn ai_provider(&self) -> Option<String> {
        self.text("aiProvider")
    }
    fn agent_runtime(&self) -> String {
        self.text("runtime").unwrap_or_else(|| "cli".into())
    }
}

impl ProviderHolds for World {
    fn is_held(&self, provider: &str) -> bool {
        self.list("held").iter().any(|h| h == provider)
    }
}

impl DeclaredWindows for World {
    fn publish(&self, _: &str, _: Option<&Value>) {}
}

/// The chat scope of the routing rules, for the fake.
struct Rules;

impl RoutingRules for Rules {
    fn effective_chat_routing(&self, stored: Option<bool>) -> bool {
        stored.unwrap_or(true)
    }
    fn automatic_chat_target(&self, stored: Option<bool>, model: Option<&str>, default_provider: &str) -> Option<String> {
        let engine = stored == Some(true) && model.is_some_and(|m| m.starts_with("claude-"));
        Some(if engine { "topics" } else { default_provider }.to_string())
    }
    fn chat_route(&self, stored: Option<bool>, provider: Option<&str>, model: Option<&str>, engine: Option<&TopicsEngine>) -> RouteVia {
        let off = provider != Some("topics") && !self.effective_chat_routing(stored);
        let family = provider.is_some_and(|p| !["topics", "claude-code", "jcode"].contains(&p));
        let served = |e: &TopicsEngine| e.ready && model.is_none_or(|m| e.models.is_empty() || e.models.iter().any(|x| x == m));
        if off || family || !engine.is_some_and(served) {
            RouteVia::Direct
        } else {
            RouteVia::Topics
        }
    }
}

impl BootSources for World {
    fn env(&self, name: &str) -> Option<String> {
        self.get("env")[name].as_str().map(str::to_string)
    }
    fn api_provider_key(&self, provider: &str) -> Option<String> {
        self.get("keys")[provider].as_str().map(str::to_string)
    }
    fn claude_code_enabled(&self) -> bool {
        self.get("claudeCodeEnabled") == Value::Bool(true)
    }
    fn claude_bin_found(&self) -> bool {
        self.list("bins").iter().any(|b| b == "claude")
    }
    fn codex_bin_found(&self) -> bool {
        self.list("bins").iter().any(|b| b == "codex")
    }
    fn muse_bin_found(&self) -> bool {
        self.list("bins").iter().any(|b| b == "muse")
    }
    fn claude_model(&self) -> Option<String> {
        self.text("claudeModel")
    }
    fn claude_code_model(&self) -> Option<String> {
        self.text("claudeCodeModel")
    }
    fn claude_code_permission_mode(&self) -> String {
        "bypassPermissions".into()
    }
    fn codex_model(&self) -> Option<String> {
        self.text("codexModel")
    }
    fn codex_approval_mode(&self) -> String {
        "full-access".into()
    }
    fn muse_model(&self) -> Option<String> {
        self.text("museModel")
    }
    fn muse_approval_mode(&self) -> String {
        "auto".into()
    }
    fn muse_stored_session(&self) -> bool {
        self.get("museSession") == Value::Bool(true)
    }
    fn muse_auth_path(&self) -> String {
        "auth.json".into()
    }
    fn native_credentials(&self) -> Result<bool, String> {
        Ok(self.get("native") == Value::Bool(true))
    }
    fn cloud_credentials(&self) -> Result<bool, String> {
        Ok(self.get("cloud") == Value::Bool(true))
    }
    fn command_on_path(&self, command: &str) -> bool {
        self.list("path").iter().any(|c| c == command)
    }
    fn acp_agents(&self) -> AcpAgents {
        let acp = self.get("acp");
        AcpAgents {
            merged: acp["merged"].as_array().cloned().unwrap_or_default(),
            declared: serde_json::from_value(acp["declared"].clone()).unwrap_or_default(),
            skipped: acp["skipped"].as_u64().unwrap_or(0) as usize,
        }
    }
    fn direct_endpoint_ids(&self) -> Result<Vec<String>, String> {
        Ok(self.list("endpoints"))
    }
    fn sync_direct_endpoints(&self, registry: &Registry) -> Result<Vec<String>, String> {
        let mut names = Vec::new();
        for id in self.list("endpoints") {
            let mut config = ProviderConfig::new("openai-compatible");
            config.0.insert("endpoint".into(), json!({ "id": id }));
            registry.register(&config)?;
            names.push(config.provider_name());
        }
        Ok(names)
    }
}

/// The dates of a snapshot are the moment it was taken.
fn undated(mut snapshot: Value) -> Value {
    snapshot["generatedAt"] = json!("T");
    for entry in snapshot["providers"].as_array_mut().into_iter().flatten() {
        entry["fetchedAt"] = json!("T");
    }
    snapshot
}

fn name_of(provider: Result<Arc<dyn Provider>, String>) -> Result<Value, String> {
    provider.map(|p| Value::from(p.name()))
}

async fn scenario(input: &Value) -> Vec<Value> {
    let world = Arc::new(World::default());
    world.merge(&input["world"]);
    let built = Arc::new(Mutex::new(Vec::new()));
    let fakes = Arc::new(Fakes { world: world.clone(), built: built.clone() });
    let registry = Arc::new(Registry::new(fakes, world.clone(), world.clone()));
    let manager = SnapshotManager::new(registry.clone(), world.clone());
    let mut out = Vec::new();
    for step in input["steps"].as_array().into_iter().flatten() {
        let op = step["op"].as_str().unwrap_or("");
        let name = step["name"].as_str();
        let session = step["session"].as_str().unwrap_or("");
        let config = ProviderConfig(step["config"].as_object().cloned().unwrap_or_default());
        let answer: Result<Value, String> = match op {
            "world" => {
                world.merge(&step["patch"]);
                Ok(Value::Null)
            }
            "register" => registry.register(&config).map(|p| Value::from(p.name())),
            "configure" => registry.configure_direct(&config).map(|p| Value::from(p.name())),
            "remove" => {
                registry.remove(name.unwrap_or(""));
                Ok(Value::Null)
            }
            "get" => name_of(registry.get(name)),
            "tryGet" => Ok(registry.try_get(name).map_or(Value::Null, |p| Value::from(p.name()))),
            "getDefault" => name_of(registry.default_provider()),
            "defaultName" => Ok(json!(registry.default_name())),
            "setDefault" => registry.set_default(name.unwrap_or("")).map(|()| Value::Null),
            "recompute" => Ok(json!(registry.recompute_default())),
            "list" => Ok(json!(registry.list())),
            "owner" => Ok(registry.session_owner(session).map_or(Value::Null, |p| Value::from(p.name()))),
            "alive" => Ok(json!(registry.turn_alive(session))),
            "sweep" => Ok(json!(registry.child_alive_for_sweep(session))),
            "pending" => Ok(json!(registry.session_has_pending_send(session).await)),
            "stopAll" => {
                registry.stop_all(Duration::from_millis(200)).await;
                Ok(Value::Null)
            }
            "init" => {
                built.lock().unwrap_or_else(|p| p.into_inner()).clear();
                let started = init_providers(&registry, world.as_ref(), &world.agent_runtime());
                Ok(json!(started.iter().map(|p| p.name().to_string()).collect::<Vec<_>>()))
            }
            "built" => Ok(json!(built.lock().unwrap_or_else(|p| p.into_inner()).clone())),
            "freeModels" => Ok(json!(free_models_configured(world.as_ref()))),
            "acpAgents" => Ok(json!(resolve_acp_agents(&world.agent_runtime(), world.as_ref()))),
            "snapshot" => Ok(undated(manager.snapshot())),
            "refresh" => {
                manager.refresh(name).await;
                Ok(Value::Null)
            }
            "settle" => {
                tokio::time::sleep(Duration::from_millis(20)).await;
                Ok(Value::Null)
            }
            "patch" => {
                manager.patch(name.unwrap_or(""), step["patch"].as_object().cloned().unwrap_or_default());
                Ok(Value::Null)
            }
            "invalidate" => {
                manager.invalidate(name.unwrap_or(""));
                Ok(Value::Null)
            }
            "resolve" => {
                let topic: Option<TopicChoice> = serde_json::from_value(step["topic"].clone()).unwrap_or_default();
                let lookup = RegistryLookup { registry: &registry, snapshot: || manager.snapshot() };
                resolve_topic_provider(topic.as_ref(), &lookup, &Rules).map(|p| Value::from(p.name())).map_err(|e| e.to_string())
            }
            _ => Err(format!("unknown step {op}")),
        };
        out.push(match answer {
            Ok(value) => json!({ "ok": value }),
            Err(error) => json!({ "err": error }),
        });
    }
    out
}

/// A price list that answers what Bun computed for the same calls.
struct Quoted {
    cost: Option<f64>,
    rates: Option<(f64, Option<f64>)>,
}

impl Pricing for Quoted {
    fn api_call_cost_usd(&self, _: Option<&str>, _: &TurnUsage) -> Option<f64> {
        self.cost
    }
    fn output_rates(&self, _: &str) -> Option<(f64, Option<f64>)> {
        self.rates
    }
}

struct Priority {
    input: Value,
    demoted: Mutex<Vec<u32>>,
}

impl AgentPriority for Priority {
    fn is_dispatched(&self, session: &str) -> bool {
        self.input["dispatched"] == session
    }
    fn is_agent_cwd(&self, cwd: &str) -> bool {
        self.input["agentCwd"] == cwd
    }
    fn demote(&self, pid: u32) {
        self.demoted.lock().unwrap_or_else(|p| p.into_inner()).push(pid);
    }
}

pub async fn drive(op: &str, input: Value) -> Result<Value, String> {
    let text = |key: &str| input[key].as_str();
    let status = |v: &Value| serde_json::from_value::<FastModeStatus>(v.clone()).ok();
    Ok(match op {
        "registry.scenario" => Value::from(scenario(&input).await),
        "registry.providerName" => Value::from(ProviderConfig(input.as_object().cloned().unwrap_or_default()).provider_name()),
        "registry.label" => Value::from(label_for(input.as_str().unwrap_or(""))),
        "registry.fastMode" => {
            let (a, b) = (status(&input["a"]), status(&input["b"]));
            let want = input["want"] == Value::Bool(true);
            json!({
                "read": read_fast_mode(&input["event"]),
                "available": fast_mode_available(a.as_ref()),
                "same": same_fast_mode(a.as_ref(), b.as_ref()),
                "command": fast_mode_command(a.as_ref(), want),
            })
        }
        "registry.fastModeMultiplier" => {
            let rates = input["rates"].as_array().map(|r| (r[0].as_f64().unwrap_or(0.0), r[1].as_f64()));
            json!(fast_mode_multiplier(text("model"), &Quoted { cost: None, rates }))
        }
        "registry.usageFallback" => {
            let held: Vec<String> = serde_json::from_value(input["held"].clone()).unwrap_or_default();
            let candidates: Vec<FallbackCandidate> = serde_json::from_value(input["candidates"].clone()).map_err(|e| e.to_string())?;
            let mut topic: FallbackTopic = serde_json::from_value(input["topic"].clone()).map_err(|e| e.to_string())?;
            let is_held = |name: &str| held.iter().any(|h| h == name);
            let (error, current) = (text("error").unwrap_or(""), text("current").unwrap_or(""));
            let next = apply_usage_fallback(error, current, &mut topic, &candidates, &is_held);
            json!({
                "next": next,
                "provider": topic.provider,
                "model": topic.model,
                "exhausted": is_usage_exhausted_error(text("error")),
                "billing": is_billing_failed_error(text("error")),
                "notice": fallback_notice(current, "x"),
                "trailing": trailing_fallback_notice(error),
            })
        }
        "registry.nativeUsage" => {
            let usage = NativeUsage::default();
            for turn in input["turns"].as_array().into_iter().flatten() {
                let numbers: TurnUsage = serde_json::from_value(turn["usage"].clone()).map_err(|e| e.to_string())?;
                let pricing = Quoted { cost: turn["cost"].as_f64(), rates: None };
                usage.record(turn["session"].as_str().unwrap_or(""), numbers, turn["model"].as_str(), &pricing);
            }
            json!({ "list": usage.list(), "read": usage.read(text("read").unwrap_or("")) })
        }
        "registry.demote" => {
            let priority = Priority { input: input.clone(), demoted: Mutex::default() };
            let pid = input["pid"].as_u64().and_then(|p| u32::try_from(p).ok());
            let demoted = demote_agent_cli(text("session").unwrap_or(""), text("cwd").unwrap_or(""), pid, &priority);
            json!({ "demoted": demoted, "pids": *priority.demoted.lock().unwrap_or_else(|p| p.into_inner()) })
        }
        _ => return Err(format!("unknown op {op}")),
    })
}
