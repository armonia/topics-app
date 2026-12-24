//! `native/server-mcp` in the server without Bun: `/api/mcp/*`,
//! `/api/agent-tools*`, `/api/topics-tools/call`, `/api/transcripts/import` and
//! `POST /api/tool-sources/park` (whose code lives in `server-context`).
//!
//! The MCP fleet and its sign-in belong to the native agent
//! (`wire/native_agent.rs`): they are only looked up here, and a route that needs
//! one answers 501 `not wired` while nobody put it in the registry.
//!
//! NOT SERVED: `GET /api/tool-sources`. Its weights come from the measure of a
//! transcript (`server-context::startup::measure`), which is private to that
//! crate, and from the usage index (`server/context/tool-usage.ts`), which no
//! crate has ported. It stays 501 until `server-context` serves it. The same
//! crate's other routes are not registered here.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::Query;
use axum::http::{header, HeaderMap};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_agents::env::Env as AgentsEnv;
use topics_server_agents_around::agents::agent_tools_settings as tool_settings;
use topics_server_agents_around::machine::cli_bin::{BinResolver, CliBinSpec};
use topics_server_agents_around::machine::detect_agents::AgentDetector;
use topics_server_agents_around::machine::process_env;
use topics_server_agents_around::ports::{AgentBinSettings, ForeignBins};
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::{dirs, Ctx, Db, Reply};
use topics_server_mcp::gateway::config as gateway_config;
use topics_server_mcp::held;
use topics_server_native_agent::mcp_host::{HostPorts, HostRoutes, MessageWriter, TopicsTable};
use topics_server_mcp::inventory;
use topics_server_mcp::{Bridge, BridgeArgs};
use topics_server_native_agent::mcp::{McpFleet, McpOAuth};
use topics_server_prompt::agents::{filter_by_name, parse_agent_tool_filter, resolve_agent_tool_filter, AgentFilters};

use crate::App;

/// Who writes `messages` for the transcript import (`saveLocalMessages`). The
/// owner of the message thread puts one in the registry; until then the import
/// answers 501.
pub(crate) struct TranscriptWriter(pub MessageWriter);

pub fn install(app: &Arc<App>) {
    let ports = Arc::new(HostPorts { root: app.root.clone(), home: app.ctx.home.clone() });
    app.services.put(ports.clone());
    // The Topics tools for the native agent (`ports::TopicsHandlers`).
    app.services.put(Arc::new(TopicsTable { ports }));
}

fn refusal(status: u16, message: &str) -> Response {
    Reply::error(status, message)
}

fn fleet(app: &App) -> Result<Arc<McpFleet>, Response> {
    app.services.find::<McpFleet>().ok_or_else(|| refusal(501, "not wired: server-native-agent::McpFleet"))
}

/// `req.json()`, `null` when the body is not JSON (`readJSON`).
fn body_json(body: &[u8]) -> Value {
    serde_json::from_slice(body.strip_prefix(b"\xef\xbb\xbf").unwrap_or(body)).unwrap_or(Value::Null)
}

/// `agentAuthOk`: the daemon token, read fresh.
fn agent_auth(env: &AgentsEnv, headers: &HeaderMap) -> bool {
    let said = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    topics_server_agents::settings::daemon_authorized(env, said(header::AUTHORIZATION.as_str()), said("x-daemon-token"))
}

fn daemon_refused() -> Response {
    refusal(401, "daemon token required")
}

/// `topicsAppBaseUrl()`: this server on the loopback, with the scheme it listens with.
fn base_url(app: &App) -> String {
    let certs = std::env::var_os("TOPICS_TLS_DIR").filter(|v| !v.is_empty()).map_or_else(|| app.root.join("certs"), std::path::PathBuf::from);
    let no_tls = std::env::var_os("NO_TLS").is_some_and(|v| !v.is_empty());
    let tls = !no_tls && certs.join("fullchain.pem").exists() && certs.join("key.pem").exists();
    format!("{}://127.0.0.1:{}", if tls { "https" } else { "http" }, app.port)
}

/// The `claude`, `codex` and `kimi` resolvers (`server/lib/{claude,codex,kimi}-bin.ts`).
struct Bins {
    claude: BinResolver,
    codex: BinResolver,
    kimi: BinResolver,
    settings: BinSettings,
}

