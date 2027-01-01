//! The bell, push and waiting items.
//!
//! What this puts in the registry, for the neighbours that report facts:
//! `Mutex<AttentionStore>` (turns, waits, background work, terminals),
//! `Mutex<WaitingStore>` (`PushService` comes from the prefs wiring). A store
//! method reads and writes the
//! database: call it off the async threads.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Duration;

use axum::body::Bytes;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use topics_server_attention::api::{
    badge_count, collect_needs_you, is_attention_subject, job_subject, record_subject_notice, resolve_dock_count, resolve_finished_seen_after_hours, terminal_id_of_subject, topic_id_of_subject, validate_waiting_open, AttentionStore, CardLookup, NotificationRecordInput, PushService, WaitingStore,
};
use topics_server_attention::notices::decide_reminder::{Reminder, TICK_MS};
use topics_server_attention::notices::preferences::notice_person_of;
use topics_server_attention::notices::types::NoticeType;
use topics_server_attention::notify::delivery::PushTransport;
use topics_server_attention::api::HttpTransport;
use topics_server_attention::notify::webpush::PushRequest;
use topics_server_attention::ports::{AttentionPorts, NotificationPorts};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_core::{dirs, js, settings, Caller, Ctx, Reply, Role};
use topics_server_db::{notification_log as log_table, SystemEnv};
use topics_server_fleet::api::commands::Commands;
use topics_server_hub::local::LocalHub;
use topics_server_metering::schedule::agent::Store;
use topics_server_metering::schedule::deliver::owner_alert::{OwnerAlert, OwnerAlertRequest, Raised};
use topics_server_metering::schedule::deliver::send::Sender;
use topics_server_metering::schedule::ports;
use topics_server_metering::schedule::store::Fail;
use topics_server_tasks::pure::board_base::project_id_for_path;

use crate::App;

/// `MAX_SEEN_ITEMS` of `server/routes/attention.ts`.
const MAX_SEEN_ITEMS: usize = 500;
/// `WAITING_KINDS` of `shared/waiting-kind.ts`.
const WAITING_KINDS: [&str; 4] = ["decisione", "spesa", "pubblico", "vista"]; // allow-italian: the hub's wire values
/// `HUB_DEFAULT_URL` of `server/routes/hub.ts`.
const HUB_DEFAULT_URL: &str = "http://127.0.0.1:3360";
const AGING_EVERY: Duration = Duration::from_secs(10 * 60);
const TIMER_TICK: Duration = Duration::from_millis(200);

pub(super) fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The delivery register on a connection of its own: held only around each
/// write, never while the adapter runs.
pub(super) struct Register(pub Mutex<Connection>);

impl Store for Register {
    fn with(&self, work: &mut dyn FnMut(&Connection) -> Result<(), Fail>) -> Result<(), Fail> {
        work(&locked(&self.0))
    }
}

/// The bell of the owner's alerts: a notice about its subject.
struct Bell {
    store: Arc<Mutex<AttentionStore>>,
}

impl ports::Bell for Bell {
    fn notice(&self, _db: &Connection, subject: &str, title: &str, body: &str, dedupe_key: &str) {
        record_subject_notice(&mut locked(&self.store), subject, title, Some(body), dedupe_key, true);
    }
    fn job_subject(&self, job_id: &str) -> String {
        job_subject(job_id)
    }
}

/// A connection of this process for the synchronous steps of the stores.
pub(super) fn open_connection(app: &App) -> Option<Connection> {
    let path = app.ctx.db.read_blocking(|c| c.query_row("PRAGMA database_list", [], |r| r.get::<_, String>(2)));
    let opened = path.map_err(|e| e.to_string()).and_then(|path| {
        let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|e| e.to_string())?;
        db.busy_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
        db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
        Ok(db)
    });
    opened.map_err(|error| eprintln!("[attention] no database: {error}")).ok()
}

