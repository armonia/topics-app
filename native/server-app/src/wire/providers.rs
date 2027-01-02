//! `native/server-providers` in the server without Bun: the provider registry and
//! its factory, the boot (`initProvider`/`initProviders`), the snapshot and every
//! route under `/api/providers` (the free router's are in `free_router.rs`).
//!
//! In the registry for the other areas: `Arc<Registry>`, `Arc<SnapshotManager>`,
//! `Arc<Plugs>`, `Arc<PublishedWindows>` and `server-shared`'s `ProviderHolds`
//! (`providers/holds.rs`); [`ChatRouting`] and [`ListPrices`] are the
//! resolver's ports.
//!
//! Two things fail closed or are left out: loosening the Claude Code permission
//! mode is refused (nobody can verify a person here), and removing `topics`
//! reaches its sub-agents only once somebody puts `NativeSubagents` in the
//! registry. Nothing calls `Registry::stop_all` at shutdown: the wiring has no
//! hook for it.

mod holds;
pub(crate) use holds::engine_has_room;
mod payment;
pub(crate) mod plan_limits;
pub(crate) use payment::machine_payment;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::Path;
use axum::http::Uri;
use axum::response::Response;
use axum::routing::{delete, get, post, put};
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_agents_around::agents::agent_guard_rank::claude_mode_loosens;
use topics_server_agents_around::services::api_provider_credentials::{read_api_provider_key, save_api_provider_key, ApiProviderName};
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::{dirs, Ctx, Reply};
use topics_server_providers::api::{Provider, ProviderStatus};
use topics_server_providers::codex::{CodexConfig, CodexProvider};
use topics_server_providers::host::bins::{is_agent, Bins};
use topics_server_providers::host::codex::Server;
use topics_server_providers::host::endpoints::{config_of, validate, Endpoints};
use topics_server_providers::host::fetch::GuardedFetch;
use topics_server_providers::host::metered::Metered;
use topics_server_providers::host::{env, filled_env, settings, trim, HostContext, Holds, Plugs, PublishedWindows};
use topics_server_providers::muse::store::SqliteStore;
use topics_server_providers::muse::{MuseConfig, MuseProvider};
use topics_server_providers::openai::compatible::OpenAiCompatibleProvider;
use topics_server_providers::openai::compatible_config::DirectEndpointProviderConfig;
use topics_server_providers::openai::endpoint_registry::sync_direct_endpoint_providers;
use topics_server_providers::openai::ports::{EndpointRegistry, EndpointStore, OpenAiSettings};
use topics_server_providers::openai::provider::{OpenAiConfig, OpenAiProvider};
use topics_server_providers::registry::config::ProviderConfig;
use topics_server_providers::registry::init::{init_in_background, init_provider, init_providers};
use topics_server_providers::registry::ports::{AcpAgents, BootSources, Pricing, ProviderFactory, ProviderHolds, RegistrySettings, RoutingRules};
use topics_server_providers::registry::resolve::{RouteVia, TopicsEngine};
use topics_server_providers::registry::small::TurnUsage;
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_providers::registry::Registry;
use topics_server_chat::resume::permission_bridge::{PermissionBridge, PERMISSION_TTL_MS};
use topics_server_native_agent::host::NativeAgent;
use topics_server_native_agent::subagent::NativeSubagents;
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_shared::server::provider_hold::ProviderHolds as SharedHolds;

use crate::App;

const BROADCAST_DEBOUNCE: Duration = Duration::from_millis(100);
const DEFAULT_PERMISSION_MODE: &str = "bypassPermissions";

/// What this area keeps for its own routes.
struct Providers {
    registry: Arc<Registry>,
    snapshot: Arc<SnapshotManager>,
    host: HostContext,
    bins: Arc<Bins>,
    endpoints: Endpoints,
    factory: Arc<Factory>,
}

pub fn install(app: &Arc<App>) {
    let plugs = Arc::new(Plugs::default());
    let state_dir = dirs::state_dir(&app.root);
    let host = HostContext {
        db: app.ctx.db.clone(),
        root: app.root.clone(),
        state_dir: state_dir.clone(),
        data_dir: app.ctx.data_dir.clone(),
        home: app.ctx.home.clone(),
        topics_home: dirs::topics_home(),
        plugs: plugs.clone(),
    };
    let bins = Bins::new(app.ctx.db.clone());
    let endpoints = Endpoints(state_dir);
    let factory = Arc::new(Factory { app: Arc::downgrade(app), host: host.clone(), bins: bins.clone(), metered: Mutex::default() });
    let holds = Arc::new(Settings { host: host.clone() });
    let registry = Arc::new(Registry::new(factory.clone(), holds.clone(), holds));
    let windows = Arc::new(PublishedWindows::default());
    let snapshot = SnapshotManager::new(registry.clone(), windows.clone());
    holds::install(app);
    app.services.put(plugs);
    app.services.put(windows);
    app.services.put(registry.clone());
    app.services.put(snapshot.clone());
    app.services.put(Arc::new(Providers { registry, snapshot, host, bins, endpoints, factory }));
}

