//! `native/server-system-around` in the server without Bun: the routes of the
//! security and product areas (licence, billing, public profile, goals, plan)
//! and the services neighbours ask for by type: [`LicenseService`], [`Secrets`],
//! [`OutboundConfig`], [`ModelTokens`]. Timers and watchers are in `jobs`.
//!
//! Frames go to `ctx.events`. The browser pane flows of the crate have no route
//! of their own: `routes/browser-bridge.ts` belongs to chat-around.

use std::cell::OnceCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use axum::body::Bytes;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use serde_json::{json, Value};
use topics_server_agents_around::api::load_family_rows;
use topics_server_agents_around::ports::MergeModes;
use topics_server_chat::api::open_questions as questions;
use topics_server_shared::shared::ask_class::parse_person_ask_class;
use topics_server_chat::ports::AskImages;
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::{Ctx, Events, Reply};
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_native_agent::access::Access;
use topics_server_shared::ports as shared_ports;
use topics_server_shared::services::profile_stats::ProfileStatsCache;
use topics_server_shared::services::{app_settings, project_path_resolver as resolver, project_store};
use topics_server_shared::shared::grouping_parent::{self, GroupingParentFields};
use topics_server_shared::shared::plan::PLAN_SOURCE_KINDS;
use topics_server_shared::shared::project_family::{family_links, format_project_family_label, merged_parent_map, project_family_label, FamilyRow, MergeMode};
use topics_server_shared::shared::project_order::{self, ProjectOrderKey};
use topics_server_shared::shared::{ask_images, project_name, waits_on_person, workflow};
use topics_server_tasks::pure::board_questions::{pending_question_comment, ThreadRow};
use topics_server_tasks::side::cards::task_id_prefix::{resolve_task_id_ref, TaskIdRef};
use topics_server_system_around::api::{LicenseService, PlanRequest};
use topics_server_system_around::integrations::ports::GoalsStore;
use topics_server_system_around::product::{big_cards, plan_comments, plan_store};
use topics_server_system_around::product::ports::{PlanRules, ProjectIds};
use topics_server_system_around::security::billing::{self, StripeConfig};
use topics_server_system_around::security::model_proxy::{self, ModelProxy};
use topics_server_system_around::security::ports::{AtomicWrite, ProfileSource};
use topics_server_system_around::security::public_profile::{is_shared_token, public_profile};
pub use topics_server_system_around::security::services::{ModelTokens, OutboundConfig, Secrets};
use topics_server_system_around::security::upstream::{HttpUpstream, ModelLogin};

use super::shared::SharedPorts;
use crate::wire::chat_around::person::Person;
use crate::wire::tasks::review_waits::ReviewWaits;
use crate::wire::tasks::Board;
use crate::App;

mod account_resets;
mod bridge;
mod forecast;
mod health;
mod hub_live;
mod jobs;
mod status;
#[cfg(test)]
pub(crate) use jobs::Probes;
pub(crate) use jobs::{Freezer, SwapLedger};

/// The armed Discord presence, absent where it is not. A round may be holding it
/// while it opens a socket: call both off the async workers.
pub struct DiscordPresence {
    /// `reconcileDiscordPresence`: one round now, so a switch turned in Settings
    /// does not wait for the timer.
    pub reconcile: Box<dyn Fn() + Send + Sync>,
    /// The state of the connection and what each detail level would publish.
    pub report: Box<dyn Fn() -> (Value, [Value; 3]) + Send + Sync>,
}

const DISCORD_LEVELS: [&str; 3] = ["minimal", "activity", "detailed"];

/// See [`hub_live::Feed::read_back`].
pub(crate) async fn read_back_hub(app: &Arc<App>) {
    hub_live::Feed::read_back(app).await;
}

/// `GET /api/profile/discord` (`routes/profile.ts`). Reads only.
async fn discord_route(app: Arc<App>, method: Method) -> Response {
    if method != Method::GET {
        return not_found();
    }
    let settings = match app.ctx.db.read(|db| Ok(app_settings::get_app_settings(db))).await {
        Ok(settings) => settings,
        Err(error) => return Reply::error(500, &error.to_string()),
    };
    let level = app_settings::resolve_discord_detail_level(&settings);
    let enabled = app_settings::resolve_discord_presence_enabled(&settings);
    let (mut status, preview) = match app.services.find::<DiscordPresence>() {
        Some(presence) => match tokio::task::spawn_blocking(move || (presence.report)()).await {
            Ok(report) => report,
            Err(error) => return Reply::error(500, &error.to_string()),
        },
        // Not armed: off, with empty previews, so the panel still draws its card.
        None => (json!({ "connection": "off", "user": null, "lastError": null, "lastPublishedAt": null, "activity": null }), Default::default()),
    };
    status["enabled"] = enabled.into();
    status["level"] = level.into();
    let preview: serde_json::Map<String, Value> = DISCORD_LEVELS.iter().map(ToString::to_string).zip(preview).collect();
    Reply::json(json!({ "status": status, "preview": preview }))
}

