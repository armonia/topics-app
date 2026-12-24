//! The bell, push and waiting items.
//!
//! What this puts in the registry, for the neighbours that report facts:
//! `Mutex<AttentionStore>` (turns, waits, background work, terminals),
//! `PushService` and `Mutex<WaitingStore>`. A store method reads and writes the
//! database: call it off the async threads.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Duration;

use axum::body::Bytes;
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use topics_server_attention::api::{
    badge_count, collect_needs_you, device_label_from_user_agent, is_attention_subject, parse_notification_input, parse_when_open, resolve_dock_count,
    resolve_finished_seen_after_hours, terminal_id_of_subject, to_device_view, topic_id_of_subject, validate_waiting_open, AttentionStore, CardLookup,
    DeliverableSubscription, HttpTransport, NotificationRecordInput, OutgoingPushPayload, PushDeviceRow, PushService, PushTransport, WaitingStore,
};
use topics_server_attention::ports::{AttentionPorts, NotificationPorts, PushPorts};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_core::{dirs, js, settings, Caller, Ctx, Reply, Role};
use topics_server_db::{notification_log as log_table, SystemEnv};
use topics_server_metering::schedule::deliver::owner_alert::{OwnerAlert, OwnerAlertRequest, Raised};

use crate::App;

/// `MAX_SEEN_ITEMS` of `server/routes/attention.ts`.
const MAX_SEEN_ITEMS: usize = 500;
/// `WAITING_KINDS` of `shared/waiting-kind.ts`.
const WAITING_KINDS: [&str; 4] = ["decisione", "spesa", "pubblico", "vista"]; // allow-italian: the hub's wire values
/// `HUB_DEFAULT_URL` of `server/routes/hub.ts`.
const HUB_DEFAULT_URL: &str = "http://127.0.0.1:3360";
const AGING_EVERY: Duration = Duration::from_secs(10 * 60);
const TIMER_TICK: Duration = Duration::from_millis(200);

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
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

/// `server/lib/quiet-mode.ts`.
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

struct Push {
    db: Arc<Mutex<Connection>>,
    root: PathBuf,
}

impl PushPorts for Push {
    fn quiet_skip(&self, what: &str) -> bool {
        quiet_skip(what)
    }

    fn vapid_keys_path(&self) -> PathBuf {
        dirs::state_dir(&self.root).join(".state").join("vapid-keys.json")
    }

    fn legacy_vapid_keys_path(&self) -> Option<PathBuf> {
        let folder = ["TOPICS_DATA_DIR", "DATA_DIR"].iter().find_map(|name| std::env::var_os(name).filter(|v| !v.is_empty()));
        Some(folder.map(PathBuf::from).unwrap_or_else(|| self.root.join("server")).join("vapid-keys.json"))
    }

    fn vapid_subject(&self) -> Option<String> {
        std::env::var("VAPID_SUBJECT").ok()
    }

    fn deliverable_subscriptions(&self) -> Result<Vec<DeliverableSubscription>, String> {
        topics_server_attention::api::deliverable_subscriptions(&locked(&self.db)).map_err(|e| e.to_string())
    }

    fn remove_subscription(&self, endpoint: &str) {
        if let Err(error) = locked(&self.db).execute("DELETE FROM push_subscriptions WHERE endpoint = ?", [endpoint]) {
            eprintln!("[push] an expired subscription was not removed: {error}");
        }
    }

    fn transport(&self) -> Arc<dyn PushTransport> {
        Arc::new(HttpTransport)
    }
}

struct StorePorts {
    app: Weak<App>,
    db: Arc<Mutex<Connection>>,
    log: Log,
    push: Arc<PushService>,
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