/// `scripts/lib/db/quiet-mode.ts`.
pub(super) fn quiet_skip(what: &str) -> bool {
    let quiet = std::env::var("TOPICS_QUIET").is_ok_and(|v| ["1", "true", "yes"].contains(&v.trim().to_ascii_lowercase().as_str()));
    if !quiet {
        return false;
    }
    let lower = what.to_lowercase();
    let kept = std::env::var("TOPICS_QUIET_KEEP").is_ok_and(|raw| raw.split(',').any(|f| !f.trim().is_empty() && lower.contains(&f.trim().to_lowercase())));
    if !kept {
        static SAID: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
        if locked(SAID.get_or_init(Default::default)).insert(what.to_string()) {
            println!("[quiet] {what}: off (TOPICS_QUIET=1)");
        }
    }
    !kept
}

fn read_settings(db: &Connection) -> serde_json::Map<String, Value> {
    settings::read(db).unwrap_or_default()
}

/// A row of the log as the client reads it (`NotificationRow`).
fn row_value(row: log_table::Notification) -> Value {
    let v = |value: rusqlite::types::Value| match value {
        rusqlite::types::Value::Text(t) => Value::from(t),
        rusqlite::types::Value::Integer(n) => Value::from(n),
        rusqlite::types::Value::Real(n) => Value::from(n),
        _ => Value::Null,
    };
    json!({
        "id": v(row.id), "createdAt": v(row.created_at), "kind": row.kind, "title": v(row.title), "body": v(row.body),
        "targetKind": row.target_kind, "targetId": v(row.target_id), "targetUrl": v(row.target_url), "source": row.source,
        "groupKey": v(row.group_key), "seenAt": v(row.seen_at),
    })
}

/// The one door of `notification_log`.
struct Log {
    db: Arc<Mutex<Connection>>,
}

impl NotificationPorts for Log {
    fn is_topic_archived(&self, topic_id: &str) -> bool {
        let row = locked(&self.db).query_row("SELECT archived FROM topics WHERE id = ?", [topic_id], |r| r.get::<_, Option<i64>>(0)).optional();
        row.ok().flatten().flatten().is_some_and(|archived| archived != 0)
    }

    fn record_notification(&self, input: &NotificationRecordInput) -> Option<Value> {
        let input = log_table::RecordInput {
            kind: input.kind.clone(),
            title: input.title.clone(),
            body: input.body.clone(),
            target_kind: input.target_kind.clone(),
            target_id: input.target_id.clone(),
            dedupe_key: input.dedupe_key.clone(),
            group_key: input.group_key.clone(),
            source: input.source.clone(),
            seen: input.seen == Some(true),
        };
        log_table::record_notification(&locked(&self.db), &SystemEnv, &input, js::now_ms()).map(row_value)
    }
}

struct StorePorts {
    app: Weak<App>,
    db: Arc<Mutex<Connection>>,
    log: Log,
    runtime: tokio::runtime::Handle,
}