// ---- ports ----

/// `lib/atomic-write.ts`.
pub struct Files;

impl AtomicWrite for Files {
    fn write_atomic(&self, path: &std::path::Path, data: &[u8], mode: u32) -> std::io::Result<()> {
        topics_server_browser::state::write_atomic(path, data, mode & 0o077 == 0)
    }
}

/// What the public profile page reads, taken before it is built.
struct Profile {
    settings: Value,
    owner: Option<String>,
    /// Counted only when the token of the path is the shared one.
    stats: Option<Result<Value, String>>,
}

impl Profile {
    fn read(db: &Connection, cache: &Mutex<ProfileStatsCache>, path: &str) -> Self {
        // Bun answers its empty settings when the table cannot be read.
        let settings = topics_server_prefs::settings::read(db).map(Value::Object).unwrap_or_else(|_| json!({}));
        let sql = "SELECT p.display_name FROM installation_owners io JOIN people p ON p.id = io.person_id ORDER BY io.is_default DESC LIMIT 1";
        let owner = db.query_row(sql, [], |r| r.get::<_, Option<String>>(0)).ok().flatten();
        let shared = settings["profileShareToken"].as_str().filter(|t| !t.is_empty());
        let stats = shared.filter(|t| path.strip_prefix("/public/profile/").is_some_and(|asked| is_shared_token(asked, t))).map(|_| {
            let mut cache = cache.lock().unwrap_or_else(PoisonError::into_inner);
            serde_json::to_value(cache.profile_stats_cached(db, now_ms())).map_err(|e| e.to_string())
        });
        Self { settings, owner, stats }
    }
}

impl ProfileSource for Profile {
    fn app_settings(&self) -> Value {
        self.settings.clone()
    }
    fn profile_stats(&self) -> Result<Value, String> {
        self.stats.clone().unwrap_or_else(|| Err("statistics were not read".into()))
    }
    fn owner_name(&self) -> Option<String> {
        self.owner.clone()
    }
}

struct Login {
    ctx: Ctx,
    access: Arc<Access>,
}

impl ModelLogin for Login {
    fn messages_url(&self) -> String {
        topics_server_native_agent::access::anthropic_messages_url()
    }
    fn beta_header(&self) -> String {
        topics_server_native_agent::engine::long_window::beta_header(false)
    }
    fn access_token(&self) -> futures::BoxFuture<'_, Option<String>> {
        Box::pin(async move {
            self.access.auth.access_token().await.unwrap_or_else(|error| {
                eprintln!("[ModelProxy] login: {error}");
                None
            })
        })
    }
    fn recover_after_401(&self, stale: String) -> futures::BoxFuture<'_, Option<String>> {
        Box::pin(async move { self.access.auth.recover_after_401(&stale).await.ok().flatten() })
    }
    fn machine_exists(&self, machine_id: &str) -> bool {
        // Called from the async handler: one indexed read.
        self.ctx.db.read_blocking(|db| db.query_row("SELECT 1 FROM machines WHERE id = ?", [machine_id], |_| Ok(())).optional()).ok().flatten().is_some()
    }
}

mod futures {
    pub type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;
}

/// `shared/ask-images.ts` (server-shared).
struct Pictures;

impl AskImages for Pictures {
    fn clean_image_ref(&self, value: Option<&Value>) -> Option<String> {
        ask_images::clean_image_ref(value?)
    }
    fn clean_image_refs(&self, value: Option<&Value>) -> Vec<String> {
        value.map(ask_images::clean_image_refs).unwrap_or_default()
    }
    fn question_image_count(&self, images: &[String], options: &Value) -> usize {
        ask_images::question_image_refs(&[json!({ "images": images, "options": options })]).len()
    }
}

/// `services/goals` (chat-around), `services/open-questions` and the coordinator
/// registry (chat), over the one connection of the request.
struct Goals<'a> {
    db: &'a Connection,
    events: &'a Events,
}

fn goal<T>(answer: Result<T, topics_server_chat_around::goals::GoalError>) -> Result<T, String> {
    answer.map_err(|e| format!("goals: {e:?}"))
}

fn sql<T>(answer: topics_server_core::rusqlite::Result<T>) -> Result<T, String> {
    answer.map_err(|e| e.to_string())
}

