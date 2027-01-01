//! `native/server-people` in the server without Bun: access, account, people and
//! profile. The library decides; here is the request off the wire, what the
//! neighbours know, and what a decision asks of them.
//!
//! The gate has already run. Frames leave by `ctx.events`.

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use axum::body::Body;
use axum::extract::Request;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::rusqlite::{Connection, Result};
use topics_server_core::{dirs, js, Ctx, Reply};
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle as Dispatcher;
use topics_server_fleet::api::nodes::CapabilityRevoker;
use topics_server_fleet::machine::store::MachineStore;
use topics_server_fleet::primary::role::{PairingClaim, PrimaryRole};
use topics_server_people as people;
use topics_server_people::solo::{self, account, agent_start, github, Ask, Done, Effect, Here, Pairing};
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_system_around::api::{LicenseRequest, LicenseService};

use crate::App;

/// The sockets of the app, held by the hub. Its wiring registers them; until
/// then no socket is served, and nothing can be closed or told.
pub trait DeviceSockets: Send + Sync {
    fn connected(&self, device_id: &str) -> bool;
    fn send(&self, device_id: &str, frame: &Value);
    fn close(&self, device_id: &str);
}

pub struct DeviceSocketsPort(pub Arc<dyn DeviceSockets>);

/// The state of this area: what Bun kept in its memory.
struct People {
    pairing: Pairing,
    client: people::solo::reqwest::Client,
    github_api: String,
    relay: OnceLock<Relay>,
    license: OnceLock<LicenseService>,
    /// The public listeners speak TLS (`server-rs/src/config.rs`).
    tls: bool,
}

#[derive(Clone, Default)]
struct Relay {
    base_url: Option<String>,
    relay_id: String,
    installation_id: String,
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

fn environment() -> std::collections::HashMap<String, String> {
    std::env::vars().collect()
}

impl People {
    fn new(root: &std::path::Path) -> Self {
        let certs = var("TOPICS_TLS_DIR").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| root.join("certs"));
        let tls = var("NO_TLS").is_none_or(|v| v.is_empty()) && certs.join("fullchain.pem").is_file() && certs.join("key.pem").is_file();
        Self {
            pairing: Pairing::default(),
            client: crate::outbound_client::client(),
            github_api: github::API.to_string(),
            relay: OnceLock::new(),
            license: OnceLock::new(),
            tls,
        }
    }

    /// `leggiRelayConfig`, read once as Bun reads it at boot.
    fn relay(&self, app: &App) -> &Relay {
        self.relay.get_or_init(|| {
            let state = dirs::state_dir(&app.root);
            let env: topics_server_shared::api::Env = environment().into_iter().collect();
            let secrets = PathBuf::from(topics_server_shared::server::data_dir::resolve_secrets_dir(&state.to_string_lossy(), &env, ""));
            let folders = topics_server_relay::config::Dirs { state, secrets };
            let warn = |line: &str| eprintln!("{line}");
            match topics_server_relay::config::read_relay_config(var("TOPICS_RELAY_URL").as_deref(), &folders, &warn) {
                Ok(c) => Relay { base_url: c.base_url, relay_id: c.relay_id, installation_id: c.installation_id },
                Err(_) => {
                    eprintln!("[relay] no identity: no random source");
                    Relay::default()
                }
            }
        })
    }

    /// The licence service of the system wiring, or this area's own reader of the same token.
    fn license<'a>(&'a self, app: &'a App, shared: &'a Option<Arc<LicenseService>>) -> &'a LicenseService {
        match shared {
            Some(service) => service,
            None => self.license.get_or_init(|| LicenseService::new(dirs::state_dir(&app.root), environment(), self.relay(app).installation_id.clone())),
        }
    }
}

/// Owned by one request, so that it can travel to the database thread.
struct Around {
    app: Arc<App>,
    people: Arc<People>,
}

