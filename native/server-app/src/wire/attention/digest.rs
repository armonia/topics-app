//! The digests: what is sent, and the reply to one (`server/boot/digest-wiring.ts`
//! and `server/routes/digest.ts`).
//!
//! A [`DigestService`] is built for each request and each beat of the timer: the
//! needs-you list is read asynchronously first, then the service runs on a
//! blocking thread over that snapshot.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use topics_server_attention::api::{board_comment_poster, card_question_of, project_label, DigestService};
use topics_server_attention::ports::{BoxFuture, CommentPoster, DigestPorts, DigestSchedule, DigestSendRequest, DigestSettings, Project, QuestionRules, TasksRoute};
use topics_server_attention::post::digest::apply::CardCommentResult;
use topics_server_attention::post::digest::items::{CardDetail, DigestRow, JobSummary};
use topics_server_attention::post::digest::render::LocalClock;
use topics_server_attention::post::digest::state::DigestState;
use topics_server_attention::post::digest::wiring::TICK_MS;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{Ctx, Reply};
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_metering::schedule::agent::Store;
use topics_server_metering::schedule::deliver::send::{SendRequest, Sender};
use topics_server_metering::schedule::deliver::settings::{local_clock, DeliverySettings, Destination};
use topics_server_metering::schedule::digest as schedule;
use topics_server_metering::schedule::jobs::JobsService;
use topics_server_metering::schedule::store::Fail;
use topics_server_metering::schedule::time::parse_date;
use topics_server_shared::server::instance_files::{instance_entry_path, InstanceDirs, DIGEST_STATE};
use topics_server_shared::services::project_store;
use topics_server_tasks::pure::board_questions::{parse_question_block, pending_question_comment, ThreadRow};
use topics_server_tasks_api::{Request, TasksApi};

use super::notices;
use crate::wire::tasks::Board;
use crate::App;

/// The delivery register on a connection of the digest: held only around each
/// write, never while the adapter runs.
struct Register(Mutex<Connection>);

impl Store for Register {
    fn with(&self, work: &mut dyn FnMut(&Connection) -> Result<(), Fail>) -> Result<(), Fail> {
        work(&self.0.lock().unwrap_or_else(|p| p.into_inner()))
    }
}

/// What the routes and the timer share.
struct Digest {
    register: Arc<Register>,
    state_file: std::path::PathBuf,
}

struct Questions;

impl QuestionRules for Questions {
    fn pending_question_comment(&self, comments: &[Value]) -> Option<Value> {
        let rows: Vec<ThreadRow> = comments
            .iter()
            .map(|c| {
                let text = |key: &str| c[key].as_str().map(str::to_string);
                ThreadRow {
                    id: text("id"),
                    content: text("content").unwrap_or_default(),
                    kind: text("kind"),
                    author: text("author"),
                    message_id: text("messageId"),
                    quiet: c["quiet"].as_bool(),
                }
            })
            .collect();
        pending_question_comment(&rows).and_then(|i| comments.get(i).cloned())
    }

    fn parse_question_block(&self, content: &str) -> Option<(String, Vec<String>)> {
        parse_question_block(content).map(|q| (q.question, q.options))
    }
}

/// The task routes asked in process, as Bun's `internalRequest`: no identity.
struct CardRoute(Arc<App>);

impl TasksRoute for CardRoute {
    fn internal_request(&self, method: &str, path: String, headers: &[(&str, &str)], body: String) -> BoxFuture<'_, Result<Option<(u16, Value)>, String>> {
        let request = Request {
            method: method.into(),
            path,
            query: Vec::new(),
            headers: headers.iter().map(|(k, v)| (k.to_ascii_lowercase(), v.to_string())).collect(),
            body: body.into_bytes(),
            identity: None,
        };
        let api = self.0.services.find::<TasksApi>();
        Box::pin(async move {
            let api = api.ok_or("not wired: server-tasks-api::TasksApi")?;
            let outcome = tokio::task::spawn_blocking(move || api.handle(&request)).await.map_err(|e| e.to_string())?;
            let Some(outcome) = outcome else { return Ok(None) };
            if !outcome.after.is_empty() {
                tokio::task::spawn_blocking(move || outcome.after.into_iter().for_each(|job| job()));
            }
            Ok(Some((outcome.reply.status, serde_json::from_slice(&outcome.reply.body).unwrap_or_else(|_| json!({})))))
        })
    }
}

struct Ports {
    app: Arc<App>,
    sender: Arc<Sender>,
    register: Arc<Register>,
    settings: DeliverySettings,
    rows: Vec<DigestRow>,
    jobs: Vec<JobSummary>,
    route: CardRoute,
}

impl CommentPoster for Ports {
    fn post_card_comment<'a>(&'a self, project_id: String, task_id: String, body: Value) -> BoxFuture<'a, Result<CardCommentResult, String>> {
        board_comment_poster(&self.route, &project_id, &task_id, body)
    }
}