/// The holds of `server-shared`, as the providers ask them.
struct Walls(Arc<SharedHolds>);

impl Holds for Walls {
    fn is_held(&self, provider: &str) -> bool {
        self.0.is_provider_held(provider, self.0.now())
    }

    fn hold(&self, now_ms: i64, key: &str) -> Option<(Option<String>, Option<i64>)> {
        let hold = self.0.provider_hold(now_ms as f64, Some(key))?;
        Some((Some(hold.window), Some(hold.since_ms as i64)))
    }

    fn clear(&self, key: &str) {
        self.0.clear_provider_hold(Some(key));
    }
}

pub fn start(app: &Arc<App>) {
    let providers = app.services.get::<Providers>();
    if let Some(holds) = app.services.find::<SharedHolds>() {
        providers.host.plugs.set_holds(Arc::new(Walls(holds)));
    }
    holds::start(app);
    plug_neighbours(app, &providers.host.plugs);

    // Every change of the snapshot goes to the windows, one frame per burst.
    let pending = Arc::new(AtomicBool::new(false));
    let (manager, events) = (Arc::downgrade(&providers.snapshot), app.ctx.events.clone());
    providers.snapshot.on_change(move || {
        if pending.swap(true, Ordering::SeqCst) {
            return;
        }
        let (pending, manager, events) = (pending.clone(), manager.clone(), events.clone());
        tokio::spawn(async move {
            tokio::time::sleep(BROADCAST_DEBOUNCE).await;
            pending.store(false, Ordering::SeqCst);
            if let Some(manager) = manager.upgrade() {
                events.publish(json!({ "type": "providers:snapshot", "snapshot": manager.snapshot() }));
            }
        });
    });

    boot(&providers);

    // The warm-up diagnoses every provider, which reaches the vendors.
    if !quiet_skip("provider snapshot warm-up") {
        tokio::spawn(providers.snapshot.refresh(None));
    }
}

/// `isHumanHold` over the two places a person is waited for, and the stored
/// history a fresh command-line session is handed.
fn plug_neighbours(app: &Arc<App>, plugs: &Plugs) {
    let weak = Arc::downgrade(app);
    plugs.set_human_hold(Arc::new(move |session_key| {
        let Some(app) = weak.upgrade() else { return false };
        let asked = app.services.find::<AskUserBridge>().is_some_and(|a| a.has_pending_ask(session_key));
        asked
            || app
                .services
                .find::<PermissionBridge>()
                .and_then(|p| p.pending_age_ms(session_key, topics_server_core::js::now_ms()))
                .is_some_and(|age| age < PERMISSION_TTL_MS)
    }));
    if let Some(agent) = app.services.find::<NativeAgent>() {
        plugs.set_handoff(agent.handoff_source());
    }
}

/// `quietSkip` of `lib/quiet-mode.ts`.
fn quiet_skip(what: &str) -> bool {
    let quiet = env("TOPICS_QUIET").is_some_and(|v| matches!(trim(&v).to_lowercase().as_str(), "1" | "true" | "yes"));
    let kept = env("TOPICS_QUIET_KEEP").is_some_and(|raw| raw.split(',').map(str::trim).any(|f| !f.is_empty() && what.contains(&f.to_lowercase())));
    if quiet && !kept {
        println!("[quiet] {what}: off (TOPICS_QUIET=1)");
    }
    quiet && !kept
}

/// The boot default, then every other provider of this machine (`boot/browser.ts`).
fn boot(providers: &Providers) {
    let sources: Arc<dyn BootSources> = Arc::new(providers.sources());
    let claude = sources.api_provider_key("claude");
    let openai = sources.api_provider_key("openai");
    let settings = settings::settings(&providers.host.db);
    let requested = settings::ai_provider(&settings)
        .unwrap_or_else(|| if claude.is_none() && openai.is_some() { "openai".into() } else { "claude".into() });
    let kind = match requested.as_str() {
        "topics" => "native",
        "openai" | "claude" | "claude-code" | "codex" | "native" => requested.as_str(),
        _ => "claude",
    };
    let key = if kind == "openai" { openai } else { claude };
    let config = ProviderConfig::new(kind).with("apiKey", Some(key.unwrap_or_default()));
    let runtime = settings::agent_runtime(&settings);
    match init_provider(&providers.registry, sources.clone(), runtime.clone(), Some(&config)) {
        Ok(provider) => println!("[Server] AI provider: {}", provider.name()),
        // Bun cannot fail here; an adapter not wired yet can, and the others still boot.
        Err(error) => {
            eprintln!("[Providers] Failed to init {kind}: {error}");
            init_in_background(&providers.registry, sources, runtime);
        }
    }
}

impl Providers {
    fn sources(&self) -> Sources {
        Sources { host: self.host.clone(), bins: self.bins.clone(), endpoints: self.endpoints.clone(), app: self.factory.app.clone() }
    }
}

