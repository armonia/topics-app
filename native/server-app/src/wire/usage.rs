//! `native/server-usage` in the server without Bun: usage, activity and the
//! dashboards (`server/routes/usage.ts`, `activity.ts`, `dashboard.ts`).
//!
//! What another crate keeps in memory is asked to the registry when a request
//! needs it; when nobody put it there the route answers 501 and says so.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use axum::extract::Request;
use axum::response::Response;
use axum::routing::{get, post, put};
use axum::Router;
use serde_json::{json, Value};
use topics_server_attention::api::WaitingStore;
use topics_server_chat::api::SessionConsumptionService;
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_core::{Ctx, Reply};
use topics_server_agents_around::terminals::terminal_bridge_socket;
use topics_server_metering::machine::fleet::{own_cpu_ms, proc_disk_bytes, Fleet};
use topics_server_metering::money::api::{backfill_card_actions, unknown_priced_models};
use topics_server_providers::registry::small::NATIVE_USAGE;
use topics_server_system_around::api::{author_for_sender, merge_channel_person, parse_sender, sender_allowed};
use topics_server_system_around::security::ports::Orgs;
use topics_server_tasks::side::cards::live_weight::{CardLiveWeights, CardLoadSample};
use topics_server_usage::top_sessions::{self, Scanner};
use topics_server_usage::{js, Env, Route, Usage};

use crate::App;

mod consumption;
mod consumption_tree;
mod project_weight;

/// How long one transcript scan is reused.
const TOP_SESSIONS_TTL_MS: i64 = 60_000;
/// The longest a headless resumed turn may run.
const SEND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30 * 60);
/// The bodies these routes read are a few fields.
const MAX_BODY: usize = 1024 * 1024;

struct TopCache {
    at: i64,
    sessions: Vec<Value>,
}

pub struct UsageWire {
    usage: Usage,
    /// Held while the usage of people or projects is counted: a cold count takes
    /// seconds, and each one waiting for it would keep a reader from everybody else.
    counting: tokio::sync::Mutex<()>,
    card_register_read: AtomicBool,
    scanner: Mutex<Scanner>,
    top: Mutex<Option<TopCache>>,
}

impl Default for UsageWire {
    fn default() -> Self {
        Self {
            usage: Usage::sole_writer(),
            counting: tokio::sync::Mutex::default(),
            card_register_read: AtomicBool::default(),
            scanner: Mutex::default(),
            top: Mutex::default(),
        }
    }
}

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(UsageWire::default()));
    app.services.put(Arc::new(consumption::Lineage::default()));
    app.services.put(Arc::new(consumption_tree::TreeWire::default()));
    // The card sampler reads the same instance: one history of the rates.
    if app.services.find::<SessionConsumptionService>().is_none() {
        app.services.put(Arc::new(SessionConsumptionService::default()));
    }
    // One ledger of the live weights: capacity reads the same instance.
    if app.services.find::<Mutex<CardLiveWeights>>().is_none() {
        app.services.put(Arc::new(Mutex::new(CardLiveWeights::default())));
    }
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let read = || {
        let wire = app.services.get::<UsageWire>();
        get(move |ctx: Ctx, req: Request| answer(wire, ctx, req))
    };
    let merge = {
        let (wire, app) = (app.services.get::<UsageWire>(), Arc::downgrade(app));
        post(move |ctx: Ctx, req: Request| merge_people(wire, app.upgrade(), ctx, req))
    };
    let records = {
        let wire = app.services.get::<UsageWire>();
        post(move |ctx: Ctx, req: Request| record(wire, ctx, req))
    };
    let top = {
        let (wire, app) = (app.services.get::<UsageWire>(), Arc::downgrade(app));
        get(move |ctx: Ctx| {
            let app = app.upgrade();
            async move { top_list(wire, app, ctx).await }
        })
    };
    let send = {
        let wire = app.services.get::<UsageWire>();
        post(move |ctx: Ctx, req: Request| top_send(wire, ctx, req))
    };
    let consumption = {
        let app = Arc::downgrade(app);
        get(move |ctx: Ctx| {
            let app = app.upgrade();
            async move { consumption(app, ctx).await }
        })
    };
    let tree = {
        let app = Arc::downgrade(app);
        get(move |ctx: Ctx, req: Request| {
            let app = app.upgrade();
            async move { consumption_tree::answer(app, ctx, req).await }
        })
    };
    let weights = {
        let app = Arc::downgrade(app);
        get(move || {
            let app = app.upgrade();
            async move { live_weights(app) }
        })
    };
    let project_weight = {
        let put = put(move |ctx: Ctx, req: Request| set_project_cap(ctx, req));
        get(move |ctx: Ctx| project_weights(ctx)).merge(put)
    };
    // `GET /api/usage/people/merge` is the person "merge", as in Bun.
    let merge = merge.merge(read());
    Router::new()
        .route("/api/activity/log", read())
        .route("/api/dashboard/kpis", read())
        .route("/api/dashboard/timeseries", read())
        .route("/api/usage/card-actions", read())
        .route("/api/usage/projects", read())
        .route("/api/usage/people", read())
        .route("/api/usage/people/", read())
        .route("/api/usage/people/merge", merge)
        .route("/api/usage/people/{*rest}", read())
        .route("/api/system/agents", read())
        .route("/api/usage/records", records)
        .route("/api/usage/sessions", get(sessions))
        .route("/api/usage/consumption", consumption)
        .route("/api/usage/consumption/tree", tree)
        .route("/api/usage/live-weights", weights)
        .route("/api/usage/project-weight", project_weight)
        .route("/api/usage/top-sessions", top)
        .route("/api/usage/top-sessions/send", send)
}