impl DigestPorts for Ports {
    fn now_ms(&self) -> i64 {
        self.sender.host.now_ms()
    }

    fn settings(&self) -> DigestSettings {
        let s = &self.settings;
        DigestSettings {
            has_adapter: s.adapter.is_some(),
            owner: s.owner.as_ref().map(|o| json!(o)),
            quiet_hours: s.quiet_hours.as_ref().map(|q| json!(q)),
            digest: s.digest.as_ref().map(|d| DigestSchedule { hours: d.hours.clone(), tz: d.tz.clone(), max_decisions: d.max_decisions, max_lines: d.max_lines }),
        }
    }

    fn rows(&self) -> Vec<DigestRow> {
        self.rows.clone()
    }

    fn card_of(&self, task_id: &str) -> Option<CardDetail> {
        let Some(board) = self.app.services.find::<Board>() else {
            eprintln!("[digest] not wired: server-tasks::TaskService::get");
            return None;
        };
        let got = board.read(|svc| svc.get(task_id, None)).map_err(|e| eprintln!("[digest] card {task_id}: {e:?}")).ok()??;
        let project_id = got.task.project_id.clone();
        let comments: Vec<Value> = got.comments.iter().filter_map(|c| serde_json::to_value(c).ok()).collect();
        let (all, by_id) = self
            .app
            .ctx
            .db
            .read_blocking(|db| {
                let all = project_store::list(db, None).map_err(|e| eprintln!("[digest] projects: {e}")).unwrap_or_default();
                let by_id = project_store::get(db, &project_id).map_err(|e| eprintln!("[digest] project: {e}")).ok().flatten();
                Ok((all, by_id))
            })
            .map_err(|e| eprintln!("[digest] projects: {e}"))
            .unwrap_or_default();
        let as_port = |p: project_store::Project| Project { id: p.id, slug: p.slug, name: p.name };
        let all: Vec<Project> = all.into_iter().map(as_port).collect();
        let by_id = by_id.map(as_port);
        let group = project_label(&all, by_id.as_ref(), &project_id);
        Some(CardDetail { group, question: card_question_of(&Questions, &comments), project_id })
    }

    fn jobs(&self) -> Vec<JobSummary> {
        self.jobs.clone()
    }

    fn local_clock(&self, at_ms: i64, tz: Option<&str>) -> LocalClock {
        // A stored zone is validated on parse; only an unknown device zone can fail here.
        let (minute, day) = local_clock(at_ms, tz, &self.sender.host.device_zone())
            .or_else(|e| {
                eprintln!("[digest] {e}");
                local_clock(at_ms, Some("UTC"), "UTC")
            })
            .unwrap_or_default();
        LocalClock { minute, day }
    }

    fn due_now(&self, at_ms: i64, tz: Option<&str>, hours: &[u32], _quiet_hours: Option<&Value>, state: Option<&DigestState>, items: &[(String, String)]) -> Option<String> {
        let state = state.and_then(|s| {
            let at = parse_date(&s.at, "UTC")?;
            Some(schedule::DigestState { at, map: s.map.iter().map(|e| (e.key.clone(), e.signature.clone())).collect() })
        });
        let zone = self.sender.host.device_zone();
        let ask = schedule::DigestAsk { now: at_ms, tz, hours, quiet: self.settings.quiet_hours.as_ref(), state: state.as_ref(), items, device_zone: &zone };
        schedule::due_now(&ask).unwrap_or_else(|e| {
            eprintln!("[digest] {e}");
            None
        })
    }

    fn send(&self, request: DigestSendRequest) -> BoxFuture<'_, Result<String, String>> {
        let value = |key: &str| request.values[key].as_str().unwrap_or("").to_string();
        let send = SendRequest {
            destination: Destination { channel: value("channel"), chat: value("chat"), thread: value("thread") },
            title: value("title"),
            job_id: value("jobId"),
            run_id: value("runId"),
            key: request.key,
            kind: request.kind.into(),
            text: request.text,
        };
        let (sender, register) = (self.sender.clone(), self.register.clone());
        Box::pin(async move { tokio::task::spawn_blocking(move || sender.send(&*register, &send)).await.map_err(|e| e.to_string())? })
    }

    fn poster(&self) -> &dyn CommentPoster {
        self
    }

    fn is_primary(&self) -> bool {
        is_primary(&self.app)
    }
}

/// `isThisServerPrimary`. Without the role service, only a computer with no
/// chosen primary is known to be one.
fn is_primary(app: &App) -> bool {
    if notices::quiet_skip("decision digest") {
        return false;
    }
    if let Some(role) = app.services.find::<PrimaryRole>() {
        return !role.is_boot_hold_active() && role.is_primary();
    }
    let chosen = app.ctx.db.read_blocking(|db| {
        db.query_row("SELECT EXISTS (SELECT 1 FROM primary_state WHERE id = 1 AND primary_machine_id IS NOT NULL)", [], |r| r.get::<_, bool>(0))
    });
    match chosen {
        Ok(false) => true,
        _ => {
            eprintln!("[digest] not wired: server-fleet::PrimaryRole (a primary was chosen: no timed digest)");
            false
        }
    }
}