impl GoalsStore for Goals<'_> {
    fn active_goal(&self, topic: &str) -> Result<Value, String> {
        goal(topics_server_chat_around::goals::get_active_goal(self.db, topic)).map(|g| g.unwrap_or_default())
    }
    fn goal(&self, id: &str) -> Result<Value, String> {
        goal(topics_server_chat_around::goals::get_goal(self.db, id)).map(|g| g.unwrap_or_default())
    }
    fn list_goals(&self, topic: &str) -> Result<Value, String> {
        goal(topics_server_chat_around::goals::list_goals(self.db, topic)).map(Value::Array)
    }
    fn set_goal(&self, topic: &str, content: &str, created_by: &str) -> Result<Value, String> {
        goal(topics_server_chat_around::goals::set_goal(self.db, topic, content, Some(created_by), now_ms()))
    }
    fn close_goal(&self, id: &str, status: &str) -> Result<Value, String> {
        goal(topics_server_chat_around::goals::close_goal(self.db, id, status, now_ms())).map(|g| g.unwrap_or_default())
    }
    fn reopen_goal(&self, id: &str) -> Result<Value, String> {
        goal(topics_server_chat_around::goals::reopen_goal(self.db, id, now_ms())).map(|g| g.unwrap_or_default())
    }
    fn promote_goal(&self, id: &str) -> Result<Value, String> {
        goal(topics_server_chat_around::goals::promote_goal(self.db, id)).map(|g| g.unwrap_or_default())
    }
    fn set_goal_loop(&self, id: &str, patch: &Value) -> Result<Value, String> {
        let update = topics_server_chat_around::goals::LoopUpdate {
            continuations: patch["continuations"].as_i64(),
            idle_turns: patch["idleTurns"].as_i64(),
            state: patch["state"].as_str().map(str::to_string),
        };
        goal(topics_server_chat_around::goals::set_goal_loop(self.db, id, &update)).map(|g| g.unwrap_or_default())
    }
    fn replace_steps(&self, id: &str, steps: &[Value]) -> Result<(), String> {
        goal(topics_server_chat_around::goals::replace_steps(self.db, id, steps, now_ms())).map(drop)
    }
    fn all_open_questions(&self) -> Result<Value, String> {
        sql(questions::list_all_open_questions(self.db, &Pictures)).map(Value::Array)
    }
    fn open_questions(&self, topic: &str) -> Result<Value, String> {
        sql(questions::list_open_questions(self.db, &Pictures, topic)).map(Value::Array)
    }
    fn ask_open_question(&self, topic: &str, question: &str, class: &str, images: Option<&Value>, options: Option<&Value>) -> Result<Value, String> {
        let body = questions::QuestionBody {
            class: parse_person_ask_class(&Value::from(class)),
            images: Pictures.clean_image_refs(images),
            options: Value::Array(questions::normalize_options(&Pictures, options.unwrap_or(&Value::Null))),
            declared: false,
            ..Default::default()
        };
        let card = sql(topics_server_core::card_questions::open_card_of_topic(self.db, topic))?;
        sql(questions::ask_card_question(self.db, &Pictures, topic, card.as_deref(), question, &body))
    }
    fn close_open_question(&self, topic: &str, id: &str, reason: &str) -> Result<bool, String> {
        sql(questions::close_open_question(self.db, &Pictures, topic, id, reason)).map(|q| q.is_some())
    }
    fn is_coordinator_topic(&self, topic: &str) -> Result<bool, String> {
        Ok(topics_server_chat::checks::global_orchestrator_session::is_global_orchestrator_topic(self.db, topic))
    }
    fn is_coordinator_session(&self, session_key: &str) -> Result<bool, String> {
        Ok(topics_server_chat::checks::global_orchestrator_session::is_global_orchestrator_session(self.db, session_key))
    }
    fn topic_of_session(&self, session_key: &str) -> Result<Option<String>, String> {
        sql(self.db.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get(0)).optional())
    }
    fn broadcast(&self, frame: Value) {
        self.events.publish(frame);
    }
}

/// The comment rules `wait_on_person` reads (`shared/board-questions.ts`, tasks).
struct Questions;

impl shared_ports::QuestionBlocks for Questions {
    fn parse_question_block(&self, text: &str) -> Option<(String, Vec<String>)> {
        shared_ports::QuestionBlocks::parse_question_block(&SharedPorts, text)
    }
}

impl shared_ports::BoardQuestions for Questions {
    fn pending_question_comment(&self, comments: &[Value]) -> Option<String> {
        let rows: Vec<ThreadRow> = comments.iter().map(|c| serde_json::from_value(c.clone()).unwrap_or_default()).collect();
        pending_question_comment(&rows).map(|i| rows[i].content.clone())
    }
}