/// The dispatcher's beat of `boot/governor.ts`.
const WEIGHT_BEAT: std::time::Duration = std::time::Duration::from_secs(10);

/// `GET /api/usage/project-weight`: each project's normal, current weight and state.
async fn project_weights(ctx: Ctx) -> Response {
    match ctx.db.read(|db| project_weight::report(db, now_ms())).await {
        Ok(report) => Reply::json(report),
        Err(error) => failed(error),
    }
}

/// `PUT { project, cpuPct?, memMB? }`: the ceiling fixed by hand; an absent figure removes it.
async fn set_project_cap(ctx: Ctx, req: Request) -> Response {
    if !owner(&ctx) {
        return Reply::json_status(403, json!({ "error": "owner only" }));
    }
    let body = body(req).await.unwrap_or(Value::Null);
    let Some(project) = body["project"].as_str().filter(|p| !p.is_empty()).map(str::to_string) else {
        return Reply::json_status(400, json!({ "error": "project is required" }));
    };
    let (cpu, mem) = (body["cpuPct"].as_f64(), body["memMB"].as_f64());
    match ctx.db.write(move |db| project_weight::set_cap(db, &project, cpu, mem)).await {
        Ok(()) => Reply::json(json!({ "ok": true })),
        Err(error) => failed(error),
    }
}

pub fn start(app: &Arc<App>) {
    register_bridge_sockets(app);
    consumption_tree::watch_weights(app);
    let app = Arc::downgrade(app);
    tokio::spawn(async move {
        let mut beat = tokio::time::interval(WEIGHT_BEAT);
        beat.tick().await;
        loop {
            beat.tick().await;
            let Some(app) = app.upgrade() else { return };
            if let Err(error) = tokio::task::spawn_blocking(move || sample_card_weights(&app)).await {
                eprintln!("[card-live-weight] sample failed: {error}");
            }
        }
    });
}

/// The bridges are found in the process table by the socket on their command
/// line (`registerFleetSocket`): what they spawned is attributed through them.
fn register_bridge_sockets(app: &App) {
    let Some(fleet) = app.services.find::<Fleet>() else { return };
    let var = |name: &str| std::env::var(name).ok();
    let cwd = std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
    let data_dir = ["DATA_DIR", "TOPICS_DATA_DIR"].iter().find_map(|k| var(k).filter(|v| !v.is_empty()));
    let platform = topics_server_agents_around::terminals::pty_bridge_platform::node_platform();
    fleet.register_socket("pty-bridge", &terminal_bridge_socket::socket_path(&var, &cwd, platform));
    fleet.register_socket("ai-bridge", &topics_server_claude_code::bridge::client::socket_path(&cwd, data_dir.as_deref()));
}