impl Around {
    fn handle(&self, db: &Connection, ask: &Ask) -> Option<Done> {
        let people = &self.people;
        let shared = self.app.services.find::<LicenseService>();
        let license = people.license(&self.app, &shared);
        let relay = people.relay(&self.app);
        let entitlement = license.state(js::now_ms() as f64);
        let base_url = topics_server_system_around::security::license::granted_base_url(relay.base_url.as_deref(), &entitlement);
        let sockets = self.app.services.find::<DeviceSocketsPort>();
        let connected = |id: &str| sockets.as_ref().is_some_and(|s| s.0.connected(id));
        let seat = |members: i64| topics_server_system_around::api::allowed(&entitlement, LicenseRequest::AddPersonToGroup { live_members: members as f64 });
        let share_key = || topics_server_relay::crypto::new_key().ok();
        let channel = self.app.services.find::<PrimaryRole>().and_then(|role| role.channel()).map(|c| (c.device_id, c.machine_id));
        let here = Here {
            now_ms: js::now_ms(),
            pairing: &people.pairing,
            relay_base_url: base_url,
            relay_id: &relay.relay_id,
            // The relay client, when wired, is the only one that knows; without it nothing is connected.
            relay_connected: false,
            seat: &seat,
            connected: &connected,
            channel,
            share_key: &share_key,
        };
        solo::handle(db, &here, ask)
    }
}

fn apply(app: &App, ctx: &Ctx, effects: Vec<Effect>) {
    for effect in effects {
        match effect {
            Effect::Publish(frame) => ctx.events.publish(frame),
            // The hub puts its port at install, and no request comes before every install.
            Effect::ToDevice(device, frame) => app.services.get::<DeviceSocketsPort>().0.send(&device, &frame),
            Effect::CloseDevice(device) => app.services.get::<DeviceSocketsPort>().0.close(&device),
            Effect::RecordChannel { device_id, machine_id, epoch } => match app.services.find::<PrimaryRole>() {
                Some(role) => {
                    match role.record_channel(&PairingClaim { device_id, machine_id: machine_id.clone(), epoch }) {
                        Ok(()) => crate::wire::fleet::machines::paired_as_node(app, &role, &machine_id),
                        Err(error) => eprintln!("[primary] channel not recorded: {error}"),
                    }
                }
                // Only when the machines area failed to start, which it has said.
                None => eprintln!("[primary] channel not recorded: the machines area did not start"),
            },
        }
    }
}

fn respond(status: u16, body: Body, content_type: Option<&'static str>, cache: Option<&'static str>) -> Response {
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    if let Some(value) = content_type {
        response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(value));
    }
    if let Some(value) = cache {
        response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static(value));
    }
    response
}

fn done_response(done: Done) -> Response {
    let cache = done.no_store.then_some("no-store");
    let mut response = respond(done.status, Body::from(js::stringify(&done.body)), Some("application/json"), cache);
    if let Some(cookie) = done.set_cookie.and_then(|c| HeaderValue::from_str(&c).ok()) {
        response.headers_mut().insert(header::SET_COOKIE, cookie);
    }
    response
}

fn internal() -> Response {
    Reply::error(500, "Internal Server Error")
}

fn not_found() -> Response {
    respond(404, Body::from("Not Found"), Some("text/plain;charset=utf-8"), None)
}

/// The request as the library reads it. `None`: a body that never arrived.
async fn read(ctx: &Ctx, tls: bool, req: Request) -> Option<Ask> {
    let (parts, body) = req.into_parts();
    let header = |name: &str| parts.headers.get(name).map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned());
    let body = axum::body::to_bytes(body, 1024 * 1024).await.ok()?;
    let caller = &ctx.caller;
    // A tunnel that only has the plain listener never carries TLS.
    let plain_tunnel = caller.via_tunnel && var("TOPICS_TUNNEL_PORT").is_none_or(|v| v.is_empty());
    Some(Ask {
        method: parts.method.as_str().to_string(),
        path: parts.uri.path().to_string(),
        query: parts.uri.query().map(str::to_string),
        cookie: header("cookie"),
        user_agent: header("user-agent"),
        machine_id: header("x-topics-machine-id"),
        epoch: header("x-topics-primary-epoch"),
        // Through the tunnel a loopback peer is the relay on this computer, not who asked.
        ip: (!(caller.via_tunnel && caller.is_loopback())).then(|| caller.address.to_string()),
        device_id: caller.device.clone(),
        owner: caller.role.map(|_| caller.is_owner()),
        loopback: !caller.via_tunnel && caller.is_loopback(),
        secure: tls && !plain_tunnel,
        body: serde_json::from_slice(&body).ok(),
    })
}