impl StorePorts {
    fn query<T>(&self, step: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Option<T> {
        step(&locked(&self.db)).map_err(|error| eprintln!("[attention] database: {error}")).ok()
    }

    fn agent_of(subject: &str) -> Option<&str> {
        topic_id_of_subject(subject).or_else(|| terminal_id_of_subject(subject))
    }
}

/// `readMutedProjects`.
fn muted_projects(db: &Connection) -> Vec<String> {
    let raw = db.query_row("SELECT value FROM ui_state WHERE key = 'settings'", [], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten();
    let parsed: Value = raw.and_then(|r| serde_json::from_str(&r).ok()).unwrap_or(Value::Null);
    parsed["mutedProjects"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string).collect()
}

/// `isBoardMuted`: a card knows its board, the setting keeps folders.
pub(super) fn board_muted(db: &Connection, board_id: &str) -> bool {
    let muted = muted_projects(db);
    if muted.is_empty() {
        return false;
    }
    let folder = db.query_row("SELECT path FROM projects WHERE id = ?", [board_id], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten();
    muted.iter().any(|path| Some(path) == folder.as_ref() || project_id_for_path(path) == board_id)
}

impl AttentionPorts for StorePorts {
    fn with_db(&self, work: &mut dyn FnMut(&Connection)) -> bool {
        work(&locked(&self.db));
        true
    }

    fn broadcast(&self, frame: Value) {
        if let Some(app) = self.app.upgrade() {
            app.ctx.events.publish(frame);
        }
    }

    fn now_ms(&self) -> i64 {
        js::now_ms()
    }

    fn is_server_task(&self, subject: &str, task_id: &str) -> bool {
        let commands = self.app.upgrade().and_then(|app| app.services.find::<Commands>());
        commands.is_some_and(|c| c.is_chat_server_task(subject, task_id))
    }

    fn unread_of(&self, topic_id: &str) -> i64 {
        self.query(|db| db.query_row("SELECT unread_count FROM unread WHERE topic_id = ?", [topic_id], |r| r.get::<_, Option<i64>>(0)).optional())
            .flatten()
            .flatten()
            .unwrap_or(0)
    }

    fn unread_topics(&self) -> Option<HashSet<String>> {
        self.query(|db| db.prepare("SELECT topic_id FROM unread WHERE unread_count > 0")?.query_map([], |r| r.get(0))?.collect())
    }

    fn reset_unread(&self, topic_id: &str) {
        if self.unread_of(topic_id) <= 0 {
            return;
        }
        self.query(|db| {
            db.execute(
                "INSERT INTO unread (topic_id, last_read_at, unread_count) VALUES (?, ?, 0)
                 ON CONFLICT(topic_id) DO UPDATE SET last_read_at = excluded.last_read_at, unread_count = excluded.unread_count",
                params![topic_id, js::iso_time(js::now_ms())],
            )
        });
    }

    fn record_row(&self, input: &Value) -> Result<Option<Value>, String> {
        topics_server_attention::wiring::record_row(&self.log, input)
    }

    fn mark_rows_seen(&self, subject: &str, before: Option<&str>) {
        log_table::mark_group_notifications_seen(&locked(&self.db), &SystemEnv, subject, before, js::now_ms());
    }

    fn send_push(&self, payload: Value, notice: NoticeType) -> Result<(), String> {
        // Installed by the prefs wiring, after this one: asked when a push goes out.
        let push = self.app.upgrade().and_then(|app| app.services.find::<PushService>()).ok_or("not wired: server-prefs::PushService")?;
        topics_server_attention::wiring::send_push(push, &self.runtime, payload, notice)
    }

    fn describe(&self, subject: &str) -> Option<Value> {
        // A card's words travel with its state (`setCard`, from the task service).
        let topic_id = topic_id_of_subject(subject)?;
        let db = locked(&self.db);
        let row = db
            .query_row("SELECT name, archived, muted, project_path FROM topics WHERE id = ?", [topic_id], |r| {
                Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<i64>>(1)?, r.get::<_, Option<i64>>(2)?, r.get::<_, Option<String>>(3)?))
            })
            .optional()
            .ok()
            .flatten();
        let name = row.as_ref().and_then(|r| r.0.clone());
        let silenced = row.is_none_or(|(_, archived, muted, project)| {
            archived.unwrap_or(0) != 0 || muted.unwrap_or(0) != 0 || project.filter(|p| !p.is_empty()).is_some_and(|p| muted_projects(&db).contains(&p))
        });
        Some(json!({ "name": name, "silenced": silenced }))
    }

    fn build_announcement(&self, fact: &Value) -> Option<Value> {
        topics_server_attention::wiring::announcement(&Words, fact)
    }

    fn is_subagent(&self, subject: &str) -> bool {
        let Some(id) = Self::agent_of(subject) else { return false };
        self.query(|db| db.query_row("SELECT 1 FROM subagents WHERE id = ? LIMIT 1", [id], |_| Ok(())).optional()).flatten().is_some()
    }

    fn engage_subagent(&self, subject: &str) {
        let Some(id) = Self::agent_of(subject) else { return };
        self.query(|db| db.execute("UPDATE subagents SET engaged_at = COALESCE(engaged_at, ?) WHERE id = ?", params![js::iso_time(js::now_ms()), id]));
    }

    fn subagent_engaged(&self, subject: &str) -> bool {
        let Some(id) = Self::agent_of(subject) else { return false };
        self.query(|db| db.query_row("SELECT engaged_at FROM subagents WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional())
            .flatten()
            .flatten()
            .is_some_and(|at| !at.is_empty())
    }

    fn answers_parent(&self, subject: &str) -> bool {
        let Some(id) = Self::agent_of(subject) else { return false };
        self.query(|db| topics_server_chat::close_state::reader::answers_parent(db, id)).unwrap_or(false)
    }
}

/// The two text rules of other owners the announcements read.
struct Words;

impl topics_server_attention::ports::TurnWords for Words {
    fn notice_promises_resume(&self, text: &str) -> bool {
        topics_server_shared::server::cancelled_notice::notice_promises_resume(text)
    }

    fn question_asks_human(&self, question: Option<&topics_server_attention::api::Question>) -> bool {
        let options = question.and_then(|q| serde_json::to_value(q).ok()).and_then(|q| {
            q["options"].as_array().map(|list| list.iter().filter_map(|o| o.as_str().or_else(|| o["label"].as_str()).map(str::to_string)).collect::<Vec<_>>())
        });
        topics_server_tasks::pure::board_questions::question_asks_human(options.as_deref())
    }
}

/// What the routes of this file keep between requests.
struct Notices {
    db: Arc<Mutex<Connection>>,
    /// The number the badge says when it counts what waits on the person.
    /// What the push badge counts, by `dockCount` mode: every row that waits, and the ones the bell counts. Negative: not read yet.
    needs_you: AtomicI64,
    on_bell: AtomicI64,
    /// Every card of the feed, by id, as last read.
    cards: Arc<Mutex<HashMap<String, CardLookup>>>,
    /// Every area's routes, for the in-process reads.
    routes: OnceLock<Router<Ctx>>,
    /// The connection the owner's alerts are claimed on. Not `db`: the bell
    /// rings inside the claim and the badge reads `db` from inside the store.
    alerts: Register,
}

pub fn install(app: &Arc<App>) {
    let (Some(store_db), Some(log_db), Some(own_db), Some(alerts_db)) =
        (open_connection(app), open_connection(app), open_connection(app), open_connection(app))
    else {
        return;
    };
    let ports = StorePorts {
        app: Arc::downgrade(app),
        db: Arc::new(Mutex::new(store_db)),
        log: Log { db: Arc::new(Mutex::new(log_db)) },
        runtime: tokio::runtime::Handle::current(),
    };
    app.services.put(Arc::new(Mutex::new(AttentionStore::new(Box::new(ports)))));

    let notices = Arc::new(Notices {
        db: Arc::new(Mutex::new(own_db)),
        needs_you: AtomicI64::new(-1),
        on_bell: AtomicI64::new(-1),
        cards: Default::default(),
        routes: OnceLock::new(),
        alerts: Register(Mutex::new(alerts_db)),
    });
    let cards = notices.cards.clone();
    let file = dirs::app_data_dir().join("waiting-items.json");
    let waiting = WaitingStore::new(Some(file), Box::new(js::now_ms), Some(Box::new(move |id: &str| locked(&cards).get(id).cloned())), &WAITING_KINDS);
    app.services.put(Arc::new(Mutex::new(waiting)));
    app.services.put(notices);
}

/// «Decide» rings again while a question waits (`startDecideReminder`). Started
/// once the boot has read the attention table again (NOTIF-ROUTE-07).
pub(super) async fn run_decide_reminder(app: Arc<App>) {
    if quiet_skip("decide reminder") {
        return;
    }
    // A connection of its own: the store is locked while it answers, and its badge reads the other one.
    let Some(db) = open_connection(&app) else { return };
    let db = Arc::new(Mutex::new(db));
    loop {
        tokio::time::sleep(Duration::from_millis(TICK_MS)).await;
        let (app, db) = (app.clone(), db.clone());
        if let Err(error) = off_thread(move || ring_decisions(&app, &locked(&db))).await {
            eprintln!("[notices] decide reminder: {error}");
        }
    }
}

fn ring_decisions(app: &App, db: &Connection) {
    let Some(store) = app.services.find::<Mutex<AttentionStore>>() else { return };
    let env = topics_server_machine::Env::from_process();
    let zone = topics_server_machine::time::device_zone(Some(db), &env).iana_name().unwrap_or("UTC").to_string();
    let reminder = Reminder { db, now_ms: js::now_ms(), device_zone: &zone, project_id_for_path: &project_id_for_path };
    let rings = match reminder.ring_open_decisions(|| locked(&store).open_questions()) {
        Ok(rings) => rings,
        Err(error) => return eprintln!("[notices] decide reminder failed: {error}"),
    };
    let Some(hub) = app.services.find::<LocalHub>() else { return };
    for (person, frame) in rings {
        hub.send_to_windows(&frame, &|device| notice_person_of(db, device, false) == person);
    }
}

fn answer_or_500(result: Result<Response, String>) -> Response {
    result.unwrap_or_else(|error| {
        eprintln!("[attention] {error}");
        Reply::error(500, "Internal Server Error")
    })
}

/// Runs `step` on a connection off the async threads.
async fn off_thread<T: Send + 'static>(step: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(step).await.map_err(|e| e.to_string())
}

/// `readJSON`: `None` when there is no JSON to read, or nothing truthy in it.
fn body(bytes: &Bytes) -> Option<Value> {
    serde_json::from_slice::<Value>(bytes).ok().filter(|v| !matches!(v, Value::Null | Value::Bool(false)) && v != &json!(0) && v != &json!(""))
}

fn seen(app: &App, bytes: &Bytes) -> Response {
    let body = body(bytes).unwrap_or(Value::Null);
    // Checked rather than trusted: the body comes from the network.
    let items: Vec<Value> = body["items"]
        .as_array()
        .into_iter()
        .flatten()
        .take(MAX_SEEN_ITEMS)
        .filter(|it| it["subject"].as_str().is_some_and(is_attention_subject) && it["epoch"].as_f64().is_some_and(f64::is_finite))
        .map(|it| json!({ "subject": it["subject"], "epoch": it["epoch"], "turnAt": it["turnAt"].as_str() }))
        .collect();
    if items.is_empty() {
        return Reply::json_status(400, json!({ "error": "items required: [{ subject, epoch, turnAt }]" }));
    }
    let rows = locked(&app.services.get::<Mutex<AttentionStore>>()).mark_seen(&items, false);
    Reply::json(json!({ "ok": true, "rows": rows }))
}

/// Why the cards cannot be read yet.
const NO_CARDS: &str = "not wired: server-tasks-api::GET /api/all-boards/tasks";

/// What the feed of the board says of a card, for whoever waits on a person.
#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct FeedCard {
    id: Value,
    text: Value,
    status: Value,
    wait_on_person: Value,
    open_questions: Value,
    human_ask_class: Value,
    review_at: Value,
    updated_at: Value,
}

#[derive(serde::Deserialize)]
struct Feed {
    tasks: Vec<FeedCard>,
}

/// Every card of every board, as the feed of the board lists them.
async fn read_cards(app: &Arc<App>) -> Result<Vec<FeedCard>, String> {
    let notices = app.services.get::<Notices>();
    let routes = notices.routes.get_or_init(|| app.router()).clone();
    if !routes.has_routes() {
        return Err(NO_CARDS.into());
    }
    let owner = Caller { role: Some(Role::Owner), address: IpAddr::V4(Ipv4Addr::LOCALHOST), via_tunnel: false, ..Caller::unknown() };
    let (status, answer) = topics_server_attention::inprocess::get_as::<_, Feed>(routes, app.ctx.clone(), owner, "/api/all-boards/tasks").await?;
    let Some(Feed { tasks }) = answer.filter(|_| status == 200) else { return Err(NO_CARDS.into()) };
    let lookup = tasks
        .iter()
        .filter_map(|t| Some((t.id.as_str()?.to_string(), CardLookup { status: t.status.as_str()?.to_string(), waits: !t.wait_on_person.is_null() })))
        .collect();
    *locked(&notices.cards) = lookup;
    Ok(tasks)
}

/// The hub's list of items waiting goes into Topics' own inbox, and the bell
/// shows the inbox. `None` when there is no inbox.
pub(crate) fn ingest_hub_waiting(app: &App, hub_items: Option<&Vec<Value>>) -> Option<Value> {
    let waiting = app.services.find::<Mutex<WaitingStore>>()?;
    let mut waiting = locked(&waiting);
    if let Some(items) = hub_items {
        waiting.ingest_hub_items(items);
    }
    let cards = app.services.find::<Notices>().map(|n| locked(&n.cards).clone()).unwrap_or_default();
    // The bell must not show an item whose card already left review.
    waiting.sync_cards(Some(&|id: &str| cards.get(id).cloned()));
    Some(Value::Array(waiting.list()))
}

/// The cards the inbox reads an item's card from.
pub(crate) async fn refresh_waiting_cards(app: &Arc<App>) {
    if app.services.find::<Notices>().is_none() {
        return;
    }
    if let Err(error) = read_cards(app).await {
        eprintln!("[attention] a waiting item is not tied to its card: {error}");
    }
}

/// The questions of the chats still here: an archived chat asks nobody.
fn chat_questions(db: &Connection) -> Vec<Value> {
    use topics_server_chat::api::open_questions::list_all_open_questions;
    let live = |topic: &str| db.query_row("SELECT 1 FROM topics WHERE id = ? AND archived = 0", [topic], |_| Ok(())).optional().ok().flatten().is_some();
    let all = list_all_open_questions(db, &crate::wire::chat_around::AskPictures).unwrap_or_else(|error| {
        eprintln!("[attention] open questions not read: {error}");
        Vec::new()
    });
    all.into_iter().filter(|q| q["taskId"].is_null() && q["topicId"].as_str().is_some_and(live)).collect()
}

fn needs_you_rows(app: &App, tasks: &[FeedCard]) -> Vec<Value> {
    let notices = app.services.get::<Notices>();
    let cards: Vec<Value> = ["review", "backlog", "todo", "in_progress"]
        .iter()
        .flat_map(|status| tasks.iter().filter(move |t| t.status == *status && !t.wait_on_person.is_null()))
        .map(|t| {
            let since = if t.review_at.is_null() { &t.updated_at } else { &t.review_at };
            json!({ "id": t.id, "text": t.text, "waitOnPerson": t.wait_on_person, "openQuestions": t.open_questions, "humanAskClass": t.human_ask_class, "since": since })
        })
        .collect();
    let entries = {
        let waiting = app.services.get::<Mutex<WaitingStore>>();
        let mut waiting = locked(&waiting);
        let lookup = locked(&notices.cards).clone();
        waiting.sync_cards(Some(&|id: &str| lookup.get(id).cloned()));
        waiting.list()
    };
    let snapshots = locked(&app.services.get::<Mutex<AttentionStore>>()).list_snapshots();
    let questions = chat_questions(&locked(&notices.db));
    let rows = collect_needs_you(&cards, &entries, &snapshots, &questions, &|subject| {
        let id = topic_id_of_subject(subject)?;
        locked(&notices.db).query_row("SELECT name FROM topics WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten()
    });
    for (mode, count) in [("needs-you", &notices.needs_you), ("lit", &notices.on_bell)] {
        count.store(badge_count(mode, &rows, js::now_ms()), Ordering::Relaxed);
    }
    rows
}

/// What waits on the person, as `GET /api/needs-you` answers it: the digest's rows.
pub async fn needs_you(app: &Arc<App>) -> Result<Vec<Value>, String> {
    let tasks = read_cards(app).await?;
    let app = app.clone();
    off_thread(move || needs_you_rows(&app, &tasks)).await
}

fn hub_post(base: &str, body: Vec<u8>) -> PushRequest {
    PushRequest {
        endpoint: format!("{base}/api/attesa"), // allow-italian: the hub's own path
        method: "POST",
        headers: vec![("content-type", "application/json".into())],
        body: Some(body),
    }
}

/// The hub's own answer to a write that is not ours (`server/routes/hub.ts`):
/// never a redirect, never cached. The transport keeps no response headers, so
/// the type is told from the words.
async fn ask_hub(base: &str, body: Vec<u8>) -> Response {
    let refuse = |status: u16, error: String| Reply::json_status(status, json!({ "error": error, "upstream": "hub" }));
    let answer = match HttpTransport.send(hub_post(base, body)).await {
        Ok(answer) => answer,
        Err(why) => return refuse(502, format!("hub not reachable at {base}: {why}")),
    };
    if (300..400).contains(&answer.status) {
        return refuse(502, format!("hub answered a redirect ({})", answer.status));
    }
    let kind = if serde_json::from_str::<Value>(&answer.text).is_ok() { "application/json" } else { "text/plain;charset=utf-8" };
    let status = StatusCode::from_u16(answer.status).unwrap_or(StatusCode::BAD_GATEWAY);
    (status, [(header::CONTENT_TYPE, kind), (header::CACHE_CONTROL, "no-store")], answer.text).into_response()
}

/// `POST /api/hub/attesa`: an open or a close of a waiting item. A close is also
/// forwarded to the hub for the ids it bridged.
async fn waiting_write(app: Arc<App>, bytes: Bytes) -> Response {
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else { return Reply::json_status(400, json!({ "error": "invalid JSON" })) };
    let waiting = app.services.get::<Mutex<WaitingStore>>();
    let hub = std::env::var("TOPICS_HUB_URL")
        .ok()
        .map(|u| u.trim().trim_end_matches('/').to_string())
        .filter(|u| !u.is_empty())
        .or_else(|| (!std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1")).then(|| HUB_DEFAULT_URL.to_string()));
    // Which card a link names is read before the item is opened.
    if let Err(error) = read_cards(&app).await {
        eprintln!("[attention] a waiting item is not tied to its card: {error}");
    }
    if body["kind"] == "chiudi" { // allow-italian: the hub's wire verb
        let Some(id) = body["ref"].as_str().filter(|r| !r.is_empty()).map(str::to_string) else {
            return Reply::json_status(400, json!({ "error": "ref required" }));
        };
        let until = body.get("until").filter(|u| !u.is_null()).cloned();
        let (closed, hub_ids) = {
            let mut waiting = locked(&waiting);
            let hub_ids = waiting.hub_ids_of(&id);
            (waiting.close(&id, until.as_ref()), hub_ids)
        };
        if !closed {
            // Not ours: the hub's own handling, which needs its proxy.
            return match hub {
                None => Reply::json_status(503, json!({ "error": "hub not available on this server", "upstream": "hub" })),
                Some(base) => ask_hub(&base, bytes.to_vec()).await,
            };
        }
        if let Some(base) = hub {
            for hub_id in hub_ids {
                let mut close = json!({ "kind": "chiudi", "ref": hub_id }); // allow-italian: the hub's wire verb
                if let Some(until) = &until {
                    close["until"] = until.clone();
                }
                if let Err(error) = HttpTransport.send(hub_post(&base, js::stringify(&close).into_bytes())).await {
                    eprintln!("[attention] the hub did not hear a close: {error}");
                }
            }
        }
        crate::wire::system_around::read_back_hub(&app).await;
        return Reply::json(json!({ "ok": true }));
    }
    if let Some(why) = validate_waiting_open(&body, &WAITING_KINDS) {
        return Reply::json_status(400, json!({ "error": why }));
    }
    let item = locked(&waiting).open(&body, None, None);
    crate::wire::system_around::read_back_hub(&app).await;
    let mut answer = json!({ "ok": true });
    if let (Some(answer), Some(item)) = (answer.as_object_mut(), item.as_object()) {
        answer.extend(item.clone());
    }
    Reply::json(answer)
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    if app.services.find::<Notices>().is_none() {
        return Router::new();
    }
    // Push devices and the notification log are served by the prefs wiring.
    Router::new()
        .route("/api/attention/seen", post({ let app = app.clone(); move |bytes: Bytes| {
            let app = app.clone();
            async move { answer_or_500(off_thread(move || seen(&app, &bytes)).await) }
        } }))
        .route(
            "/api/needs-you",
            get({
                let app = app.clone();
                move || {
                    let app = app.clone();
                    async move {
                        match needs_you(&app).await {
                            Ok(rows) => Reply::json(rows),
                            Err(why) => {
                                eprintln!("[solo] {why}");
                                Reply::json_status(501, json!({ "error": why }))
                            }
                        }
                    }
                }
            }),
        )
        .route("/api/hub/attesa", post({ let app = app.clone(); move |bytes: Bytes| waiting_write(app, bytes) })) // allow-italian: the hub's own path
}

pub fn start(app: &Arc<App>) {
    let (Some(store), Some(notices)) = (app.services.find::<Mutex<AttentionStore>>(), app.services.find::<Notices>()) else {
        return;
    };
    let badge = notices.clone();
    locked(&store).set_badge_source(Some(Box::new(move || {
        let settings = read_settings(&locked(&badge.db));
        let count = if resolve_dock_count(&settings) == "needs-you" { &badge.needs_you } else { &badge.on_bell };
        // Before the first read of the cards the store answers with its own lit subjects.
        Some(count.load(Ordering::Relaxed)).filter(|n| *n >= 0).ok_or_else(|| "not read yet".into())
    })));
    // Turn facts left by other areas fire their deadlines here.
    tokio::spawn({
        let store = store.clone();
        async move {
            loop {
                tokio::time::sleep(TIMER_TICK).await;
                let store = store.clone();
                let ran = off_thread(move || {
                    let mut store = locked(&store);
                    let now = js::now_ms();
                    if store.next_timer().is_some_and(|due| due <= now) {
                        store.run_timers(now);
                    }
                })
                .await;
                if let Err(error) = ran {
                    eprintln!("[attention] timers: {error}");
                }
            }
        }
    });
    // A finished subject nobody opens ages into seen, when the setting says so (0 = never).
    let app_for_count = app.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(AGING_EVERY);
        every.tick().await;
        loop {
            every.tick().await;
            let (store, notices) = (store.clone(), notices.clone());
            let aged = off_thread(move || {
                let hours = resolve_finished_seen_after_hours(&read_settings(&locked(&notices.db)));
                locked(&store).age_finished_subjects(hours, js::now_ms())
            })
            .await;
            if let Err(error) = aged {
                eprintln!("[attention] aging failed: {error}");
            }
            // The badge's count of what waits, when the cards can be read.
            let _ = needs_you(&app_for_count).await;
        }
    });
}

/// The owner's alert, for the mail round and its rules: `"quiet"` keeps the
/// action pending, anything else is what became of it.
pub async fn owner_alert(app: &Arc<App>, subject: &str, scope: &str, title: &str, body: &str) -> String {
    let (Some(sender), Some(store), Some(notices)) =
        (app.services.find::<Sender>(), app.services.find::<Mutex<AttentionStore>>(), app.services.find::<Notices>())
    else {
        eprintln!("[attention] not wired: server-metering::OwnerAlert::raise");
        return "quiet".into();
    };
    let [subject, scope, title, body] = [subject, scope, title, body].map(str::to_string);
    let raised = off_thread(move || {
        let alert = OwnerAlert { sender: sender.clone(), bell: Arc::new(Bell { store }) };
        let request = OwnerAlertRequest { subject: &subject, scope: &scope, title: &title, body: &body, job_id: None };
        let (raised, outside) = alert.raise(&locked(&notices.alerts.0), &request)?;
        // Outside the app, off the lock of the claim. The bell already rang.
        if let Some(outside) = outside {
            if let Err(error) = sender.send(&notices.alerts, &outside) {
                eprintln!("[attention] owner alert not delivered: {error:?}");
            }
        }
        Ok::<_, Fail>(raised)
    })
    .await;
    match raised {
        Ok(Ok(Raised::Sent)) => "sent".into(),
        Ok(Ok(Raised::AlreadyToday)) => "already-today".into(),
        Ok(Ok(Raised::Quiet)) => "quiet".into(),
        Ok(Err(error)) => {
            eprintln!("[attention] owner alert failed: {error:?}");
            "quiet".into()
        }
        Err(error) => {
            eprintln!("[attention] owner alert failed: {error}");
            "quiet".into()
        }
    }
}

#[cfg(test)]
mod muted_board_tests {
    use super::*;

    #[test]
    fn a_board_is_muted_by_its_folder() {
        let db = Connection::open_in_memory().unwrap();
        assert!(!board_muted(&db, "b1"), "no settings, nothing muted");
        db.execute_batch(
            "CREATE TABLE ui_state (key TEXT, value TEXT); CREATE TABLE projects (id TEXT, path TEXT); \
             INSERT INTO projects VALUES ('b1', '/work/quiet'), ('b2', '/work/loud'); \
             INSERT INTO ui_state VALUES ('settings', '{\"mutedProjects\":[\"/work/quiet\",\"/work/unlisted\"]}')",
        )
        .unwrap();
        assert!(board_muted(&db, "b1"));
        assert!(!board_muted(&db, "b2"));
        assert!(board_muted(&db, &project_id_for_path("/work/unlisted")));
    }
}