struct Modes;

impl MergeModes for Modes {
    fn is_merge_mode(&self, value: &str) -> bool {
        MergeMode::parse(value).is_some()
    }
}

/// The rules the plan reads, over the connection of the request.
struct Rules<'a> {
    db: &'a Connection,
    board: Option<Arc<Board>>,
    /// The board's answer for its cards in review, listed once and only when asked.
    review_waits: OnceCell<ReviewWaits>,
}

impl<'a> Rules<'a> {
    fn new(db: &'a Connection, board: Option<Arc<Board>>) -> Self {
        Self { db, board, review_waits: OnceCell::new() }
    }
}

impl PlanRules for Rules<'_> {
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool {
        topics_server_tasks::pure::board_base::is_agent_working(dispatch_state)
    }
    fn awaits_human(&self, card: &Value) -> bool {
        workflow::awaits_human(card["status"].as_str().unwrap_or(""), card["stage"].as_str())
    }
    fn is_grouping_parent(&self, task: &Value, open_kids: u32) -> bool {
        serde_json::from_value::<GroupingParentFields>(task.clone()).is_ok_and(|t| grouping_parent::is_grouping_parent(&t, open_kids.into()))
    }
    fn waits_on_person(&self, task: &Value, comments: &[Value], owner_names: &[String], now_ms: i64) -> bool {
        let known = self.review_waits.get_or_init(|| self.board.as_ref().map(|b| b.review_waits(self.db)).unwrap_or_default());
        match task["id"].as_str().and_then(|id| known.get(id)) {
            Some(wait) => wait.is_some(),
            None => waits_on_person::wait_on_person(task, comments, owner_names, now_ms, &Questions).is_some(),
        }
    }
    fn scheduled_review_minutes(&self, project_id: &str) -> f64 {
        topics_server_tasks::side::cards::workflow::read_workflow_rules(self.db, project_id).map_or(0.0, |r| r.scheduled_review_minutes as f64)
    }
    fn owner_names(&self) -> Vec<String> {
        app_settings::resolve_owner_names(&app_settings::get_app_settings(self.db))
    }
    fn duplicate_groups(&self, cards: &[Value]) -> Vec<(String, Vec<String>)> {
        let id = |v: &Value| v["id"].as_str().unwrap_or_default().to_string();
        let groups = topics_server_tasks::pure::task_similarity::find_duplicate_groups(cards);
        groups.iter().map(|g| (id(&g.survivor), g.duplicates.iter().map(id).collect())).collect()
    }
    fn family_labels(&self, ids: &[String], name_of: &dyn Fn(&str) -> String) -> Vec<String> {
        let rows: Vec<FamilyRow> = load_family_rows(self.db, &Modes)
            .into_iter()
            .map(|r| FamilyRow {
                merge_mode: MergeMode::parse(&r.merge_mode).unwrap_or(MergeMode::Accorpa),
                id: r.id,
                name: r.name,
                path: r.path,
                archived: r.archived,
                parent_id: r.parent_id,
            })
            .collect();
        let parents: HashMap<String, String> = merged_parent_map(&family_links(&SharedPorts, &rows)).into_iter().collect();
        ids.iter().map(|id| format_project_family_label(&project_family_label(id, &parents, name_of))).collect()
    }
    fn resolve_card(&self, reference: &str, project_id: &str) -> Result<String, String> {
        match resolve_task_id_ref(self.db, reference, Some(project_id)) {
            Ok(TaskIdRef::Id(id)) => Ok(id),
            Ok(TaskIdRef::Conflict(conflict)) => Err(conflict.error),
            Err(error) => Err(error.message),
        }
    }
    fn parse_status_event(&self, content: &str) -> Option<(String, String)> {
        topics_server_tasks::pure::board_base::parse_status_event(content).map(|e| (e.from, e.to))
    }
    fn unregistered_project_name(&self, id: &str) -> String {
        project_name::unregistered_project_name(id)
    }
    fn sort_project_groups(&self, items: &[(String, String, bool)]) -> Vec<usize> {
        project_order::sort_project_groups((0..items.len()).collect(), |i| {
            let (project_id, name, waiting) = items[*i].clone();
            ProjectOrderKey { project_id, name, waiting }
        })
    }
    fn plan_source_kinds(&self) -> Vec<String> {
        PLAN_SOURCE_KINDS.map(String::from).to_vec()
    }
}