    fn send_push(&self, payload: Value) -> Result<(), String> {
        topics_server_attention::wiring::send_push(self.push.clone(), &self.runtime, payload)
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
    needs_you: AtomicI64,
    /// Every card of the feed, by id, as last read.
    cards: Arc<Mutex<HashMap<String, CardLookup>>>,
    /// Every area's routes, for the in-process reads.
    routes: OnceLock<Router<Ctx>>,
}

pub fn install(app: &Arc<App>) {
    let (Some(store_db), Some(push_db), Some(log_db), Some(own_db)) = (open_connection(app), open_connection(app), open_connection(app), open_connection(app))
    else {
        return;
    };
    let push = Arc::new(PushService::new(Arc::new(Push { db: Arc::new(Mutex::new(push_db)), root: app.root.clone() })));
    app.services.put(push.clone());

    let ports = StorePorts {
        app: Arc::downgrade(app),
        db: Arc::new(Mutex::new(store_db)),
        log: Log { db: Arc::new(Mutex::new(log_db)) },
        push,
        runtime: tokio::runtime::Handle::current(),
    };
    app.services.put(Arc::new(Mutex::new(AttentionStore::new(Box::new(ports)))));

    let notices = Arc::new(Notices {
        db: Arc::new(Mutex::new(own_db)),
        needs_you: AtomicI64::new(0),
        cards: Default::default(),
        routes: OnceLock::new(),
    });
    let cards = notices.cards.clone();
    let file = dirs::app_data_dir().join("waiting-items.json");
    let waiting = WaitingStore::new(Some(file), Box::new(js::now_ms), Some(Box::new(move |id: &str| locked(&cards).get(id).cloned())), &WAITING_KINDS);
    app.services.put(Arc::new(Mutex::new(waiting)));
    app.services.put(notices);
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

const DEVICE_COLUMNS: &str = "endpoint, device_id, device_label, enabled, when_open, user_agent, created_at, last_seen_at";

fn device_row(r: &rusqlite::Row) -> rusqlite::Result<PushDeviceRow> {
    Ok(PushDeviceRow {
        device_id: r.get(1)?,
        device_label: r.get(2)?,
        enabled: r.get(3)?,
        when_open: r.get(4)?,
        user_agent: r.get(5)?,
        created_at: r.get(6)?,
        last_seen_at: r.get(7)?,
    })
}

fn subscribe(db: &Connection, caller: &Caller, agent: Option<&str>, bytes: &Bytes) -> rusqlite::Result<Response> {
    let Some(body) = body(bytes) else { return Ok(Reply::json_status(400, json!({ "error": "Invalid JSON" }))) };
    let text = |v: &Value| v.as_str().filter(|s| !s.is_empty()).map(str::to_string);
    let (Some(endpoint), Some(p256dh), Some(auth)) = (text(&body["endpoint"]), text(&body["keys"]["p256dh"]), text(&body["keys"]["auth"])) else {
        return Ok(Reply::json_status(400, json!({ "error": "Invalid subscription" })));
    };
    let agent = agent.filter(|a| !a.is_empty());
    let label = text(&body["label"]).map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).map(|l| l.chars().take(60).collect::<String>());
    let label = label.unwrap_or_else(|| device_label_from_user_agent(agent).to_string());
    let id = text(&body["deviceId"]).map(|d| d.trim().to_string()).filter(|d| !d.is_empty()).map(|d| d.chars().take(64).collect::<String>());
    // The paired device comes from the identity of the request, never from the body.
    let paired = caller.device.clone();
    if let Some(id) = &id {
        db.execute("DELETE FROM push_subscriptions WHERE device_id = ? AND endpoint != ?", params![id, endpoint])?;
    }
    db.execute(
        "INSERT INTO push_subscriptions (endpoint, keys_p256dh, keys_auth, user_agent, device_id, device_label, auth_device_id, last_seen_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, datetime('now'))
         ON CONFLICT(endpoint) DO UPDATE SET
           keys_p256dh = ?2, keys_auth = ?3, user_agent = ?4, device_id = ?5, device_label = ?6, auth_device_id = ?7, last_seen_at = datetime('now')",
        params![endpoint, p256dh, auth, agent, id, label, paired],
    )?;
    let row = db.query_row(&format!("SELECT {DEVICE_COLUMNS} FROM push_subscriptions WHERE endpoint = ?"), [&endpoint], device_row).optional()?;
    let device = row.map(|row| serde_json::to_value(to_device_view(&row, id.as_deref())).unwrap_or(Value::Null));
    Ok(Reply::json(json!({ "ok": true, "device": device })))
}

fn preferences(db: &Connection, bytes: &Bytes) -> rusqlite::Result<Response> {
    let refuse = |status: u16, why: &str| Ok(Reply::json_status(status, json!({ "error": why })));
    let Some(body) = body(bytes) else { return refuse(400, "Invalid JSON") };
    let (device, endpoint) = (body["deviceId"].as_str(), body["endpoint"].as_str());
    let Some(key) = device.or(endpoint) else { return refuse(400, "deviceId or endpoint required") };
    let enabled = body["enabled"].as_bool();
    let mut when_open = None;
    if body.get("whenOpen").is_some() {
        let Some(parsed) = body["whenOpen"].as_str().and_then(parse_when_open) else { return refuse(400, "whenOpen must be 'native' or 'in-app'") };
        when_open = serde_json::to_value(parsed).ok().and_then(|v| v.as_str().map(str::to_string));
    }
    if enabled.is_none() && when_open.is_none() {
        return refuse(400, "nothing to update");
    }
    let column = if device.is_some() { "device_id" } else { "endpoint" };
    db.execute(
        &format!("UPDATE push_subscriptions SET enabled = COALESCE(?, enabled), when_open = COALESCE(?, when_open) WHERE {column} = ?"),
        params![enabled.map(i64::from), when_open, key],
    )?;
    let row = db.query_row(&format!("SELECT {DEVICE_COLUMNS} FROM push_subscriptions WHERE {column} = ?"), [key], device_row).optional()?;
    let Some(row) = row else { return refuse(404, "device not found") };
    let this = device.map(str::to_string).or_else(|| row.device_id.clone());
    Ok(Reply::json(json!({ "ok": true, "device": to_device_view(&row, this.as_deref()) })))
}

fn unsubscribe(db: &Connection, bytes: &Bytes) -> rusqlite::Result<Response> {
    let Some(body) = body(bytes) else { return Ok(Reply::json_status(400, json!({ "error": "Invalid JSON" }))) };
    let Some(endpoint) = body["endpoint"].as_str().filter(|e| !e.is_empty()) else { return Ok(Reply::json_status(400, json!({ "error": "endpoint required" }))) };
    db.execute("DELETE FROM push_subscriptions WHERE endpoint = ?", [endpoint])?;
    Ok(Reply::json(json!({ "ok": true })))
}

fn record(app: &App, notices: &Notices, owner: bool, bytes: &Bytes) -> Response {
    let body = body(bytes).unwrap_or(Value::Null);
    let Some(input) = parse_notification_input(&body) else { return Reply::json_status(400, json!({ "error": "Invalid notification" })) };
    let wants_push = body["push"] == Value::Bool(true);
    // A push reaches every device: only the owner may ask for one.
    if wants_push && !owner {
        return Reply::json_status(403, json!({ "error": "owner required", "code": "owner_required" }));
    }
    let row = serde_json::to_value(&input).ok().and_then(|value| locked(&app.services.get::<Mutex<AttentionStore>>()).record_history_row(&value));
    if row.is_some() && wants_push {
        let push = app.services.get::<PushService>();
        let payload = OutgoingPushPayload {
            title: input.title.clone(),
            body: input.body.clone().unwrap_or_default(),
            tag: Some(input.dedupe_key.clone()),
            url: Some("/".into()),
            ..Default::default()
        };
        tokio::runtime::Handle::current().spawn(async move {
            if let Err(error) = push.send_to_all(payload).await {
                eprintln!("[notifications] push failed: {error}");
            }
        });
    }
    let keys: Vec<Value> = log_table::unseen_snapshot(&locked(&notices.db), &SystemEnv)
        .into_iter()
        .filter_map(|key| match key {
            rusqlite::types::Value::Text(t) => Some(Value::from(t)),
            _ => None,
        })
        .collect();
    Reply::json(json!({ "ok": true, "recorded": row.is_some(), "row": row, "unseen": keys.len(), "unseenKeys": keys }))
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

/// Every card of every board, as the feed of the board lists them.
async fn read_cards(app: &Arc<App>) -> Result<Vec<Value>, String> {
    let notices = app.services.get::<Notices>();
    let routes = notices.routes.get_or_init(|| app.router()).clone();
    if !routes.has_routes() {
        return Err(NO_CARDS.into());
    }
    let owner = Caller { role: Some(Role::Owner), address: IpAddr::V4(Ipv4Addr::LOCALHOST), via_tunnel: false, ..Caller::unknown() };
    let (status, answer) = topics_server_attention::inprocess::get(routes, app.ctx.clone(), owner, "/api/all-boards/tasks").await?;
    let Some(tasks) = answer["tasks"].as_array().filter(|_| status == 200) else { return Err(NO_CARDS.into()) };
    let lookup = tasks
        .iter()
        .filter_map(|t| {
            let card = CardLookup { status: t["status"].as_str()?.to_string(), waits: !t["waitOnPerson"].is_null() };
            Some((t["id"].as_str()?.to_string(), card))
        })
        .collect();
    *locked(&notices.cards) = lookup;
    Ok(tasks.clone())
}

fn needs_you_rows(app: &App, tasks: &[Value]) -> Vec<Value> {
    let notices = app.services.get::<Notices>();
    let cards: Vec<Value> = ["review", "backlog", "todo", "in_progress"]
        .iter()
        .flat_map(|status| tasks.iter().filter(move |t| t["status"] == *status && !t["waitOnPerson"].is_null()))
        .map(|t| {
            let since = if t["reviewAt"].is_null() { &t["updatedAt"] } else { &t["reviewAt"] };
            json!({ "id": t["id"], "text": t["text"], "waitOnPerson": t["waitOnPerson"], "humanAskClass": t["humanAskClass"], "since": since })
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
    let rows = collect_needs_you(&cards, &entries, &snapshots, &|subject| {
        let id = topic_id_of_subject(subject)?;
        locked(&notices.db).query_row("SELECT name FROM topics WHERE id = ?", [id], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten()
    });
    notices.needs_you.store(rows.len() as i64, Ordering::Relaxed);
    rows
}

/// What waits on the person, as `GET /api/needs-you` answers it: the digest's rows.
pub async fn needs_you(app: &Arc<App>) -> Result<Vec<Value>, String> {
    let tasks = read_cards(app).await?;
    let app = app.clone();
    off_thread(move || needs_you_rows(&app, &tasks)).await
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
                Some(_) => Reply::json_status(501, json!({ "error": "not wired: server-hub::proxy of /api/hub/attesa" })),
            };
        }
        if let Some(base) = hub {
            for hub_id in hub_ids {
                let mut close = json!({ "kind": "chiudi", "ref": hub_id }); // allow-italian: the hub's wire verb
                if let Some(until) = &until {
                    close["until"] = until.clone();
                }
                let request = topics_server_attention::notify::webpush::PushRequest {
                    endpoint: format!("{base}/api/attesa"), // allow-italian: the hub's own path
                    method: "POST",
                    headers: vec![("content-type", "application/json".into())],
                    body: Some(js::stringify(&close).into_bytes()),
                };
                if let Err(error) = HttpTransport.send(request).await {
                    eprintln!("[attention] the hub did not hear a close: {error}");
                }
            }
        }
        return Reply::json(json!({ "ok": true }));
    }
    if let Some(why) = validate_waiting_open(&body, &WAITING_KINDS) {
        return Reply::json_status(400, json!({ "error": why }));
    }
    let item = locked(&waiting).open(&body, None, None);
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
    let on_db = |app: Arc<App>, step: Box<dyn FnOnce(&Connection) -> rusqlite::Result<Response> + Send>| async move {
        let notices = app.services.get::<Notices>();
        answer_or_500(off_thread(move || step(&locked(&notices.db)).map_err(|e| e.to_string())).await.and_then(|r| r))
    };
    Router::new()
        .route(
            "/api/push/subscribe",
            post({
                let app = app.clone();
                move |ctx: Ctx, headers: axum::http::HeaderMap, bytes: Bytes| {
                    let agent = headers.get("user-agent").and_then(|v| v.to_str().ok()).map(str::to_string);
                    on_db(app.clone(), Box::new(move |db| subscribe(db, &ctx.caller, agent.as_deref(), &bytes)))
                }
            }),
        )
        .route("/api/push/devices/prefs", post({ let app = app.clone(); move |bytes: Bytes| on_db(app.clone(), Box::new(move |db| preferences(db, &bytes))) }))
        .route("/api/push/unsubscribe", post({ let app = app.clone(); move |bytes: Bytes| on_db(app.clone(), Box::new(move |db| unsubscribe(db, &bytes))) }))
        .route(
            "/api/notifications",
            post({
                let app = app.clone();
                move |ctx: Ctx, bytes: Bytes| {
                    let app = app.clone();
                    async move {
                        let owner = ctx.caller.is_owner() || (ctx.caller.role.is_none() && ctx.caller.is_loopback() && !ctx.caller.via_tunnel);
                        answer_or_500(off_thread(move || record(&app, &app.services.get::<Notices>(), owner, &bytes)).await)
                    }
                }
            }),
        )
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
    let (Some(store), Some(notices), Some(push)) =
        (app.services.find::<Mutex<AttentionStore>>(), app.services.find::<Notices>(), app.services.find::<PushService>())
    else {
        return;
    };
    // The keys exist from boot, as `GET /api/push/vapid-public-key` expects them.
    if let Err(error) = push.init_vapid() {
        eprintln!("[push] no VAPID keys: {error}");
    }
    let badge = notices.clone();
    locked(&store).set_badge_source(Some(Box::new(move || {
        // The lit count is the store's own; asked from inside it, the store answers it itself.
        let settings = read_settings(&locked(&badge.db));
        match resolve_dock_count(&settings) {
            "needs-you" => Ok(badge_count("needs-you", 0, badge.needs_you.load(Ordering::Relaxed))),
            _ => Err("lit".into()),
        }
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
    // The state is re-read at every start only once somebody can say which
    // processes are alive; without that, live background work would be ended.
    eprintln!("[attention] not wired: server-claude-code::session_has_background_work (no boot recomposition, no external waits)");
}

/// The owner's alert, for the mail round and its rules: `"quiet"` keeps the
/// action pending, anything else is what became of it.
pub async fn owner_alert(app: &Arc<App>, subject: &str, scope: &str, title: &str, body: &str) -> String {
    let (Some(alert), Some(notices)) = (app.services.find::<OwnerAlert>(), app.services.find::<Notices>()) else {
        eprintln!("[attention] not wired: server-metering::OwnerAlert::raise");
        return "quiet".into();
    };
    let [subject, scope, title, body] = [subject, scope, title, body].map(str::to_string);
    let raised = off_thread(move || {
        let request = OwnerAlertRequest { subject: &subject, scope: &scope, title: &title, body: &body, job_id: None };
        let raised = alert.raise(&locked(&notices.db), &request);
        raised.map(|(raised, outside)| {
            if outside.is_some() {
                eprintln!("[attention] not wired: server-metering::Sender::send (the alert rang the bell only)");
            }
            raised
        })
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