/// `sampleCardLiveWeights`: the attribution on the table the beat took, then
/// each card's memory, processor and disk into the ledger. Blocking.
fn sample_card_weights(app: &Arc<App>) {
    let Some(weights) = app.services.find::<Mutex<CardLiveWeights>>() else { return };
    let sources = match consumption::Sources::find(app) {
        Ok(sources) => sources,
        Err(missing) => return eprintln!("[card-live-weight] not wired: {missing}"),
    };
    let service = app.services.get::<SessionConsumptionService>();
    let before = own_cpu_ms();
    if let Err(error) = sources.read(&app.ctx.db, &service, None) {
        return eprintln!("[card-live-weight] sample failed: {error}");
    }
    let spent = own_cpu_ms().zip(before).map_or(0.0, |(after, before)| after - before);
    let loads: Vec<CardLoadSample> = service
        .card_loads()
        .into_iter()
        .map(|l| CardLoadSample { task_id: l.task_id, mem_mb: l.mem_mb, cpu_pct: l.cpu_pct, pids: l.pids })
        .collect();
    weights.lock().unwrap_or_else(PoisonError::into_inner).note_sample(&loads, sources.table_at(), spent, now_ms(), &proc_disk_bytes);
}

fn not_wired(what: &str) -> Response {
    eprintln!("[solo] not wired: {what}");
    Reply::error(501, &format!("not wired: {what}"))
}

fn failed(error: impl std::fmt::Display) -> Response {
    eprintln!("[usage] {error}");
    Reply::error(500, &error.to_string())
}

/// `senderAllowed(ctx.requestIdentity(req))`. A delegated credential never
/// reaches these paths: the gate keeps it to the node routes.
fn owner(ctx: &Ctx) -> bool {
    sender_allowed(ctx.caller.role.map(|_| if ctx.caller.is_owner() { "owner" } else { "guest" }), None)
}