/// `listSelectableProjectDirs` (`server/boot/routers-first.ts`), empty when the
/// projects cannot be read.
fn selectable_project_dirs(db: &Connection, data_dir: &Path, home: &Path) -> Vec<String> {
    let Ok(projects) = project_store::list(db, None) else { return Vec::new() };
    let registered: Vec<(String, String)> = projects.into_iter().map(|p| (p.path, p.id)).collect();
    // Each source is best effort on its own.
    let column = |sql: &str| -> Vec<String> {
        let read = || -> topics_server_core::rusqlite::Result<Vec<String>> {
            db.prepare(sql)?.query_map([], |r| r.get::<_, Option<String>>(0))?.filter_map(Result::transpose).collect()
        };
        read().unwrap_or_default()
    };
    let mut extra = column("SELECT DISTINCT project_path FROM topics WHERE project_path IS NOT NULL AND project_path != ''");
    extra.extend(column("SELECT DISTINCT cwd FROM terminal_sessions"));
    let workspace = data_dir.join("workspace").to_string_lossy().into_owned();
    let home = home.to_string_lossy();
    resolver::build_project_candidates(&registered, &workspace, &extra)
        .into_iter()
        .map(|c| c.path)
        .filter(|p| resolver::is_selectable_project_dir(p, &workspace, &home, None))
        .collect()
}

struct Ids;

impl ProjectIds for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_tasks::pure::board_base::project_id_for_path(path)
    }
}

// ---- services ----

/// Who this installation is: the licence and the payment are bound to it.
struct Installation {
    id: String,
    /// Scheme of the public listeners, for the return addresses of a checkout.
    tls: bool,
    state_dir: PathBuf,
}

fn environment() -> HashMap<String, String> {
    OutboundConfig.env()
}

fn installation(app: &App) -> (Installation, PathBuf) {
    let state_dir = topics_server_core::dirs::state_dir(&app.root);
    let env = environment();
    let shared_env: topics_server_shared::api::Env = env.clone().into_iter().collect();
    let secrets = PathBuf::from(topics_server_shared::server::data_dir::resolve_secrets_dir(&state_dir.to_string_lossy(), &shared_env, ""));
    let dirs = topics_server_relay::config::Dirs { state: state_dir.clone(), secrets: secrets.clone() };
    let id = topics_server_relay::config::read_installation_id(&dirs, &|warning| eprintln!("{warning}")).unwrap_or_else(|_| {
        eprintln!("[license] no installation id: no random source");
        String::new()
    });
    // The rule of `server-rs/src/config.rs`.
    let certs = std::env::var_os("TOPICS_TLS_DIR").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| app.root.join("certs"));
    let tls = env.get("NO_TLS").is_none_or(|v| v.is_empty()) && certs.join("fullchain.pem").is_file() && certs.join("key.pem").is_file();
    (Installation { id, tls, state_dir }, secrets)
}

pub fn install(app: &Arc<App>) {
    let (installation, secrets_dir) = installation(app);
    let license = LicenseService::new(installation.state_dir.clone(), environment(), installation.id.clone());
    app.services.put(Arc::new(license));
    app.services.put(Arc::new(Secrets::new(secrets_dir, Arc::new(Files))));
    app.services.put(Arc::new(OutboundConfig));
    app.services.put(Arc::new(ModelTokens::new(installation.state_dir.clone())));
    app.services.put(Arc::new(installation));
    jobs::install(app);
    hub_live::install(app);
}

// ---- routes ----

/// What Bun says when no router takes a request.
fn not_found() -> Response {
    (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "text/plain;charset=utf-8")], "Not Found").into_response()
}

/// `readJSON`: `Null` when the body is not JSON.
fn read_json(body: &Bytes) -> Value {
    serde_json::from_slice(body).unwrap_or_default()
}

fn clock() -> f64 {
    now_ms() as f64
}

fn license_route(app: &App, method: &Method, body: &Bytes) -> Response {
    let license = app.services.get::<LicenseService>();
    match *method {
        Method::GET => Reply::json(license.state(clock()).on_the_wire()),
        Method::PUT => {
            let body = read_json(body);
            let token = body["token"].as_str().map(str::trim).unwrap_or_default();
            if token.is_empty() {
                return Reply::json_status(400, json!({ "error": "token required" }));
            }
            let entitlement = license.install(token, clock());
            let mut wire = entitlement.on_the_wire();
            if entitlement.reason.as_str() != "valid" {
                wire["error"] = "token_refused".into();
                return Reply::json_status(409, wire);
            }
            Reply::json(wire)
        }
        Method::DELETE => Reply::json(license.remove(clock()).on_the_wire()),
        _ => not_found(),
    }
}