/// Is there a free endpoint: jcode may then run a free model, and is no automatic fallback.
/// `None`: this server has no providers to ask.
pub(crate) fn free_models_are_configured(app: &App) -> Option<bool> {
    let providers = app.services.find::<Providers>()?;
    Some(topics_server_providers::registry::init::free_models_configured(&providers.sources()))
}

// ---- the factory ----

struct Factory {
    app: Weak<App>,
    host: HostContext,
    bins: Arc<Bins>,
    /// The wrapper of each name, for `updateConfig`.
    metered: Mutex<HashMap<String, Arc<Metered>>>,
}

impl Factory {
    fn server(&self) -> Server {
        let app = self.app.clone();
        Server::new(self.host.clone(), self.bins.clone(), Arc::new(move || app.upgrade().and_then(|app| app.services.find())))
    }

    /// `instantiateProvider`: the provider itself, not metered.
    fn instantiate(&self, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
        let app = self.app.upgrade().ok_or("the server is stopping")?;
        let text = |key: &str| config.text(key).map(str::to_string);
        Ok(match config.kind() {
            "claude" | "claude-code" => super::claude_code::build_provider(&app, config)?,
            "native" => super::native_agent::build_provider(&app, config)?,
            "acp" | "claude-cloud" => super::remote_agents::build_provider(&app, config)?,
            "codex" => {
                let codex = CodexConfig { model: text("model"), approval_mode: text("approvalMode"), default_workspace: text("defaultWorkspace") };
                Arc::new(CodexProvider::new(codex, Arc::new(self.server()), self.host.db.clone(), self.host.data_dir.clone()))
            }
            "muse" => {
                let muse = MuseConfig { model: text("model"), approval_mode: text("approvalMode"), default_workspace: text("defaultWorkspace") };
                let store = Arc::new(SqliteStore(self.host.db.clone()));
                Arc::new(MuseProvider::new(muse, Arc::new(self.server()), store, topics_server_providers::muse::process_env()))
            }
            "openai" => Arc::new(OpenAiProvider::new(openai_config(config), Arc::new(Settings { host: self.host.clone() }))),
            "openai-compatible" => {
                let endpoint = config.0.get("endpoint").and_then(config_of).ok_or("Invalid endpoint configuration.")?;
                let provider = DirectEndpointProviderConfig { endpoint, token: text("token") };
                Arc::new(OpenAiCompatibleProvider::new(provider, Arc::new(GuardedFetch::new()?)))
            }
            kind => return Err(format!("Unknown provider type: {kind}")),
        })
    }
}

fn openai_config(config: &ProviderConfig) -> OpenAiConfig {
    OpenAiConfig {
        api_key: config.text("apiKey").unwrap_or("").to_string(),
        model: config.text("model").map(str::to_string),
        max_tokens: config.0.get("maxTokens").and_then(Value::as_f64),
    }
}

impl ProviderFactory for Factory {
    fn create(&self, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
        let provider = Metered::new(self.instantiate(config)?, self.host.db.clone());
        self.metered.lock().unwrap_or_else(|p| p.into_inner()).insert(provider.name().to_string(), provider.clone());
        Ok(provider)
    }

    fn update(&self, provider: &Arc<dyn Provider>, config: &ProviderConfig) -> Result<(), String> {
        let wrapper = self.metered.lock().unwrap_or_else(|p| p.into_inner()).get(provider.name()).cloned();
        let wrapper = wrapper.ok_or_else(|| format!("Provider \"{}\" was not built here", provider.name()))?;
        wrapper.swap(self.instantiate(config)?);
        Ok(())
    }
}

// ---- settings, boot sources, resolver ports ----

#[derive(Clone)]
struct Settings {
    host: HostContext,
}

impl RegistrySettings for Settings {
    fn ai_provider(&self) -> Option<String> {
        settings::ai_provider(&settings::settings(&self.host.db))
    }
    fn agent_runtime(&self) -> String {
        settings::agent_runtime(&settings::settings(&self.host.db))
    }
}

impl ProviderHolds for Settings {
    fn is_held(&self, provider: &str) -> bool {
        self.host.plugs.holds().is_some_and(|holds| holds.is_held(provider))
    }
}

impl OpenAiSettings for Settings {
    fn model(&self) -> Option<String> {
        settings::openai_model(&settings::settings(&self.host.db))
    }
    fn max_tokens(&self) -> Option<f64> {
        settings::openai_max_tokens(&settings::settings(&self.host.db))
    }
}

struct Sources {
    host: HostContext,
    bins: Arc<Bins>,
    endpoints: Endpoints,
    app: Weak<App>,
}

impl Sources {
    fn settings(&self) -> settings::Settings {
        settings::settings(&self.host.db)
    }
}

/// The registry as the endpoint sync writes it.
struct EndpointSlots<'a>(&'a Registry);