async fn body(req: Request) -> Option<Value> {
    let bytes = axum::body::to_bytes(req.into_body(), MAX_BODY).await.ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// The reads `native/server-usage` decides.
async fn answer(wire: Arc<UsageWire>, ctx: Ctx, req: Request) -> Response {
    let Some(route) = Route::of("GET", req.uri().path()) else { return Reply::error(404, "Not Found") };
    let query = req.uri().query().unwrap_or("").to_string();

    // The first read after a start fills the days before the register existed.
    if route == Route::CardActions && !wire.card_register_read.swap(true, Ordering::SeqCst) {
        let asked = js::param(&query, "since").map(|s| js::number(&s)).unwrap_or(0.0);
        let since = if asked == 0.0 || asked.is_nan() { (now_ms() - 7 * 86_400_000) as f64 } else { asked };
        let filled = ctx.db.write(move |db| Ok(backfill_card_actions(db, std::iter::empty(), since))).await;
        match filled {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => eprintln!("[usage] card register backfill: {error}"),
            Err(error) => {
                eprintln!("[usage] card register backfill: {error}");
                wire.card_register_read.store(false, Ordering::SeqCst);
            }
        }
    }
    let home = ctx.home.clone();
    let counts = matches!(route, Route::People | Route::Person(_) | Route::ProjectUsage);
    let counter = wire.clone();
    let _turn = if counts { Some(counter.counting.lock().await) } else { None };
    let asked = ctx.db.read(move |db| {
        let env = Env { db, home: &home, var: &|name| std::env::var(name).ok(), now_ms: now_ms() };
        let unpriced = match route == Route::ProjectUsage && wire.usage.needs_unpriced(&query, env.now_ms) {
            true => unknown_priced_models(),
            false => Vec::new(),
        };
        Ok(wire.usage.answer(&route, &query, &env, &unpriced))
    });
    match asked.await {
        Ok(reply) if reply.no_store => Reply::json_status(reply.status, reply.body),
        Ok(reply) => Reply::error(reply.status, reply.body["error"].as_str().unwrap_or("Internal Server Error")),
        Err(error) => failed(error),
    }
}

async fn merge_people(wire: Arc<UsageWire>, app: Option<Arc<App>>, ctx: Ctx, req: Request) -> Response {
    if !owner(&ctx) {
        return Reply::json_status(403, json!({ "error": "owner only" }));
    }
    let body = body(req).await.unwrap_or(Value::Null);
    let from = body["from"].as_str().unwrap_or("").to_string();
    let into = body["into"].as_str().unwrap_or("").to_string();
    let target = into.clone();
    match ctx.db.write(move |db| merge_channel_person(db, &from, &target, now_ms())).await {
        Ok(out) if out["ok"] == true => {
            wire.usage.reset_people();
            if let Some(app) = app {
                super::metering::forget_quota_use(&app, &ctx);
            }
            Reply::json(json!({ "into": into, "moved": out["moved"] }))
        }
        Ok(out) => Reply::json_status(out["status"].as_u64().and_then(|s| u16::try_from(s).ok()).unwrap_or(500), json!({ "error": out["error"] })),
        Err(error) => failed(error),
    }
}

/// The body of `POST /api/usage/records`, validated.
struct UsageInput {
    id: Option<String>,
    ts: f64,
    model: String,
    purpose: String,
    label: Option<String>,
    session_key: Option<String>,
    input: f64,
    output: f64,
    cache_read: f64,
    cache_creation: f64,
    cost_usd: Option<f64>,
    sender: Value,
    project_path: Option<String>,
}

/// `parseUsageRecord`; the error says why it was refused.
fn parse_usage_record(b: Option<&Value>) -> Result<UsageInput, &'static str> {
    let falsy = |v: &Value| matches!(v, Value::Null | Value::Bool(false)) || v.as_f64() == Some(0.0) || v.as_str() == Some("");
    let Some(b) = b.filter(|v| !falsy(v)) else { return Err("body required") };
    let cut = |name: &str, units: usize| b[name].as_str().map(|s| js::utf16_prefix(s, units).to_string());
    let filled = |name: &str| b[name].as_str().map(js::trim).filter(|s| !s.is_empty());
    let count = |name: &str| b[name].as_f64().filter(|v| v.is_finite() && *v >= 0.0).map_or(0.0, js::round);
    let ts = match &b["ts"] {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => js::date_parse(s).map(|ms| ms as f64),
        _ => None,
    };
    let Some(ts) = ts.filter(|t| t.is_finite()) else { return Err("ts required (epoch ms or ISO)") };
    let Some(model) = filled("model") else { return Err("model required") };
    let Some(purpose) = filled("purpose") else { return Err("purpose required") };
    if parse_sender(&b["sender"]).is_none() {
        return Err("sender required");
    }
    Ok(UsageInput {
        id: filled("id").map(|s| js::utf16_prefix(s, 200).to_string()),
        ts,
        model: js::utf16_prefix(model, 200).to_string(),
        purpose: js::utf16_prefix(purpose, 64).to_string(),
        label: cut("label", 200),
        session_key: filled("sessionKey").map(String::from),
        input: count("inputTokens"),
        output: count("outputTokens"),
        cache_read: count("cacheReadTokens"),
        cache_creation: count("cacheCreationTokens"),
        cost_usd: b["costUsd"].as_f64().filter(|v| v.is_finite()),
        sender: b["sender"].clone(),
        project_path: filled("projectPath").map(|s| js::utf16_prefix(s, 500).to_string()),
    })
}

/// The person who owns this computer (`actingPersonId(db, null)`).
struct Acting(Option<String>);

impl Orgs for Acting {
    fn acting_person_id(&self, _device_id: Option<&str>) -> Option<String> {
        self.0.clone()
    }
}