/// The settings are read at every use: the person changes them while the app runs.
async fn settings_of(app: &Arc<App>) -> Result<(Arc<Sender>, DeliverySettings), String> {
    let sender = app.services.find::<Sender>().ok_or("not wired: server-metering::Sender")?;
    let reader = sender.clone();
    let settings = tokio::task::spawn_blocking(move || reader.settings()).await.map_err(|e| e.to_string())?;
    Ok((sender, settings))
}

async fn service(app: &Arc<App>) -> Result<DigestService<Ports>, String> {
    let digest = app.services.find::<Digest>().ok_or("not wired: no database for the delivery register")?;
    let (sender, settings) = settings_of(app).await?;
    let rows = notices::needs_you(app)
        .await?
        .into_iter()
        .filter_map(|row| serde_json::from_value(row).map_err(|e| eprintln!("[digest] a needs-you row is unreadable: {e}")).ok())
        .collect();
    let jobs_service = app.services.find::<JobsService>().ok_or("not wired: server-metering::JobsService")?;
    let db = app.ctx.db.clone();
    let listed = tokio::task::spawn_blocking(move || db.read_blocking(|c| Ok(jobs_service.list(c, None).map_err(|e| e.message))))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())??;
    let jobs = serde_json::from_value(listed).map_err(|e| e.to_string())?;
    let ports = Ports { app: app.clone(), sender, register: digest.register.clone(), settings, rows, jobs, route: CardRoute(app.clone()) };
    Ok(DigestService { ports, state_file: digest.state_file.clone() })
}

/// Runs a call of the service off the async threads: its ports block.
async fn run<T: Send + 'static>(
    app: &Arc<App>,
    call: impl FnOnce(&DigestService<Ports>, &tokio::runtime::Handle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let service = service(app).await?;
    let runtime = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || call(&service, &runtime)).await.map_err(|e| e.to_string())?
}

fn answer(result: Result<Value, String>) -> Response {
    match result {
        Ok(value) => Reply::json(value),
        Err(why) if why.starts_with("not wired") => {
            eprintln!("[solo] {why}");
            Reply::json_status(501, json!({ "error": why }))
        }
        Err(why) => {
            eprintln!("[digest] {why}");
            Reply::error(500, "Internal Server Error")
        }
    }
}

async fn reply(app: Arc<App>, bytes: Bytes) -> Response {
    let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    let Some(text) = body["text"].as_str().filter(|t| !t.trim().is_empty()).map(str::to_string) else {
        return Reply::json_status(400, json!({ "ok": false, "applied": [], "errors": ["text is required"] }));
    };
    answer(run(&app, move |digest, runtime| serde_json::to_value(runtime.block_on(digest.reply(&text))).map_err(|e| e.to_string())).await)
}

pub fn install(app: &Arc<App>) {
    let Some(db) = notices::open_connection(app) else { return };
    let dirs = InstanceDirs { app_data_dir: Some(topics_server_core::dirs::app_data_dir().to_string_lossy().into_owned()), ..Default::default() };
    match instance_entry_path(&DIGEST_STATE, &dirs) {
        Ok(path) => app.services.put(Arc::new(Digest { register: Arc::new(Register(Mutex::new(db))), state_file: path.into() })),
        Err(error) => eprintln!("[digest] no state file: {error}"),
    }
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    Router::new()
        .route(
            "/api/digest/preview",
            get({
                let app = app.clone();
                move || {
                    let app = app.clone();
                    async move { answer(run(&app, |digest, _| Ok(digest.preview())).await) }
                }
            }),
        )
        .route(
            "/api/digest/send",
            post({
                let app = app.clone();
                move || {
                    let app = app.clone();
                    async move {
                        let sent = run(&app, |digest, runtime| serde_json::to_value(runtime.block_on(digest.send_now())?).map_err(|e| e.to_string()));
                        answer(sent.await)
                    }
                }
            }),
        )
        .route("/api/digest/reply", post({ let app = app.clone(); move |bytes: Bytes| reply(app.clone(), bytes) }))
}

/// One beat: nothing is read unless this server is the primary and hours are set.
async fn beat(app: &Arc<App>) -> Result<(), String> {
    if !is_primary(app) || settings_of(app).await?.1.digest.is_none() {
        return Ok(());
    }
    run(app, |digest, runtime| runtime.block_on(digest.tick()).map(drop)).await
}

pub fn start(app: &Arc<App>) {
    let app = app.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(TICK_MS)).await;
            if let Err(error) = beat(&app).await {
                eprintln!("[digest] tick failed: {error}");
            }
        }
    });
}