impl Bins {
    fn new(db: Db) -> Self {
        let home = topics_server_agents_around::machine::cli_bin::cli_home(&process_env);
        let at = |rest: &str| format!("{home}/{rest}");
        let npm = topics_server_agents_around::machine::cli_bin::windows_npm_dir(&process_env);
        let spec = |agent_id, binary, env_var, windows: Vec<String>, posix: Vec<String>| {
            BinResolver::new(CliBinSpec { agent_id, binary, env_var, windows_dirs: windows, posix_paths: posix })
        };
        let claude = spec(
            "claude-code",
            "claude",
            "CLAUDE_BIN",
            vec![at(".local/bin"), at(".bun/bin"), npm.clone(), at("AppData/Local/Microsoft/WinGet/Links")],
            vec![at(".local/bin/claude"), at(".claude/local/claude"), "/opt/homebrew/bin/claude".into(), "/usr/local/bin/claude".into(), at(".bun/bin/claude"), at(".npm-global/bin/claude"), at(".local/share/claude/bin/claude")],
        );
        let codex = spec(
            "codex",
            "codex",
            "CODEX_BIN",
            vec![at(".local/bin"), at(".bun/bin"), npm.clone(), at("AppData/Local/Microsoft/WinGet/Links"), at("AppData/Local/Programs/codex")],
            vec!["/opt/homebrew/bin/codex".into(), "/usr/local/bin/codex".into(), "/Applications/Codex.app/Contents/Resources/codex".into(), at("Applications/Codex.app/Contents/Resources/codex"), at(".bun/bin/codex"), at(".local/bin/codex"), at(".npm-global/bin/codex")],
        );
        let kimi = spec(
            "kimi-code",
            "kimi",
            "KIMI_BIN",
            vec![at(".kimi-code/bin"), at(".local/bin"), at(".bun/bin"), npm],
            vec![at(".kimi-code/bin/kimi"), "/opt/homebrew/bin/kimi".into(), "/usr/local/bin/kimi".into(), at(".local/bin/kimi"), at(".bun/bin/kimi")],
        );
        Self { claude, codex, kimi, settings: BinSettings(db) }
    }
}

impl ForeignBins for Bins {
    fn claude_bin(&self) -> Option<String> {
        self.claude.resolve(&self.settings, &process_env)
    }
    fn codex_bin(&self) -> Option<String> {
        self.codex.resolve(&self.settings, &process_env)
    }
    fn kimi_bin(&self) -> Option<String> {
        self.kimi.resolve(&self.settings, &process_env)
    }
    fn reset_bin_caches(&self) {
        self.claude.reset_cache();
        self.codex.reset_cache();
        self.kimi.reset_cache();
    }
}

/// The `agentBinPaths` setting, read only: this route never writes it.
struct BinSettings(Db);