/// `insertUsageRecord`: idempotent on the caller's `id`. `true`: already there.
fn insert_usage_record(db: &Connection, r: &UsageInput) -> rusqlite::Result<(String, bool)> {
    let acting = db
        .query_row("SELECT person_id FROM installation_owners ORDER BY is_default DESC LIMIT 1", [], |row| row.get::<_, Option<String>>(0))
        .optional()?
        .flatten();
    let Some(sender) = parse_sender(&r.sender) else { return Err(rusqlite::Error::InvalidQuery) };
    let author = author_for_sender(db, &Acting(acting), &sender, now_ms())?;
    let id = match &r.id {
        Some(id) => id.clone(),
        None => topics_server_metering::schedule::time::uuid(),
    };
    let changed = db.execute(
        "INSERT OR IGNORE INTO usage_records (id, timestamp, session_key, topic_id, model, input_tokens, output_tokens, total_tokens, cost_usd,
       purpose, provider, cache_read_tokens, cache_creation_tokens, measured, label, author_person_id, project_path)
     VALUES (?, ?, ?, (SELECT id FROM topics WHERE session_key = ?), ?, ?, ?, ?, ?, ?, 'external', ?, ?, 1, ?, ?, ?)",
        params![
            id,
            r.ts,
            r.session_key.as_deref().unwrap_or("external"),
            r.session_key,
            r.model,
            r.input,
            r.output,
            r.input + r.output,
            r.cost_usd,
            r.purpose,
            r.cache_read,
            r.cache_creation,
            r.label,
            author["authorPersonId"].as_str(),
            r.project_path,
        ],
    )?;
    Ok((id, changed == 0))
}

async fn record(wire: Arc<UsageWire>, ctx: Ctx, req: Request) -> Response {
    if !owner(&ctx) {
        return Reply::json_status(403, json!({ "error": "owner only" }));
    }
    let body = body(req).await;
    let input = match parse_usage_record(body.as_ref()) {
        Ok(input) => input,
        Err(why) => return Reply::json_status(400, json!({ "error": why })),
    };
    match ctx.db.write(move |db| insert_usage_record(db, &input)).await {
        Ok((id, duplicate)) => {
            wire.usage.reset_people();
            Reply::json_status(if duplicate { 200 } else { 201 }, json!({ "id": id, "duplicate": duplicate }))
        }
        Err(error) => failed(error),
    }
}

/// The totals of every live native session: one map read.
async fn sessions() -> Response {
    let sessions: Vec<Value> = NATIVE_USAGE
        .list()
        .iter()
        .map(|s| {
            let u = &s.usage;
            json!({
                "sessionKey": s.session_key,
                "inputTokens": u.input_tokens,
                "outputTokens": u.output_tokens,
                "cacheWriteTokens": u.cache_write_tokens,
                "cacheWrite1hTokens": u.cache_write_1h_tokens,
                "cacheReadTokens": u.cache_read_tokens,
                "billableTokens": u.billable_tokens,
            })
        })
        .collect();
    Reply::json(json!({ "sessions": sessions, "source": "native-runtime", "absentMeansUnmeasured": true }))
}

async fn consumption(app: Option<Arc<App>>, ctx: Ctx) -> Response {
    let Some(app) = app else { return Reply::error(503, "Shutting down") };
    let asked = tokio::task::spawn_blocking(move || {
        let sources = consumption::Sources::find(&app).map_err(Some)?;
        let service = app.services.get::<SessionConsumptionService>();
        sources.read(&ctx.db, &service, None).map_err(|error| {
            eprintln!("[usage] {error}");
            None
        })
    });
    match asked.await {
        Ok(Ok(answer)) => Reply::json(answer),
        Ok(Err(Some(missing))) => not_wired(missing),
        Ok(Err(None)) => failed("the consumption could not be read"),
        Err(error) => failed(error),
    }
}