impl EndpointRegistry for EndpointSlots<'_> {
    fn provider_names(&self) -> Vec<String> {
        self.0.list().into_iter().map(|p| p.name).collect()
    }

    fn register_endpoint(&self, config: DirectEndpointProviderConfig) {
        let mut provider = ProviderConfig::new("openai-compatible").with("token", config.token);
        provider.0.insert("endpoint".into(), serde_json::to_value(config.endpoint).unwrap_or(Value::Null));
        if let Err(error) = self.0.register(&provider) {
            eprintln!("[Providers] Failed to init configured endpoints: {error}");
        }
    }

    fn remove_provider(&self, name: &str) {
        self.0.remove(name);
    }
}

impl BootSources for Sources {
    fn env(&self, name: &str) -> Option<String> {
        env(name)
    }
    fn api_provider_key(&self, provider: &str) -> Option<String> {
        let name = match provider {
            "claude" => ApiProviderName::Claude,
            "openai" => ApiProviderName::Openai,
            _ => return None,
        };
        read_api_provider_key(name, &self.host.state_dir, &std::env::vars().collect()).filter(|k| !k.is_empty())
    }
    fn claude_code_enabled(&self) -> bool {
        settings::claude_code_enabled(&self.settings())
    }
    fn claude_bin_found(&self) -> bool {
        self.bins.claude().is_some()
    }
    fn codex_bin_found(&self) -> bool {
        self.bins.codex().is_some()
    }
    fn muse_bin_found(&self) -> bool {
        self.bins.muse().is_some()
    }
    fn claude_model(&self) -> Option<String> {
        settings::claude_model(&self.settings())
    }
    fn claude_code_model(&self) -> Option<String> {
        settings::claude_code_model(&self.settings())
    }
    fn claude_code_permission_mode(&self) -> String {
        settings::claude_code_permission_mode(&self.settings()).unwrap_or_else(|| DEFAULT_PERMISSION_MODE.into())
    }
    fn codex_model(&self) -> Option<String> {
        settings::codex_model(&self.settings())
    }
    fn codex_approval_mode(&self) -> String {
        settings::codex_approval_mode(&self.settings()).unwrap_or_default()
    }
    fn muse_model(&self) -> Option<String> {
        settings::muse_model(&self.settings())
    }
    fn muse_approval_mode(&self) -> String {
        settings::muse_approval_mode().unwrap_or_default()
    }
    fn muse_stored_session(&self) -> bool {
        use topics_server_providers::muse::wire;
        let env = topics_server_providers::muse::process_env();
        wire::has_stored_session(&env, &wire::auth_path(&env))
    }
    fn muse_auth_path(&self) -> String {
        let env = topics_server_providers::muse::process_env();
        topics_server_providers::muse::wire::auth_path(&env).to_string_lossy().into_owned()
    }
    fn native_credentials(&self) -> Result<bool, String> {
        let access = self.app.upgrade().and_then(|app| app.services.find::<topics_server_native_agent::access::Access>());
        access.map(|access| access.auth.has_credentials_at_boot()).ok_or_else(|| "not wired: server-native-agent::Access".into())
    }
    fn cloud_credentials(&self) -> Result<bool, String> {
        Ok(topics_server_providers::host::cloud::credentials_present())
    }
    fn command_on_path(&self, command: &str) -> bool {
        topics_server_agents_around::machine::cli_bin::which(command, &env).is_some()
    }
    fn acp_agents(&self) -> AcpAgents {
        acp_agents(env("ACP_AGENTS").as_deref())
    }
    fn direct_endpoint_ids(&self) -> Result<Vec<String>, String> {
        Ok(self.endpoints.list().into_iter().map(|e| e.id).collect())
    }
    fn sync_direct_endpoints(&self, registry: &Registry) -> Result<Vec<String>, String> {
        Ok(sync_direct_endpoint_providers(&EndpointSlots(registry), &self.endpoints))
    }
}