impl AgentBinSettings for BinSettings {
    fn agent_bin_paths(&self) -> Option<String> {
        self.0
            .read_blocking(|db: &Connection| db.query_row("SELECT agent_bin_paths FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0)).optional())
            .ok()
            .flatten()
            .flatten()
    }
    fn set_agent_bin_paths(&self, _: Option<String>) {}
}

/// Only the folders are asked of `server-context` for the park of a gateway child.
struct ParkHost(topics_server_context::Paths);

impl topics_server_context::Host for ParkHost {
    fn paths(&self) -> &topics_server_context::Paths {
        &self.0
    }
    fn read<T>(&self, _: impl FnOnce(&Connection) -> T) -> Option<T> {
        None
    }
    fn write<T>(&self, _: impl FnOnce(&mut Connection) -> T) -> Option<T> {
        None
    }
    fn publish(&self, _: Value) {}
    fn declared_windows(&self) -> std::collections::HashMap<String, u64> {
        Default::default()
    }
}

async fn park(state: Arc<topics_server_context::State>, ctx: Ctx, body: Bytes) -> Response {
    let paths = topics_server_context::Paths::resolve(ctx.home.clone(), ctx.data_dir.clone(), |name| std::env::var(name).ok());
    let request = topics_server_context::Request {
        method: "POST".into(),
        path: "/api/tool-sources/park".into(),
        body: body.to_vec(),
        guest: ctx.caller.role == Some(topics_server_core::Role::Guest),
        ..Default::default()
    };
    // It calls the gateway over HTTP: off the threads that move bytes.
    match tokio::task::spawn_blocking(move || state.handle(&ParkHost(paths), &request)).await {
        Ok(Some(reply)) => Reply::json_status(reply.status, reply.body),
        _ => refusal(500, "Internal Server Error"),
    }
}

/// `readGatewaySettings` and its `PUT`.
fn gateway_settings(method_put: bool, body: &[u8]) -> Response {
    let dir = dirs::app_data_dir();
    let current = gateway_config::read_settings(&dir);
    if !method_put {
        return Reply::json(current.to_value());
    }
    let body = body_json(body);
    let text = |key: &str, now: String| body.get(key).and_then(Value::as_str).map_or(now, str::to_string);
    let idle = topics_server_agents::js::to_number(body.get("idleParkMinutes"));
    let next = gateway_config::Settings {
        children: body
            .get("children")
            .and_then(Value::as_array)
            .map(|all| all.iter().filter(|c| c.get("name").and_then(Value::as_str).is_some_and(|n| !n.is_empty())).cloned().collect())
            .unwrap_or(current.children),
        skills_dir: text("skillsDir", current.skills_dir),
        distilled_dir: text("distilledDir", current.distilled_dir),
        idle_park_minutes: if body.get("idleParkMinutes").is_some() && idle.is_finite() && idle >= 0.0 { idle } else { current.idle_park_minutes },
    };
    match gateway_config::write_settings(&dir, &next) {
        Ok(()) => Reply::json(next.to_value()),
        Err(e) => refusal(500, &e.to_string()),
    }
}

async fn fleet_status(app: Arc<App>, query: Vec<(String, String)>) -> Response {
    let fleet = match fleet(&app) {
        Ok(fleet) => fleet,
        Err(refused) => return refused,
    };
    let param = |name: &str| query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
    if param("peek") != Some("1") {
        fleet.ensure().await;
    }
    let mut status = fleet.status();
    if let Some(agent) = param("agent").filter(|a| !a.is_empty()) {
        let settings = tool_settings::read_agent_tools_settings(&dirs::app_data_dir());
        let filters: AgentFilters = serde_json::from_value(Value::Object(settings.agent_filters)).unwrap_or_default();
        let filter = resolve_agent_tool_filter(Some(agent), &filters);
        if let Some(servers) = status.get_mut("servers").and_then(Value::as_array_mut) {
            let named: Vec<(String, Value)> = std::mem::take(servers).into_iter().map(|s| (s["name"].as_str().unwrap_or("").to_string(), s)).collect();
            *servers = filter_by_name(&filter, named, |s| &s.0).into_iter().map(|s| s.1).collect();
        }
    }
    Reply::json(status)
}

async fn mcp_call(app: Arc<App>, env: Arc<AgentsEnv>, headers: HeaderMap, body: Bytes) -> Response {
    if !agent_auth(&env, &headers) {
        return daemon_refused();
    }
    let body = body_json(&body);
    let Some(name) = body.get("name").and_then(Value::as_str) else { return refusal(400, "name required") };
    let fleet = match fleet(&app) {
        Ok(fleet) => fleet,
        Err(refused) => return refused,
    };
    fleet.ensure().await;
    let input = body.get("input").and_then(Value::as_object).cloned().unwrap_or_default();
    let result = fleet.execute(name, &input).await;
    Reply::json(json!({ "result": result, "specs": fleet.tool_specs() }))
}

async fn topics_call(app: Arc<App>, env: Arc<AgentsEnv>, headers: HeaderMap, body: Bytes) -> Response {
    if !agent_auth(&env, &headers) {
        return daemon_refused();
    }
    let body = body_json(&body);
    let text = |key: &str| body.get(key).and_then(Value::as_str);
    let Some(name) = text("name") else { return refusal(400, "name required") };
    let Some(session_key) = text("sessionKey").filter(|k| !k.is_empty()) else { return refusal(400, "sessionKey required") };
    let input = body.get("input").filter(|i| i.is_object() || i.is_array()).cloned().unwrap_or_else(|| Value::Object(Map::new()));
    // The origin and the home are this server's, never the caller's.
    let args = BridgeArgs {
        base_url: base_url(&app),
        session_key: session_key.to_string(),
        topics_home: Some(dirs::topics_home()),
        profile: text("profile").map(str::to_string),
        call_id: text("callId").filter(|c| !c.is_empty()).map(str::to_string),
    };
    let ports = app.services.get::<HostPorts>();
    held::call_topics_tool(Arc::new(Bridge::new(args, ports)), name.to_string(), input)
}

async fn inventory_of(app: Arc<App>, env: Arc<AgentsEnv>, bins: Arc<(AgentDetector, Bins)>, ctx: Ctx, query: Vec<(String, String)>) -> Response {
    let fleet = match fleet(&app) {
        Ok(fleet) => fleet,
        Err(refused) => return refused,
    };
    fleet.ensure().await;
    let status = fleet.status();
    let specs: Vec<Value> = fleet.tool_specs().into_iter().filter_map(|s| serde_json::to_value(s).ok()).collect();
    let built = tokio::task::spawn_blocking(move || {
        let param = |name: &str| query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
        let settings = serde_json::to_value(tool_settings::read_agent_tools_settings(&dirs::app_data_dir())).ok()?;
        let clis: Vec<Value> = bins.0.detect_agents(&bins.1.settings, &bins.1, &process_env).iter().map(|a| a.to_json()).collect();
        let roster = topics_server_agents::registry::agents(&env)?;
        let agents: Vec<(String, String)> = roster
            .as_array()?
            .iter()
            .map(|a| (a["id"].as_str().unwrap_or("").to_string(), a["name"].as_str().unwrap_or("").to_string()))
            .collect();
        Some(inventory::build(&inventory::Inputs {
            home: &ctx.home,
            project_dir: param("project"),
            settings: &settings,
            fleet: &status,
            clis: &clis,
            agents: &agents,
            tool_specs: &specs,
            agent_id: param("agent"),
        }))
    })
    .await;
    match built {
        Ok(Some(inventory)) => Reply::json(inventory),
        _ => refusal(500, "Internal Server Error"),
    }
}

async fn remount(app: &App) {
    match app.services.find::<McpFleet>() {
        Some(fleet) => fleet.remount().await,
        None => eprintln!("[mcp] not wired: server-native-agent::McpFleet, nothing to remount"),
    }
}

async fn tools_settings(app: Arc<App>, body: Bytes) -> Response {
    let body = body_json(&body);
    let dir = dirs::app_data_dir();
    let mut parked = tool_settings::read_agent_tools_settings(&dir).parked_mcp;
    if let Some(name) = body.get("park").and_then(Value::as_str) {
        parked.push(name.to_string());
    }
    if let Some(name) = body.get("mount").and_then(Value::as_str) {
        parked.retain(|p| p != name);
    }
    let mut next = Map::new();
    next.insert("parkedMcp".into(), json!(parked));
    for key in ["extraMcpFiles", "extraSkillDirs"] {
        if let Some(list) = body.get(key).filter(|v| v.is_array()) {
            next.insert(key.into(), list.clone());
        }
    }
    let saved = match tool_settings::write_agent_tools_settings(&dir, &Value::Object(next)) {
        Ok(saved) => saved,
        Err(e) => return refusal(500, &e.to_string()),
    };
    remount(&app).await;
    Reply::json(saved)
}

async fn agent_filter(body: Bytes) -> Response {
    let body = body_json(&body);
    let agent = body.get("agent").and_then(Value::as_str).map_or("", topics_server_agents::js::trim);
    if agent.is_empty() {
        return refusal(400, "agent required");
    }
    let filter = match parse_agent_tool_filter(&body) {
        Ok(filter) => filter,
        Err(e) => return refusal(400, &e),
    };
    let filter = match serde_json::to_value(filter) {
        Ok(filter) => filter,
        Err(e) => return refusal(500, &e.to_string()),
    };
    match tool_settings::write_agent_tool_filter(&dirs::app_data_dir(), agent, &filter) {
        Ok(saved) => Reply::json(saved),
        Err(e) => refusal(400, &e.to_string()),
    }
}

async fn refresh(app: Arc<App>) -> Response {
    match fleet(&app) {
        Ok(fleet) => {
            fleet.remount().await;
            Reply::json(fleet.status())
        }
        Err(refused) => refused,
    }
}

/// Answers before the sign-in happens: the callback listener waits on its own.
async fn oauth_start(app: Arc<App>, body: Bytes) -> Response {
    let body = body_json(&body);
    let server = body.get("server").and_then(Value::as_str).map_or("", topics_server_agents::js::trim);
    if server.is_empty() {
        return refusal(400, "a server name is required");
    }
    let oauth = match app.services.find::<McpOAuth>() {
        Some(oauth) => oauth,
        None => match app.services.find::<McpFleet>() {
            Some(fleet) => Arc::new(fleet.oauth().clone()),
            None => return refusal(501, "not wired: server-native-agent::McpOAuth"),
        },
    };
    match oauth.start_authorization(server).await {
        Ok(started) => {
            let app = app.clone();
            let completion = started.completion;
            tokio::spawn(async move {
                if completion.await {
                    remount(&app).await;
                }
            });
            Reply::json(json!({ "authorizeUrl": started.authorize_url }))
        }
        // What failed is the talk with somebody else's authorization server.
        Err(e) => refusal(502, &e),
    }
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let env = Arc::new(AgentsEnv::from_process(app.root.clone()));
    let bins = Arc::new((AgentDetector::new(&process_env), Bins::new(app.ctx.db.clone())));

    let auth = {
        let env = env.clone();
        Arc::new(move |headers: &HeaderMap| agent_auth(&env, headers))
    };
    let writer: MessageWriter = {
        // Weak: the router lives inside the server it points to.
        let app = Arc::downgrade(app);
        Arc::new(move |key: &str, messages: Vec<Value>| match app.upgrade().and_then(|app| app.services.find::<TranscriptWriter>()) {
            Some(writer) => (writer.0)(key, messages),
            None => Err("not wired: server-prompt::Thread::save_local_messages".into()),
        })
    };
    let slice = topics_server_mcp::routes::router(app.services.get::<HostPorts>(), Arc::new(HostRoutes { auth, writer }));

    let settings = |put: bool| {
        let env = env.clone();
        move |headers: HeaderMap, body: Bytes| async move {
            if !agent_auth(&env, &headers) {
                return daemon_refused();
            }
            gateway_settings(put, &body)
        }
    };
    let status = {
        let app = app.clone();
        get(move |Query(query): Query<Vec<(String, String)>>| fleet_status(app, query))
    };
    let call = {
        let (app, env) = (app.clone(), env.clone());
        post(move |headers: HeaderMap, body: Bytes| mcp_call(app, env, headers, body))
    };
    let topics = {
        let (app, env) = (app.clone(), env.clone());
        post(move |headers: HeaderMap, body: Bytes| topics_call(app, env, headers, body))
    };
    let tools = {
        let (app, env) = (app.clone(), env.clone());
        get(move |ctx: Ctx, Query(query): Query<Vec<(String, String)>>| inventory_of(app, env, bins, ctx, query))
    };
    let saved = {
        let app = app.clone();
        post(move |body: Bytes| tools_settings(app, body))
    };
    let refreshed = {
        let app = app.clone();
        post(move || refresh(app))
    };
    let signin = {
        let app = app.clone();
        post(move |body: Bytes| oauth_start(app, body))
    };
    let parking = Arc::new(topics_server_context::State::default());

    slice
        .route("/api/mcp/gateway/settings", get(settings(false)).put(settings(true)))
        .route("/api/mcp/fleet", status)
        .route("/api/mcp/call", call)
        .route("/api/mcp/fleet/refresh", refreshed)
        .route("/api/mcp/oauth/start", signin)
        .route("/api/topics-tools/call", topics)
        .route("/api/agent-tools", tools)
        .route("/api/agent-tools/settings", saved)
        .route("/api/agent-tools/agent-filter", post(agent_filter))
        .route("/api/tool-sources/park", post(move |ctx: Ctx, body: Bytes| park(parking, ctx, body)))
}

pub fn start(_app: &Arc<App>) {}