/// A read, or a write when the method can change something.
async fn run<T: Send + 'static>(ctx: &Ctx, writes: bool, work: impl FnOnce(&Connection) -> Result<T> + Send + 'static) -> Option<T> {
    let done = if writes { ctx.db.write(work).await } else { ctx.db.read(work).await };
    done.map_err(|error| eprintln!("[people] database: {error}")).ok()
}

/// What `crate::handle` of the library answers: the reads, follows and friendships.
async fn answered(ctx: &Ctx, ask: &Ask, github: Option<Value>) -> Option<people::Outcome> {
    let ask = ask.clone();
    run(ctx, ask.method != "GET", move |db| {
        let env = people::Env { account_url: var("TOPICS_ACCOUNT_URL"), now_ms: js::now_ms(), github };
        let request = people::Request {
            method: &ask.method,
            path: &ask.path,
            query: ask.query.as_deref(),
            device_id: ask.device_id.as_deref(),
            loopback: ask.loopback,
            cookie: ask.cookie.as_deref(),
        };
        Ok(people::handle(db, &env, &request))
    })
    .await
}

/// `profiloGitHub`: the fresh copy, or GitHub asked and the cache written.
async fn github_profile(around: &Around, ctx: &Ctx, login: String) -> Value {
    let now = js::now_ms();
    let asked = login.clone();
    if let Some(Some(fresh)) = run(ctx, false, move |db| Ok(github::fresh(db, &asked, now))).await {
        return fresh;
    }
    let fetched = github::fetch(&around.people.client, &around.people.github_api, &login, now).await;
    run(ctx, true, move |db| Ok(github::store(db, &login, &fetched, now))).await.unwrap_or(Value::Null)
}