/// `KNOWN_ACP_AGENTS` merged with `ACP_AGENTS` (`providers/acp/agents.ts`): a
/// declared name wins and keeps its place.
fn acp_agents(raw: Option<&str>) -> AcpAgents {
    let mut merged = vec![json!({ "name": "gemini", "command": "gemini", "args": ["--acp"] }), json!({ "name": "jcode", "command": "jcode", "args": ["acp"] })];
    let mut found = AcpAgents::default();
    let listed = match raw.filter(|r| !r.trim().is_empty()).map(serde_json::from_str::<Value>) {
        None => Vec::new(),
        Some(Err(_)) => {
            found.skipped = 1;
            Vec::new()
        }
        Some(Ok(Value::Array(list))) => list,
        Some(Ok(one)) => vec![one],
    };
    for entry in &listed {
        let command = trim(entry["command"].as_str().unwrap_or(""));
        let named = trim(entry["name"].as_str().unwrap_or(""));
        let name = if named.is_empty() { trim(command.rsplit('/').next().unwrap_or("")) } else { named };
        if command.is_empty() || name.is_empty() {
            found.skipped += 1;
            continue;
        }
        let args: Vec<&str> = entry["args"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let mut spec = json!({ "name": name, "command": command, "args": args });
        let vars: Map<String, Value> = entry["env"].as_object().into_iter().flatten().filter(|(_, v)| v.is_string()).map(|(k, v)| (k.clone(), v.clone())).collect();
        if !vars.is_empty() {
            spec["env"] = Value::Object(vars);
        }
        found.declared.push(name.to_string());
        match merged.iter_mut().find(|s| s["name"] == name) {
            Some(known) => *known = spec,
            None => merged.push(spec),
        }
    }
    found.merged = merged;
    found
}

/// The chat scope of `shared/task-coding-models.ts`.
#[allow(dead_code)]
pub(crate) struct ChatRouting;

impl RoutingRules for ChatRouting {
    fn effective_chat_routing(&self, stored: Option<bool>) -> bool {
        use topics_server_tasks::pure::task_coding_models::{effective_topics_routing, Scope};
        effective_topics_routing(stored, None, Scope::Chat, None)
    }

    fn automatic_chat_target(&self, stored: Option<bool>, model: Option<&str>, default_provider: &str) -> Option<String> {
        topics_server_tasks::pure::task_coding_models::automatic_chat_target(stored, model, Some(default_provider)).map(str::to_string)
    }

    fn chat_route(&self, stored: Option<bool>, provider: Option<&str>, model: Option<&str>, engine: Option<&TopicsEngine>) -> RouteVia {
        use topics_server_tasks::pure::task_coding_models::{topics_route, ProviderEntry, ProvidersSnapshot, Scope, TopicsRoute};
        let entry = |e: &TopicsEngine| ProviderEntry {
            name: "topics".into(),
            status: if e.ready { "ready" } else { "error" }.into(),
            models: e.models.clone(),
            ..Default::default()
        };
        let snapshot = ProvidersSnapshot { providers: engine.map(entry).into_iter().collect(), default_provider: None };
        match topics_route(stored, provider, model, Some(&snapshot), Scope::Chat, None, None) {
            TopicsRoute::Topics => RouteVia::Topics,
            TopicsRoute::Pending => RouteVia::Pending,
            TopicsRoute::Direct(_) => RouteVia::Direct,
        }
    }
}

/// The price list of the metering area.
#[allow(dead_code)]
pub(crate) struct ListPrices;

impl Pricing for ListPrices {
    fn api_call_cost_usd(&self, model: Option<&str>, turn: &TurnUsage) -> Option<f64> {
        let call = json!({ "input": turn.input, "output": turn.output, "cacheRead": turn.cache_read, "cacheWrite": turn.cache_write, "cacheWrite1h": turn.cache_write_1h });
        topics_server_metering::money::pricing::api_call_cost_usd(model, &call)
    }

    fn output_rates(&self, model: &str) -> Option<(f64, Option<f64>)> {
        topics_server_metering::money::pricing::model_price(model).map(|p| (p.output, p.fast.map(|r| r.output)))
    }
}

// ---- routes ----

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    routes(app.services.get::<Providers>())
}

fn routes(state: Arc<Providers>) -> Router<Ctx> {
    Router::new()
        .route("/api/providers", get(list))
        .route("/api/providers/snapshot", get(snapshot).delete(remove))
        .route("/api/providers/snapshot/refresh", post(refresh))
        .route("/api/providers/openai/configure", post(configure_openai))
        .route("/api/providers/claude/configure", post(configure_claude))
        .route("/api/providers/default", put(set_default).delete(remove))
        .route("/api/providers/claude-code/configure", post(configure_claude_code))
        .route("/api/providers/cli", get(cli).delete(remove))
        .route("/api/providers/cli/configure", post(configure_cli))
        .route("/api/providers/{name}", delete(remove))
        .route("/api/providers/endpoints", get(list_endpoints).post(save_endpoint).delete(remove))
        .route("/api/providers/endpoints/test", post(test_endpoint).delete(delete_endpoint))
        .route("/api/providers/endpoints/{id}", delete(delete_endpoint))
        .layer(axum::Extension(state))
}

type Area = axum::Extension<Arc<Providers>>;

fn parse(body: &Bytes) -> Option<Value> {
    serde_json::from_slice(body).ok()
}

fn refused(status: u16, error: &str) -> Response {
    Reply::json_status(status, json!({ "ok": false, "error": error }))
}

fn ok() -> Response {
    Reply::json(json!({ "ok": true }))
}

async fn list(axum::Extension(area): Area) -> Response {
    Reply::json(json!({ "providers": area.registry.list(), "default": area.registry.default_name() }))
}

async fn snapshot(axum::Extension(area): Area) -> Response {
    Reply::json(area.snapshot.snapshot())
}

async fn refresh(axum::Extension(area): Area, body: Bytes) -> Response {
    let body = parse(&body).unwrap_or(Value::Null);
    area.snapshot.refresh(body["provider"].as_str()).await;
    ok()
}