async fn billing_route(app: Arc<App>, method: Method, path: &str, headers: HeaderMap, body: Bytes) -> Response {
    let installation = app.services.get::<Installation>();
    let config = StripeConfig::from_env(&environment());
    let reply = |(status, body): (u16, Value)| Reply::json_status(status, body);
    match (method, path) {
        (Method::GET, "/api/billing") => Reply::json(config.public_state(&installation.id)),
        (Method::POST, "/api/billing/checkout") => {
            if !Person::new(&app, &app.ctx).may_start_payment("POST", path, &headers, &body) {
                return Reply::json_status(403, Person::only_body("starting the subscription payment"));
            }
            let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or_default();
            let clear_port = std::env::var("TOPICS_TUNNEL_HTTP_PORT").ok().filter(|p| !p.is_empty());
            let clear = clear_port.is_some_and(|p| host.ends_with(&format!(":{p}")));
            let origin = format!("{}://{host}", if installation.tls && !clear { "https" } else { "http" });
            reply(billing::checkout(&config, &installation.id, &read_json(&body), &origin).await)
        }
        (Method::POST, "/api/billing/webhook") => {
            let license = app.services.get::<LicenseService>();
            let signature = headers.get("stripe-signature").and_then(|v| v.to_str().ok());
            reply(billing::webhook(&config, &String::from_utf8_lossy(&body), signature, &installation.id, &license, clock()))
        }
        _ => not_found(),
    }
}