/// The login of the person a profile path names.
async fn login_of(ctx: &Ctx, path: &str) -> Option<String> {
    let id = people::solo::decode(path.strip_prefix("/api/people/")?)?;
    run(ctx, false, move |db| {
        db.query_row("SELECT github_login FROM people WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0))
    })
    .await
    .flatten()
}

// ── The account: the two routes that call the service, and unlinking.

fn refusal(code: &str, status: u16) -> Response {
    Reply::json_status(status, json!({ "ok": false, "code": code }))
}

/// `{ ok: true, ...state }`, the state read as `GET` reads it.
async fn account_state(ctx: &Ctx, ask: &Ask) -> Response {
    let get = Ask { method: "GET".into(), path: "/api/auth/account".into(), ..ask.clone() };
    match answered(ctx, &get, None).await {
        Some(people::Outcome::Answer(people::Reply { body: people::Body::Json(Value::Object(state)), .. })) => {
            let mut out = serde_json::Map::new();
            out.insert("ok".into(), true.into());
            out.extend(state);
            Reply::json(Value::Object(out))
        }
        _ => internal(),
    }
}

async fn account_route(around: &Around, ctx: &Ctx, ask: Ask) -> Response {
    let device = ask.device_id.clone();
    let now = js::now_ms();
    if ask.method == "DELETE" {
        let unlinked = run(ctx, true, move |db| Ok(account::unlink(db, account::acting_person(db, device.as_deref()).as_deref(), now))).await;
        return match unlinked {
            Some(Ok(())) => account_state(ctx, &ask).await,
            Some(Err(code)) => refusal(code, 409),
            None => internal(),
        };
    }
    let text = |key: &str| ask.body.as_ref().and_then(|b| b.get(key)).and_then(Value::as_str);
    let Some(address) = text("email").and_then(account::email) else { return refusal("invalid_email", 400) };
    let base = account::service_url(var("TOPICS_ACCOUNT_URL").as_deref());
    let installation = around.people.relay(&around.app).installation_id.clone();
    let client = &around.people.client;
    if ask.path.ends_with("/code") {
        return match account::request_code(client, base.as_deref(), &installation, &address).await {
            Ok(expires) => Reply::json(json!({ "ok": true, "expiresAt": expires })),
            Err(code) => refusal(code, 409),
        };
    }
    let Some(code) = text("code").map(|c| c.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')).filter(|c| !c.is_empty()) else {
        return refusal("bad_code", 400);
    };
    let identity = match account::verify_code(client, base.as_deref(), &installation, &address, code).await {
        Ok(identity) => identity,
        Err(code) => return refusal(code, 409),
    };
    let linked = run(ctx, true, move |db| Ok(account::link(db, &identity, account::acting_person(db, device.as_deref()).as_deref(), now))).await;
    match linked {
        Some(Ok(_)) => account_state(ctx, &ask).await,
        Some(Err(code)) => refusal(code, 409),
        None => internal(),
    }
}

// ── Agent start: what the neighbours know is gathered first.

/// `git -C <path> remote get-url origin`.
async fn repository_key(ctx: &Ctx, project_id: String) -> Option<String> {
    let path = run(ctx, false, move |db| Ok(agent_start::project_path(db, &project_id))).await??;
    let mut command = tokio::process::Command::new("git");
    command.args(["-C", &path, "remote", "get-url", "origin"]).stdin(std::process::Stdio::null()).kill_on_drop(true);
    let out = tokio::time::timeout(std::time::Duration::from_secs(30), command.output()).await.ok()?.ok()?;
    out.status.success().then(|| agent_start::repository_key(&String::from_utf8_lossy(&out.stdout)))?
}

async fn local_machine(app: &App) -> Option<String> {
    let machine = app.services.find::<MachineStore>()?.upsert_local().await.ok()?;
    machine.id.as_str().map(str::to_string)
}

/// The longest a request waits for a provider that is still being probed.
const WARM_UP_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// The models a card can run on. Right after boot every provider is still
/// `loading` and the list is empty, which would refuse a grant that is fine a
/// moment later: only then the probe in flight is waited for.
async fn task_models(app: &App) -> Option<Vec<String>> {
    let manager = app.services.find::<SnapshotManager>()?;
    let read = || {
        let snapshot = manager.snapshot();
        let loading = snapshot["providers"].as_array().into_iter().flatten().any(|p| p["status"] == "loading");
        let parsed = serde_json::from_value(snapshot).ok()?;
        Some((topics_server_tasks::pure::task_coding_models::available_task_models(Some(&parsed)), loading))
    };
    let (models, loading) = read()?;
    if !models.is_empty() || !loading {
        return Some(models);
    }
    // Concurrent callers share the probe; a slow one is left running.
    let _ = tokio::time::timeout(WARM_UP_WAIT, manager.refresh(None)).await;
    read().map(|(models, _)| models)
}

/// `onCapabilityRevoked`: stops the runs of a capability here and says how
/// many, then revokes it on the node that holds it. Runs with nobody to stop
/// them are an error, never a zero.
async fn stop_runs(app: &App, ctx: &Ctx, capability: String) -> std::result::Result<usize, String> {
    let canceled = stop_local_runs(app, ctx, &capability).await;
    // The node is told even when the runs here could not be stopped.
    if let Some(remote) = app.services.find::<CapabilityRevoker>() {
        (remote.0)(capability).await?;
    }
    canceled
}

/// The half of a revocation that is this computer's: the queue and the runs.
/// Every road that revokes a capability goes through it.
pub(crate) async fn stop_local_runs(app: &App, ctx: &Ctx, capability: &str) -> std::result::Result<usize, String> {
    match app.services.find::<Dispatcher>() {
        Some(dispatcher) => dispatcher.revoke_delegated_capability(capability).await,
        None => {
            let asked = capability.to_string();
            match run(ctx, false, move |db| agent_start::runs_of(db, &asked)).await {
                Some(0) => Ok(0),
                _ => Err("not wired: server-dispatcher::engine::Handle::revoke_delegated_capability".into()),
            }
        }
    }
}

async fn capabilities_route(around: &Around, ctx: &Ctx, ask: Ask) -> Response {
    let asked = ask.clone();
    if !run(ctx, false, move |db| Ok(agent_start::owner(db, &asked).is_some())).await.unwrap_or(false) || ask.method == "DELETE" {
        // A stranger learns nothing that has to be gathered, and revoking needs none of it.
        if ask.method != "DELETE" {
            let refused = run(ctx, false, move |db| Ok(agent_start::capabilities(db, js::now_ms(), &ask, &Default::default()))).await;
            return refused.map_or_else(internal, done_response);
        }
        let asked = ask.clone();
        let Some((mut done, revoked)) = run(ctx, true, move |db| Ok(agent_start::delete_capability(db, js::now_ms(), &asked))).await else { return internal() };
        apply(&around.app, ctx, std::mem::take(&mut done.effects));
        if let Some(capability) = revoked {
            match stop_runs(&around.app, ctx, capability).await {
                Ok(canceled) => done.body["canceledRuns"] = canceled.into(),
                Err(error) => return Reply::error(500, &error),
            }
        }
        return done_response(done);
    }
    let from_query = ask.query.as_deref().and_then(|q| form_value(q, "projectId"));
    let from_body = ask.body.as_ref().and_then(|b| b.get("projectId")).and_then(Value::as_str).map(str::to_string);
    let project = if ask.method == "GET" { from_query } else { from_body };
    let facts = agent_start::Facts {
        local_machine: local_machine(&around.app).await,
        task_models: task_models(&around.app).await,
        repository_key: match project.filter(|p| !p.is_empty()) {
            Some(project) => repository_key(ctx, project).await,
            None => None,
        },
    };
    let now = js::now_ms();
    if ask.method == "GET" {
        let done = run(ctx, false, move |db| Ok(agent_start::capabilities(db, now, &ask, &facts))).await;
        return done.map_or_else(internal, done_response);
    }
    let Some((mut done, replaced)) = run(ctx, true, move |db| Ok(agent_start::put_capability(db, now, &ask, &facts))).await else { return internal() };
    for capability in replaced {
        if let Err(error) = stop_runs(&around.app, ctx, capability).await {
            return Reply::error(500, &error);
        }
    }
    apply(&around.app, ctx, std::mem::take(&mut done.effects));
    done_response(done)
}

/// `url.searchParams.get(name)`.
fn form_value(query: &str, name: &str) -> Option<String> {
    people::solo::query_value(Some(query), name)
}

// ── The door.

async fn answer(around: Arc<Around>, ctx: Ctx, req: Request) -> Response {
    let Some(ask) = read(&ctx, around.people.tls, req).await else { return internal() };
    if ask.path.starts_with("/api/auth/") {
        for frame in around.people.pairing.sweep(js::now_ms()) {
            ctx.events.publish(frame);
        }
    }
    let mut outcome = answered(&ctx, &ask, None).await;
    if outcome == Some(people::Outcome::RefreshGitHub) {
        let github = match login_of(&ctx, &ask.path).await {
            Some(login) => github_profile(&around, &ctx, login).await,
            None => Value::Null,
        };
        outcome = answered(&ctx, &ask, Some(github)).await;
    }
    match outcome {
        Some(people::Outcome::Answer(reply)) => {
            let content_type = reply.content_type();
            return respond(reply.status, Body::from(reply.bytes()), Some(content_type), reply.cache_control);
        }
        Some(people::Outcome::Delegate) => {}
        _ => return internal(),
    }
    match (ask.method.as_str(), ask.path.as_str()) {
        ("POST", "/api/auth/account/code" | "/api/auth/account/verify") | ("DELETE", "/api/auth/account") => return account_route(&around, &ctx, ask).await,
        ("GET" | "POST" | "DELETE", "/api/auth/agent-start-capabilities") => return capabilities_route(&around, &ctx, ask).await,
        ("GET", "/api/auth/shared") => {
            // The local machine is asked for only when a card is shared.
            let local = local_machine(&around.app).await;
            let done = run(&ctx, false, move |db| Ok(agent_start::shared(db, js::now_ms(), &ask, local.as_deref()))).await;
            return done.map_or_else(internal, done_response);
        }
        _ => {}
    }
    let writes = ask.method != "GET" || ask.path == "/api/auth/pair/status";
    let (worker, asked) = (around.clone(), ask.clone());
    let Some(done) = run(&ctx, writes, move |db| Ok(worker.handle(db, &asked))).await else { return internal() };
    let Some(mut done) = done else { return not_found() };
    apply(&around.app, &ctx, std::mem::take(&mut done.effects));
    if ask.method == "PATCH" && ask.path.starts_with("/api/people/") && done.status == 200 {
        if let Some(login) = done.body["githubLogin"].as_str().map(str::to_string) {
            done.body["github"] = github_profile(&around, &ctx, login).await;
        }
    }
    done_response(done)
}

/// `POST /api/test/orgs/:id/members` (`routes/e2e.ts`): the second person of a
/// group, which the licence of a test server refuses. Only with `TOPICS_E2E=1`.
async fn test_member(ctx: Ctx, req: Request) -> Response {
    if var("TOPICS_E2E").as_deref() != Some("1") || req.method() != axum::http::Method::POST {
        return not_found();
    }
    let Some(ask) = read(&ctx, false, req).await else { return internal() };
    let done = run(&ctx, true, move |db| Ok(solo::test_member(db, js::now_ms(), &ask))).await;
    done.map_or_else(internal, done_response)
}

const ROUTES: &[&str] = &[
    "/api/auth/session",
    "/api/auth/subjects",
    "/api/auth/me",
    "/api/auth/account",
    "/api/auth/account/code",
    "/api/auth/account/verify",
    "/api/auth/pair/request",
    "/api/auth/pair/status",
    "/api/auth/pair/pending",
    "/api/auth/pair/approve",
    "/api/auth/pair/deny",
    "/api/auth/devices",
    "/api/auth/devices/{*id}",
    "/api/auth/logout",
    "/api/auth/agent-start-capabilities",
    "/api/auth/shared",
    "/api/auth/relay",
    "/api/auth/orgs",
    "/api/auth/orgs/{org}",
    "/api/auth/orgs/{org}/members",
    "/api/auth/people/{id}",
    "/api/auth/share-links",
    "/api/auth/shares",
    "/api/friendships",
    "/api/people",
    "/api/people/{id}",
    "/api/people/{id}/friend",
    "/api/people/{id}/friend/accept",
    "/api/people/{id}/friend/decline",
    "/api/people/{id}/follow",
    "/api/people/{id}/followers",
    "/api/people/{id}/following",
    "/api/people/{id}/privacy",
    "/api/profile/owner",
    "/api/profile/stats",
    "/api/profile/banner.svg",
];

/// Pairing requests expire on their own, so that the approval card does not stay
/// on screen until somebody calls. Bun arms a timer per request.
pub fn start(app: &Arc<App>) {
    let (people, events) = (app.services.get::<People>(), app.ctx.events.clone());
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(1));
        loop {
            tick.tick().await;
            for frame in people.pairing.sweep(js::now_ms()) {
                events.publish(frame);
            }
        }
    });
}

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(People::new(&app.root)));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let around = Arc::new(Around { app: app.clone(), people: app.services.get::<People>() });
    let routes = ROUTES.iter().fold(Router::new(), |router, path| {
        let around = around.clone();
        router.route(path, any(move |ctx: Ctx, req: Request| answer(around.clone(), ctx, req)))
    });
    routes.route("/api/test/orgs/{org}/members", any(test_member))
}

/// The pairing requests live in memory: a test reset forgets them.
pub(super) fn forget_pairing_requests(app: &App) {
    app.services.get::<People>().pairing.entries().clear();
}