/// The consumption as the load screen reads it: with what the paired machine
/// says of the work sent to it. `Err` names what is missing or what failed.
/// Blocking.
pub(crate) fn consumption_with(app: &Arc<App>, remote: Option<&Value>) -> Result<Value, String> {
    let sources = consumption::Sources::find(app).map_err(|missing| format!("not wired: {missing}"))?;
    let service = app.services.get::<SessionConsumptionService>();
    let remote = remote.map(|r| serde_json::from_value(r.clone())).transpose().map_err(|e| e.to_string())?;
    let answer = sources.read(&app.ctx.db, &service, remote.as_ref())?;
    serde_json::to_value(answer).map_err(|e| e.to_string())
}

/// The cards in flight, as the dispatcher's beat measured them: its instance.
fn live_weights(app: Option<Arc<App>>) -> Response {
    let Some(app) = app else { return Reply::error(503, "Shutting down") };
    let Some(weights) = app.services.find::<Mutex<CardLiveWeights>>() else { return not_wired("server-tasks::CardLiveWeights") };
    let weights = weights.lock().unwrap_or_else(PoisonError::into_inner);
    let cores = std::thread::available_parallelism().map_or(1.0, |n| n.get() as f64);
    Reply::json(json!({ "cards": weights.list(), "cost": weights.cost(cores), "intervalMs": 10_000 }))
}

fn projects_root(ctx: &Ctx) -> std::path::PathBuf {
    top_sessions::projects_root(&ctx.home, std::env::var("CLAUDE_CONFIG_DIR").ok().as_deref())
}

/// A session that ate half of everything for over a day is put in the inbox.
fn notice_hogs(app: Option<&App>, sessions: &[Value], at: i64) {
    for s in sessions.iter().filter(|s| s["hog"] == true) {
        let Some(store) = app.and_then(|a| a.services.find::<Mutex<WaitingStore>>()) else {
            eprintln!("[solo] not wired: server-attention::WaitingStore::open");
            return;
        };
        let id = s["id"].as_str().unwrap_or("");
        let title = s["title"].as_str().filter(|t| !t.is_empty()).unwrap_or(id);
        let share = js::num(js::round(s["weekShare"].as_f64().unwrap_or(0.0) * 100.0));
        let item = json!({
            "tipo": "decisione", // allow-italian: wire values of the hub
            "key": format!("hog:{id}"),
            "title": title,
            "why": format!("One session has been open for over 24 h and does at least half of the consumption ({share}% of the week)."),
            "from": "usage",
        });
        store.lock().unwrap_or_else(PoisonError::into_inner).open(&item, None, Some(at as f64));
    }
}

/// Which chat runs each session: asked at every read, not cached with the scan.
fn with_topics(db: &Connection, sessions: &mut [Value]) -> rusqlite::Result<()> {
    let mut owner = db.prepare("SELECT session_key FROM claude_code_sessions WHERE claude_session_id = ?")?;
    for s in sessions {
        let Some(key) = owner.query_row([s["id"].as_str().unwrap_or("")], |r| r.get::<_, Option<String>>(0)).optional()?.flatten() else { continue };
        let topic = db
            .query_row("SELECT id FROM topics WHERE session_key = ? AND COALESCE(archived, 0) = 0", [key], |r| r.get::<_, String>(0))
            .optional()?;
        if let Some(topic) = topic {
            s["topicId"] = Value::from(topic);
        }
    }
    Ok(())
}

async fn top_list(wire: Arc<UsageWire>, app: Option<Arc<App>>, ctx: Ctx) -> Response {
    let root = projects_root(&ctx);
    let scanned = tokio::task::spawn_blocking(move || {
        let now = now_ms();
        // Held across the scan: whoever asks meanwhile gets its answer.
        let mut scanner = wire.scanner.lock().unwrap_or_else(PoisonError::into_inner);
        let fresh = wire.top.lock().unwrap_or_else(PoisonError::into_inner).as_ref().is_some_and(|c| now - c.at < TOP_SESSIONS_TTL_MS);
        if !fresh {
            let sessions = scanner.top(&root, now);
            notice_hogs(app.as_deref(), &sessions, now);
            *wire.top.lock().unwrap_or_else(PoisonError::into_inner) = Some(TopCache { at: now, sessions });
        }
        let top = wire.top.lock().unwrap_or_else(PoisonError::into_inner);
        top.as_ref().map(|c| (c.at, c.sessions.clone()))
    })
    .await;
    let (at, mut sessions) = match scanned {
        Ok(Some(found)) => found,
        Ok(None) => return failed("no transcript scan"),
        Err(error) => return failed(error),
    };
    let read = ctx.db.read(move |db| {
        with_topics(db, &mut sessions)?;
        Ok(sessions)
    });
    match read.await {
        Ok(sessions) => Reply::json(top_sessions::result(sessions, at)),
        Err(error) => failed(error),
    }
}