/// `Number(value)` for the values JSON holds.
fn number(value: &Value) -> f64 {
    match value {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::String(s) if trim(s).is_empty() => 0.0,
        Value::String(s) => trim(s).parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

struct ApiConfig {
    key: String,
    model: Option<String>,
    max_tokens: Option<f64>,
}

/// `parseApiConfig`.
fn parse_api_config(body: &Value) -> Result<ApiConfig, &'static str> {
    let body = body.as_object().ok_or("Invalid provider configuration.")?;
    let spaced = |s: &str| s.chars().any(|c| c.is_whitespace() || c == '\u{feff}');
    let key = body.get("apiKey").and_then(Value::as_str).filter(|k| {
        !trim(k).is_empty() && k.encode_utf16().count() <= 8192 && !spaced(trim(k))
    });
    let key = trim(key.ok_or("Enter a valid API key.")?).to_string();
    let model = match body.get("model").filter(|m| !m.is_null()) {
        None => None,
        Some(Value::String(m)) if m.encode_utf16().count() <= 200 && !spaced(trim(m)) => Some(trim(m).to_string()).filter(|m| !m.is_empty()),
        Some(_) => return Err("Invalid model."),
    };
    let max_tokens = body.get("maxTokens").filter(|m| !m.is_null()).map(number);
    if max_tokens.is_some_and(|n| n.fract() != 0.0 || !(1.0..=9_007_199_254_740_991.0).contains(&n)) {
        return Err("Invalid token limit.");
    }
    Ok(ApiConfig { key, model, max_tokens })
}

async fn configure_openai(area: Area, body: Bytes) -> Response {
    configure_api(area, ApiProviderName::Openai, body).await
}

async fn configure_claude(area: Area, body: Bytes) -> Response {
    configure_api(area, ApiProviderName::Claude, body).await
}

fn api_refusal(code: &str, message: &str) -> Response {
    Reply::json_status(400, json!({ "ok": false, "error": message, "code": code }))
}

/// A rejected key never replaces the working one (`configure-api-provider.ts`).
async fn configure_api(axum::Extension(area): Area, name: ApiProviderName, body: Bytes) -> Response {
    let Some(body) = parse(&body) else { return api_refusal("api_config_invalid", "Invalid provider configuration.") };
    let config = match parse_api_config(&body) {
        Ok(config) => config,
        Err(message) => return api_refusal("api_config_invalid", message),
    };
    let mut candidate = ProviderConfig::new(name.key()).with("apiKey", Some(config.key.clone())).with("model", config.model.clone());
    if let Some(max) = config.max_tokens {
        candidate.0.insert("maxTokens".into(), Value::from(max as u64));
    }
    let probe = match area.factory.instantiate(&candidate) {
        Ok(probe) => probe,
        // No adapter: nothing was tried, so nothing is said about the key.
        Err(error) => return refused(501, &error),
    };
    match probe.try_diagnose().await {
        Some(Ok(d)) if d.status == ProviderStatus::Ready => {}
        Some(Ok(d)) if d.status == ProviderStatus::Error => return api_refusal("api_key_rejected", "API key rejected. Check the key and provider permissions."),
        Some(Ok(_)) => return api_refusal("api_unreachable", "Provider is unreachable. Check the connection and try again."),
        _ => return api_refusal("api_unreachable", "Provider connection failed. Try again shortly."),
    }
    let storage = || api_refusal("api_credentials_storage", "Could not save the API connection on this server.");
    if save_api_provider_key(name, &config.key, &area.host.state_dir).is_err() {
        return storage();
    }
    let (model_column, tokens_column) = match name {
        ApiProviderName::Openai => ("openai_model", "openai_max_tokens"),
        ApiProviderName::Claude => ("claude_model", "claude_max_tokens"),
    };
    let mut patch = Vec::new();
    patch.extend(config.model.map(|m| (model_column, Sql::Text(m))));
    patch.extend(config.max_tokens.map(|n| (tokens_column, Sql::Integer(n as i64))));
    if settings::update(&area.host.db, patch).await.is_err() {
        return storage();
    }
    let applied = ProviderConfig::new(name.key()).with("apiKey", Some(config.key));
    if let Err(error) = area.registry.configure_direct(&applied) {
        eprintln!("[Providers] Failed to configure {}: {error}", name.key());
        return storage();
    }
    Reply::json(json!({ "ok": true, "provider": { "name": name.key(), "connected": true }, "persisted": true }))
}

async fn set_default(axum::Extension(area): Area, body: Bytes) -> Response {
    let Some(body) = parse(&body) else { return refused(400, "Failed to parse JSON") };
    let Some(name) = body["provider"].as_str().filter(|n| !n.is_empty()) else { return refused(400, "Missing 'provider' in request body") };
    // Validate first: a wrong name must not even reach the disk.
    if let Err(error) = area.registry.set_default(name) {
        return refused(400, &error);
    }
    // Written, not only held: without the row the choice is lost at the next reconnect.
    if let Err(error) = settings::update(&area.host.db, vec![("ai_provider", Sql::Text(name.into()))]).await {
        return refused(400, &error.to_string());
    }
    Reply::json(json!({ "ok": true, "default": name }))
}

/// `personOnlyBody`.
fn person_only_body(what: &str) -> Value {
    crate::wire::chat_around::person::Person::only_body(what)
}

fn truthy(value: &Value) -> bool {
    !matches!(value, Value::Null | Value::Bool(false)) && value.as_str() != Some("") && value.as_f64() != Some(0.0)
}

async fn configure_claude_code(axum::Extension(area): Area, body: Bytes) -> Response {
    let Some(body) = parse(&body) else { return refused(500, "Failed to parse JSON") };
    let Some(model) = body["model"].as_str().filter(|m| !m.is_empty()) else { return refused(400, "Missing 'model' in request body") };
    let mode = Some(&body["permissionMode"]).filter(|m| truthy(m));
    if let Some(mode) = mode {
        let asked = mode.as_str().map_or_else(|| mode.to_string(), str::to_string);
        let in_force = settings::claude_code_permission_mode(&settings::settings(&area.host.db)).unwrap_or_else(|| DEFAULT_PERMISSION_MODE.into());
        // `isVerifiedPerson` has nothing to verify with here: nobody passes as one.
        if claude_mode_loosens(&in_force, &asked) {
            return Reply::json_status(403, person_only_body("loosening the Claude Code permission mode"));
        }
    }
    let mut config = ProviderConfig::new("claude-code").with("model", Some(model.to_string()));
    let mode = mode.cloned().or_else(|| filled_env("CLAUDE_CODE_PERMISSION_MODE").map(Value::from));
    let workspace = Some(&body["defaultWorkspace"]).filter(|m| truthy(m)).cloned().or_else(|| filled_env("CLAUDE_CODE_WORKSPACE").map(Value::from));
    for (key, value) in [("permissionMode", mode), ("defaultWorkspace", workspace)] {
        if let Some(value) = value {
            config.0.insert(key.into(), value);
        }
    }
    match area.registry.register(&config) {
        Ok(provider) => Reply::json(json!({
            "ok": true,
            "provider": { "name": provider.name(), "connected": provider.connected(), "capabilities": provider.capabilities() },
        })),
        Err(error) => refused(500, &error),
    }
}

async fn detect(area: &Providers) -> Vec<Value> {
    let bins = area.bins.clone();
    tokio::task::spawn_blocking(move || bins.detect()).await.unwrap_or_default()
}

async fn cli(axum::Extension(area): Area) -> Response {
    Reply::json(json!({ "agents": detect(&area).await }))
}

async fn configure_cli(axum::Extension(area): Area, body: Bytes) -> Response {
    let body = parse(&body).unwrap_or(Value::Null);
    let Some(agent) = body["agent"].as_str().filter(|a| is_agent(a)).map(str::to_string) else { return refused(400, "Unknown agent.") };
    let typed = body["path"].as_str().map(str::to_string);
    let bins = area.bins.clone();
    let configured = tokio::task::spawn_blocking(move || {
        let path = bins.configure(&agent, typed.as_deref())?;
        bins.reset();
        Ok::<_, String>(path)
    })
    .await;
    let path = match configured {
        Ok(Ok(path)) => path,
        Ok(Err(error)) => return refused(400, &error),
        Err(error) => return refused(500, &error.to_string()),
    };
    // Waited for: the agent list of the answer is the one after registration.
    let (registry, sources) = (area.registry.clone(), area.sources());
    let booted = tokio::task::spawn_blocking(move || {
        let runtime = settings::agent_runtime(&sources.settings());
        init_providers(&registry, &sources, &runtime);
    });
    if let Err(error) = booted.await {
        eprintln!("[Providers] Re-init after CLI configure failed: {error}");
    }
    tokio::spawn(area.snapshot.refresh(None));
    Reply::json(json!({ "ok": true, "path": path, "agents": detect(&area).await }))
}

/// Bun reads the name as it sits in the path, still percent-encoded.
async fn remove(axum::Extension(area): Area, uri: Uri) -> Response {
    let name = uri.path().rsplit('/').next().unwrap_or("");
    if name == "topics" {
        // Not a shutdown: the turns of its sub-agents fail now, before it stops.
        match area.factory.app.upgrade().and_then(|app| app.services.find::<NativeSubagents>()) {
            Some(children) => {
                if let Err(error) = tokio::task::spawn_blocking(move || children.engine_removed()).await {
                    eprintln!("[providers] the sub-agents of the engine could not be told: {error}");
                }
            }
            None => eprintln!("[providers] not wired: server-native-agent::NativeSubagents, nativeEngineRemoved tells nobody"),
        }
    }
    area.registry.remove(name);
    ok()
}

// ---- configured endpoints ----

fn view(mut endpoint: Value, has_token: bool) -> Value {
    endpoint["hasToken"] = has_token.into();
    endpoint
}

async fn list_endpoints(axum::Extension(area): Area) -> Response {
    let listed: Vec<Value> = area.endpoints.with(|store| {
        let seen = |e: Value| {
            let token = e["id"].as_str().and_then(|id| store.read_secret(id)).is_some_and(|t| !t.is_empty());
            view(e, token)
        };
        store.list().into_iter().map(seen).collect()
    });
    Reply::json(json!({ "endpoints": listed }))
}

struct Probed {
    ok: bool,
    models: Vec<String>,
    error: Option<String>,
}

/// Probes an endpoint without registering it, so a bad one never lands.
async fn probe(area: &Providers, endpoint: &Value, token: Option<String>) -> Result<Probed, String> {
    let mut config = ProviderConfig::new("openai-compatible").with("token", token);
    config.0.insert("endpoint".into(), endpoint.clone());
    let provider = area.factory.instantiate(&config)?;
    provider.start();
    let diagnosis = provider.diagnose().await;
    let ready = diagnosis.as_ref().is_some_and(|d| d.status == ProviderStatus::Ready);
    let models = provider.list_models().await.and_then(Result::ok).unwrap_or_default();
    provider.stop().await;
    Ok(Probed { ok: ready, models, error: diagnosis.and_then(|d| d.last_error).filter(|_| !ready) })
}

fn sent_token(body: &Value) -> Option<String> {
    body["token"].as_str().map(str::to_string)
}

async fn test_endpoint(axum::Extension(area): Area, body: Bytes) -> Response {
    let body = parse(&body).unwrap_or(Value::Null);
    let endpoint = match validate(&body) {
        Ok(endpoint) => Value::Object(endpoint),
        Err(error) => return refused(400, &error),
    };
    let token = sent_token(&body).or_else(|| area.endpoints.with(|s| s.read_secret(endpoint["id"].as_str().unwrap_or(""))));
    match probe(&area, &endpoint, token).await {
        Ok(probed) => {
            let mut answer = json!({ "ok": probed.ok, "models": probed.models });
            if let Some(error) = probed.error {
                answer["error"] = error.into();
            }
            Reply::json_status(if probed.ok { 200 } else { 502 }, answer)
        }
        Err(error) => refused(500, &error),
    }
}

async fn save_endpoint(axum::Extension(area): Area, body: Bytes) -> Response {
    let body = parse(&body).unwrap_or(Value::Null);
    let endpoint = match validate(&body) {
        Ok(endpoint) => Value::Object(endpoint),
        Err(error) => return refused(400, &error),
    };
    let id = endpoint["id"].as_str().unwrap_or("").to_string();
    let bearer = endpoint["auth"] == "bearer";
    // An empty token keeps the stored one: the form never renders it.
    let token = sent_token(&body).filter(|t| !t.is_empty()).or_else(|| area.endpoints.with(|s| s.read_secret(&id)));
    if bearer && token.is_none() {
        return refused(400, "This endpoint needs a token.");
    }
    let probed = match probe(&area, &endpoint, token.clone()).await {
        Ok(probed) => probed,
        Err(error) => return refused(500, &error),
    };
    if !probed.ok {
        return refused(502, probed.error.as_deref().unwrap_or("The endpoint did not answer."));
    }
    let saved = area.endpoints.with(|store| {
        if let Some(token) = token.as_ref().filter(|_| bearer) {
            store.write_secret(&id, token)?;
        }
        if !bearer {
            store.delete_secret(&id)?;
        }
        store.save(endpoint.clone())
    });
    if let Err(error) = saved {
        return Reply::error(500, &error.to_string());
    }
    sync_direct_endpoint_providers(&EndpointSlots(&area.registry), &area.endpoints);
    Reply::json(json!({ "ok": true, "endpoint": view(endpoint, bearer), "models": probed.models }))
}

async fn delete_endpoint(axum::Extension(area): Area, uri: Uri, id: Option<Path<String>>) -> Response {
    let id = match id {
        Some(Path(id)) => id,
        None => uri.path().rsplit('/').next().unwrap_or("").to_string(),
    };
    let deleted = area.endpoints.with(|store| store.get(&id).map(|_| store.delete(&id).map(|_| ())));
    match deleted {
        None => refused(404, "No such endpoint."),
        Some(Err(error)) => Reply::error(500, &error.to_string()),
        Some(Ok(())) => {
            sync_direct_endpoint_providers(&EndpointSlots(&area.registry), &area.endpoints);
            ok()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn declared_agents_win_over_the_known_ones_and_broken_entries_are_counted() {
        let found = acp_agents(Some(r#"[{"command":"/x/goose","args":["acp",1]},{"name":"gemini","command":"g2"},{"name":"no"}]"#));
        let names: Vec<_> = found.merged.iter().map(|s| s["name"].as_str().unwrap_or("")).collect();
        assert_eq!((names, found.skipped), (vec!["gemini", "jcode", "goose"], 1));
        assert_eq!(found.declared, ["goose", "gemini"]);
        assert_eq!(acp_agents(Some("{")).skipped, 1);
    }

    #[test]
    fn an_api_config_is_checked_before_anything_is_tried() {
        let check = |v: Value| parse_api_config(&v).err();
        assert_eq!(check(json!({})), Some("Enter a valid API key."));
        assert_eq!(check(json!({ "apiKey": "a b" })), Some("Enter a valid API key."));
        assert_eq!(check(json!({ "apiKey": "k", "maxTokens": "0" })), Some("Invalid token limit."));
        assert_eq!(check(json!({ "apiKey": " k ", "maxTokens": "64", "model": "m" })), None);
    }
}