async fn profile_route(app: Arc<App>, ctx: Ctx, method: Method, uri: Uri) -> Response {
    let (path, verb) = (uri.path().to_string(), method.to_string());
    let cache = app.services.get::<Mutex<ProfileStatsCache>>();
    match ctx.db.read(move |db| Ok(public_profile(&Profile::read(db, &cache, &path), &path, &verb))).await {
        Ok(Some(page)) => {
            let mut response = page.body.into_response();
            *response.status_mut() = StatusCode::from_u16(page.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            for (name, value) in page.headers {
                response.headers_mut().insert(name.parse::<header::HeaderName>().unwrap_or(header::CONTENT_TYPE), HeaderValue::from_static(value));
            }
            response
        }
        Ok(None) => not_found(),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

async fn goals_route(ctx: Ctx, method: Method, uri: Uri, body: Bytes) -> Response {
    let (path, verb, body, events) = (uri.path().to_string(), method.to_string(), read_json(&body), ctx.events.clone());
    let writes = method != Method::GET;
    let handle = move |db: &Connection| Ok(topics_server_system_around::api::handle_goals_route(&Goals { db, events: &events }, &verb, &path, &body));
    let answered = if writes { ctx.db.write(handle).await } else { ctx.db.read(handle).await };
    match answered {
        // The refusals are `ctx.errorResponse` (no `Cache-Control`), but the coordinator's 403 is `ctx.json`.
        Ok(Ok(Some((status, body)))) => match body["error"].as_str() {
            Some(message) if status >= 400 && status != 403 => Reply::error(status, message),
            _ => Reply::json_status(status, body),
        },
        Ok(Ok(None)) => not_found(),
        Ok(Err(error)) => Reply::error(500, &error),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

/// The first value of a query parameter, as `URLSearchParams.get` reads it.
fn search_param(query: Option<&str>, name: &str) -> Option<String> {
    let decode = |text: &str| {
        let bytes = text.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut at = 0;
        while at < bytes.len() {
            let escaped = (bytes[at] == b'%')
                .then(|| bytes.get(at + 1..at + 3))
                .flatten()
                .filter(|h| h.iter().all(u8::is_ascii_hexdigit))
                .and_then(|h| u8::from_str_radix(std::str::from_utf8(h).ok()?, 16).ok());
            match escaped {
                Some(byte) => (out.push(byte), at += 3),
                None => (out.push(if bytes[at] == b'+' { b' ' } else { bytes[at] }), at += 1),
            };
        }
        String::from_utf8_lossy(&out).into_owned()
    };
    let pairs = query?.split('&').filter(|p| !p.is_empty()).map(|p| p.split_once('=').unwrap_or((p, "")));
    pairs.into_iter().find(|(k, _)| decode(k) == name).map(|(_, v)| decode(v))
}

/// The agent's door to the big cards of ITS board; the tasks router proves the
/// session and names the project.
pub(crate) fn session_big_cards_route(db: &Connection, project_id: &str, method: &str, title: Option<&str>, body: &Value) -> Option<Result<(u16, Value), String>> {
    big_cards::big_cards_route(db, &Rules::new(db, None), project_id, method, title, body)
}

async fn plan_route(board: Option<Arc<Board>>, ctx: Ctx, method: Method, uri: Uri, body: Bytes) -> Response {
    plan_answer(board, ctx, method, uri, body, String::new()).await
}

/// `/api/plan/comments`: a write is signed, and tells the panels to read again.
async fn plan_comments_route(app: Arc<App>, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let posted = method == Method::POST;
    let author = if posted { crate::wire::tasks_api::request_author(&app, &headers) } else { String::new() };
    // Asking about a path reads the disk: the attachments are filtered before
    // the write takes the database.
    let body = if posted { allowed_attachments(app.clone(), body).await } else { body };
    let title = read_json(&body).get("title").and_then(Value::as_str).map(|t| t.trim().to_string());
    let events = ctx.events.clone();
    let project = read_json(&body).get("projectId").and_then(Value::as_str).map(str::to_string);
    let response = plan_answer(app.services.find::<Board>(), ctx, method, uri, body, author).await;
    if posted && response.status() == StatusCode::CREATED {
        events.publish(json!({ "type": "plan:comment", "projectId": project, "title": title }));
    }
    response
}

/// The body of a comment with only the attachments a card would keep.
async fn allowed_attachments(app: Arc<App>, body: Bytes) -> Bytes {
    let mut value = read_json(&body);
    if !value.get("media").is_some_and(Value::is_array) {
        return body;
    }
    let filtered = tokio::task::spawn_blocking(move || {
        plan_comments::keep_allowed_media(&mut value, |path| crate::wire::tasks_api::media_allowed(&app, path));
        value
    });
    // Only a panic ends it: the empty body is then refused, nothing is stored.
    let value = filtered.await.unwrap_or_default();
    Bytes::from(value.to_string())
}

async fn plan_answer(board: Option<Arc<Board>>, ctx: Ctx, method: Method, uri: Uri, body: Bytes, author: String) -> Response {
    let path = uri.path().to_string();
    let reads = method == Method::GET;
    let (project_id, include_done) = (search_param(uri.query(), "projectId"), search_param(uri.query(), "includeDone"));
    let (view, title) = (search_param(uri.query(), "view"), search_param(uri.query(), "title"));
    let (data_dir, home) = (ctx.data_dir.clone(), ctx.home.clone());
    let verb = method.to_string();
    let body = Some(read_json(&body)).filter(|b| b.is_object()).unwrap_or_else(|| json!({}));
    let handle = move |db: &Connection| {
        // Only the tree names projects nobody registered.
        let known_dirs = if reads && path == "/api/plan" { selectable_project_dirs(db, &data_dir, &home) } else { Vec::new() };
        let request = PlanRequest {
            method: &verb,
            pathname: &path,
            project_id: project_id.as_deref(),
            include_done: include_done.as_deref(),
            view: view.as_deref(),
            title: title.as_deref(),
            body: &body,
            known_dirs,
            author: &author,
        };
        Ok(plan_store::handle(db, request, &Rules::new(db, board), &Ids))
    };
    let answered = if reads { ctx.db.read(handle).await } else { ctx.db.write(handle).await };
    match answered {
        Ok(Some(Ok((status, body)))) => Reply::json_status(status, body),
        Ok(None) => not_found(),
        Ok(Some(Err(error))) => Reply::error(500, &error),
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

const GOAL_PATHS: [&str; 11] = [
    "/api/open-questions",
    "/api/topics/{id}/open-questions",
    "/api/sessions/{sessionKey}/open-questions",
    "/api/sessions/{sessionKey}/open-questions/{qid}",
    "/api/topics/{id}/goal",
    "/api/topics/{id}/goal/loop",
    "/api/sessions/{sessionKey}/goal",
    "/api/sessions/{sessionKey}/goal/steps",
    "/api/goals/{id}/reopen",
    "/api/goals/{id}/promote",
    "/api/goals/{id}/steps",
];

const PLAN_PATHS: [&str; 9] = [
    "/api/plan",
    "/api/plan/big-cards",
    "/api/plan/areas",
    "/api/plan/areas/{id}",
    "/api/plan/milestones",
    "/api/plan/milestones/{id}",
    "/api/plan/links/{taskId}",
    "/api/plan/sources",
    "/api/plan/sources/{id}",
];

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let mut router = Router::new();
    let license = app.clone();
    router = router.route(
        "/api/license",
        any(move |method: Method, body: Bytes| {
            let app = license.clone();
            async move { license_route(&app, &method, &body) }
        }),
    );
    for path in ["/api/billing", "/api/billing/checkout", "/api/billing/webhook"] {
        let app = app.clone();
        router = router.route(path, any(move |method: Method, headers: HeaderMap, body: Bytes| billing_route(app.clone(), method, path, headers, body)));
    }
    for path in GOAL_PATHS {
        router = router.route(path, any(goals_route));
    }
    for path in PLAN_PATHS {
        let app = app.clone();
        router = router.route(path, any(move |ctx: Ctx, method: Method, uri: Uri, body: Bytes| plan_route(app.services.find::<Board>(), ctx, method, uri, body)));
    }
    let plan = app.clone();
    router = router.route("/api/plan/forecast", any(move |ctx: Ctx, method: Method, uri: Uri| forecast::route(plan.services.find::<Board>(), ctx, method, uri)));
    let commenting = app.clone();
    router = router.route(
        "/api/plan/comments",
        any(move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| plan_comments_route(commenting.clone(), ctx, method, uri, headers, body)),
    );
    let discord = app.clone();
    router = router.route("/api/profile/discord", any(move |method: Method| discord_route(discord.clone(), method)));
    let profile = app.clone();
    router
        .route("/public/profile/{*token}", get(move |ctx: Ctx, method: Method, uri: Uri| profile_route(profile.clone(), ctx, method, uri)))
        .merge(jobs::router(app))
        .merge(status::router(app))
        .merge(account_resets::router(app))
        .merge(bridge::router(app))
        .merge(health::router(app))
        .merge(hub_live::router(app))
}

// ---- start ----

/// The model proxy for paired nodes: its own loopback listener, off unless
/// `TOPICS_MODEL_PROXY_PORT` names a port.
fn start_model_proxy(app: &Arc<App>) {
    let env = environment();
    let Some(port) = model_proxy::model_proxy_port(env.get("TOPICS_MODEL_PROXY_PORT").map(String::as_str)) else { return };
    let Some(access) = app.services.find::<Access>() else {
        eprintln!("[ModelProxy] off: the native agent did not register its Claude login");
        return;
    };
    let upstream = match HttpUpstream::new(Login { ctx: app.ctx.clone(), access }) {
        Ok(upstream) => upstream,
        Err(error) => {
            eprintln!("[ModelProxy] off: {error}");
            return;
        }
    };
    let proxy = ModelProxy {
        state_dir: app.services.get::<ModelTokens>().state_dir().to_path_buf(),
        upstream: Arc::new(upstream),
        max_body_bytes: model_proxy::MAX_BODY_BYTES,
        reject_stale: Some(reject_stale(app.clone())),
    };
    tokio::spawn(async move {
        match model_proxy::listen(port, proxy).await {
            Ok((port, _)) => println!("[ModelProxy] listening on 127.0.0.1:{port} (Messages API only, per-machine token)"),
            Err(error) => eprintln!("[ModelProxy] could not listen on {port}: {error}"),
        }
    });
}

/// `getPrimaryRole()?.rejectStale(req)`: the role is asked at every request.
fn reject_stale(app: Arc<App>) -> model_proxy::RejectStale {
    Arc::new(move |headers: &HeaderMap| {
        let headers: HashMap<String, String> = headers.iter().filter_map(|(k, v)| Some((k.as_str().to_string(), v.to_str().ok()?.to_string()))).collect();
        let refusal = app.services.find::<PrimaryRole>()?.reject_stale(&headers)?;
        let mut response = refusal.body.into_response();
        *response.status_mut() = StatusCode::from_u16(refusal.status).unwrap_or(StatusCode::CONFLICT);
        for (name, value) in refusal.headers {
            response.headers_mut().insert(header::HeaderName::from_static(name), HeaderValue::from_static(value));
        }
        Some(response)
    })
}

pub fn start(app: &Arc<App>) {
    start_model_proxy(app);
    jobs::start(app);
    hub_live::start(app);
    forecast::start(app);
}

#[cfg(test)]
#[path = "system_around/plan_tests.rs"]
mod plan_tests;
#[cfg(test)]
#[path = "system_around/billing_tests.rs"]
mod billing_tests;

/// The socket the health probe of the pty bridge asks, `None` for the real one.
pub(super) fn set_pty_bridge_socket(app: &App, path: Option<String>) {
    if app.services.find::<health::PtyBridgeSocket>().is_none() {
        app.services.put(std::sync::Arc::new(health::PtyBridgeSocket::default()));
    }
    let staged = app.services.get::<health::PtyBridgeSocket>();
    *staged.0.lock().unwrap_or_else(|p| p.into_inner()) = path;
}

/// A ready-made translation helper for a test, `None` for the configured one.
pub(super) fn set_reasoning_helper(app: &App, path: Option<String>) {
    jobs::set_reasoning_helper(app, path);
}