/// Resumes a listed session headless with the Claude CLI. An argument array, no
/// shell. As in Bun, `text` is not fenced off from the CLI's flags.
async fn top_send(wire: Arc<UsageWire>, ctx: Ctx, req: Request) -> Response {
    if !owner(&ctx) {
        return Reply::json_status(403, json!({ "error": "owner only" }));
    }
    let body = body(req).await.unwrap_or(Value::Null);
    let known = wire.top.lock().unwrap_or_else(PoisonError::into_inner).as_ref().and_then(|c| c.sessions.iter().find(|s| s["id"] == body["sessionId"]).cloned());
    let text = body["text"].as_str().filter(|t| !js::trim(t).is_empty());
    let (Some(known), Some(text)) = (known, text) else {
        return Reply::json_status(400, json!({ "error": "sessionId must be one of the listed sessions and text is required" }));
    };
    let id = known["id"].as_str().unwrap_or("").to_string();
    if !top_sessions::is_session_id(&id) {
        return Reply::json(json!({ "ok": false, "error": "invalid session id" }));
    }
    let root = projects_root(&ctx);
    let found = id.clone();
    let last = tokio::task::spawn_blocking(move || top_sessions::last_write_ms(&root, &found)).await.unwrap_or(None);
    if last.is_some_and(|last| now_ms() as f64 - last < top_sessions::LIVE_SESSION_MS as f64) {
        let error = "This session is open right now: write in the open session instead of resuming it a second time.";
        return Reply::json_status(409, json!({ "ok": false, "live": true, "error": error }));
    }
    let binary = std::env::var("TOPICS_CLAUDE_BIN").ok().filter(|b| !b.is_empty()).unwrap_or_else(|| "claude".into());
    let mut command = tokio::process::Command::new(&binary);
    command.args(["--resume", &id, "-p", text]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    if let Some(cwd) = known["cwd"].as_str().filter(|c| !c.is_empty()) {
        command.current_dir(cwd);
    }
    #[cfg(unix)]
    command.process_group(0);
    match command.spawn() {
        Ok(mut child) => {
            // The reply is not awaited; a stuck turn does not live forever.
            tokio::spawn(async move {
                if tokio::time::timeout(SEND_TIMEOUT, child.wait()).await.is_err() {
                    let _ = child.kill().await;
                }
            });
            Reply::json(json!({ "ok": true }))
        }
        Err(error) => {
            let code = match error.kind() {
                std::io::ErrorKind::NotFound => "ENOENT".to_string(),
                std::io::ErrorKind::PermissionDenied => "EACCES".to_string(),
                _ => error.to_string(),
            };
            Reply::json(json!({ "ok": false, "error": format!("spawn {binary} {code}") }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_record_is_refused_for_the_first_field_that_is_missing() {
        let why = |v: Value| parse_usage_record(Some(&v)).err();
        assert_eq!(parse_usage_record(None).err(), Some("body required"));
        assert_eq!(why(json!({})), Some("ts required (epoch ms or ISO)"));
        assert_eq!(why(json!({ "ts": 1 })), Some("model required"));
        assert_eq!(why(json!({ "ts": 1, "model": "m" })), Some("purpose required"));
        assert_eq!(why(json!({ "ts": 1, "model": "m", "purpose": "p" })), Some("sender required"));
        assert_eq!(why(json!({ "ts": "1970-01-01T00:00:01Z", "model": "m", "purpose": "p", "sender": { "owner": true } })), None);
    }
}
