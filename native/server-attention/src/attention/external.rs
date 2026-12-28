//! `server/attention/external-waits.ts`: the waits of a chat that live outside
//! its CLI, rebuilt from the database (which is only read here).

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Map, Value};
use topics_server_core::js::stringify;
use topics_server_core::rusqlite::{self, Connection, Params, Row};

use super::compose::{is_external_wait_kind, is_recurring, kind_of, TaskMap};
use super::js::{iso, parse_date, text, trim, truthy};
use crate::ports::ExternalWaitsHost;

fn task(kind: &str, label: &str, started_at: &str) -> Value {
    json!({ "kind": kind, "label": label, "startedAt": started_at })
}

/// A wait key of a mail wait says less than the plain label.
fn wait_label(reason: Option<&str>) -> String {
    match reason.map(trim).filter(|r| !r.is_empty()) {
        None => "in attesa".into(),
        Some(r) if r.starts_with("mail-wait:") => "in attesa di una mail".into(),
        Some(r) => r.into(),
    }
}

/// `cardWaitTask` on a `CardWaitRow` object.
pub fn card_wait_task(card: &Value) -> Option<Value> {
    let s = |k: &str| card[k].as_str().unwrap_or("");
    if s("status") == "done" {
        return None;
    }
    let since = s("since");
    if s("dispatchState") == "waiting" && s("status") == "todo" && card["waitReason"].as_str().is_some_and(|r| !trim(r).is_empty()) {
        return Some(task("card-wait", &wait_label(card["waitReason"].as_str()), since));
    }
    if s("checksState") == "running" && truthy(card.get("checksLive")) {
        return Some(task("card-wait", "check pre-review", since));
    }
    (s("status") == "review" && !s("landIntent").is_empty() && s("stage") == "ci" && s("landingState") != "landed").then(|| task("card-wait", "merge in coda", since))
}

pub fn mail_wait_task(from_match: &str, created_at: &str) -> Value {
    task("mail", from_match, created_at)
}

pub fn pr_wait_task(pr_number: i64, created_at: &str) -> Value {
    task("pr", &format!("PR #{pr_number}"), created_at)
}

/// `localWaitTask`: a path is named by its last part, what a person recognises in a one-line label.
pub fn local_wait_task(kind: &str, target: &str, created_at: &str) -> Value {
    let label = match kind {
        "file" => target.split(['\\', '/']).rfind(|part| !part.is_empty()).unwrap_or(target).to_string(),
        "pid" => format!("pid {target}"),
        _ => target.to_string(),
    };
    task("local", &label, created_at)
}

/// `scheduledJobTask` on a `ScheduledJobRowLite` object.
pub fn scheduled_job_task(job: &Value, now_ms: i64) -> Option<Value> {
    let ahead = truthy(job.get("enabled"))
        && !truthy(job.get("awaitingOwner"))
        && job["nextRunAt"].as_str().and_then(parse_date).is_some_and(|next| next > now_ms);
    if !ahead && !truthy(job.get("running")) {
        return None;
    }
    let mut out = json!({ "kind": "scheduled", "label": job["name"], "startedAt": job["createdAt"] });
    if job["scheduleKind"] != "at" {
        out["recurring"] = json!(true);
    }
    Some(out)
}

/// A map with its external waits replaced by `external`.
pub fn with_external_waits(tasks: &TaskMap, external: &TaskMap) -> TaskMap {
    let mut out: TaskMap = tasks.iter().filter(|(_, t)| !is_external_wait_kind(kind_of(t))).map(|(k, v)| (k.clone(), v.clone())).collect();
    for (id, t) in external {
        let mut t = t.clone();
        if let Some(old) = tasks.get(id).filter(|old| kind_of(old) == kind_of(&t)) {
            if let (Some(object), Some(started)) = (t.as_object_mut(), old.get("startedAt")) {
                object.insert("startedAt".into(), started.clone());
            }
        }
        out.insert(id.clone(), t);
    }
    out
}

/// The same waits, compared on what the person reads: kind, label, recurring.
pub fn same_external_waits(a: Option<&TaskMap>, b: Option<&TaskMap>) -> bool {
    let empty = Map::new();
    let (a, b) = (a.unwrap_or(&empty), b.unwrap_or(&empty));
    a.len() == b.len()
        && a.iter().all(|(id, x)| b.get(id).is_some_and(|y| kind_of(x) == kind_of(y) && x.get("label") == y.get("label") && is_recurring(x) == is_recurring(y)))
}

/// The external waits by session key, in the order they were read.
#[derive(Debug, Default, Clone)]
pub struct Waits(pub Vec<(String, TaskMap)>);

impl Waits {
    pub fn get(&self, session_key: &str) -> Option<&TaskMap> {
        self.0.iter().find(|(k, _)| k == session_key).map(|(_, m)| m)
    }

    fn add(&mut self, session_key: Option<String>, id: String, task: Option<Value>) {
        let (Some(key), Some(task)) = (session_key.filter(|k| !k.is_empty()), task) else { return };
        match self.0.iter_mut().find(|(k, _)| *k == key) {
            Some((_, map)) => {
                map.insert(id, task);
            }
            None => self.0.push((key, Map::from_iter([(id, task)]))),
        }
    }

    pub fn to_value(&self) -> Value {
        Value::Object(self.0.iter().map(|(k, m)| (k.clone(), Value::Object(m.clone()))).collect())
    }
}

/// A read that fails contributes nothing, and says so once.
fn rows<T>(db: &Connection, name: &'static str, sql: &str, params: impl Params, row: impl Fn(&Row) -> rusqlite::Result<T>) -> Vec<T> {
    let read = || -> rusqlite::Result<Vec<T>> {
        let mut statement = db.prepare(sql)?;
        let rows = statement.query_map(params, &row)?.collect();
        rows
    };
    read().unwrap_or_else(|error| {
        static WARNED: OnceLock<Mutex<HashSet<&'static str>>> = OnceLock::new();
        if WARNED.get_or_init(Default::default).lock().is_ok_and(|mut w| w.insert(name)) {
            eprintln!("[external-waits] the {name} read failed, those waits are not shown: {error}");
        }
        Vec::new()
    })
}

/// Every chat's external waits as the database says now.
pub fn read_external_waits(db: &Connection, now_ms: i64, checks_running: &dyn Fn(&str) -> bool) -> Waits {
    let mut out = Waits::default();
    let cards = rows(
        db,
        "cards",
        "SELECT t.id, t.status, t.dispatch_state, t.wait_reason, t.checks_state, t.land_intent, t.stage, t.landing_state,
            CASE WHEN t.dispatch_state = 'waiting' THEN t.wait_since WHEN t.checks_state = 'running' THEN t.checks_at ELSE t.land_intent_at END AS since,
            t.updated_at, tp.session_key
       FROM tasks t JOIN topics tp ON tp.id = COALESCE(t.assigned_topic_id, t.topic_id)
      WHERE t.archived = 0 AND t.status != 'done'
        AND ((t.dispatch_state = 'waiting' AND t.status = 'todo' AND TRIM(COALESCE(t.wait_reason, '')) != '') OR t.checks_state = 'running' OR (t.status = 'review' AND t.land_intent IS NOT NULL AND t.stage = 'ci'))",
        [],
        |r| {
            let s = |i: usize| r.get::<_, Option<String>>(i);
            let id: String = r.get(0)?;
            let checks = s(4)?;
            let live = checks.as_deref() == Some("running") && checks_running(&id);
            let since = s(8)?.or(s(9)?);
            let card = json!({ "status": s(1)?, "dispatchState": s(2)?, "waitReason": s(3)?, "checksState": checks, "checksLive": live,
                "landIntent": s(5)?, "stage": s(6)?, "landingState": s(7)?, "since": since });
            Ok((s(10)?, id, card))
        },
    );
    for (session, id, card) in cards {
        out.add(session, format!("card-wait:{id}"), card_wait_task(&card));
    }
    let now = iso(now_ms);
    let waits = rows(
        db,
        "mail waits",
        "SELECT w.id, w.owner_kind, w.owner_id, w.from_match, w.created_at,
            CASE WHEN w.owner_kind = 'chat' THEN w.owner_id ELSE tp.session_key END AS session_key
       FROM mail_waits w
       LEFT JOIN tasks t ON w.owner_kind = 'card' AND t.id = w.owner_id
       LEFT JOIN topics tp ON tp.id = COALESCE(t.assigned_topic_id, t.topic_id)
      WHERE w.status = 'open' AND w.expires_at > ?",
        [&now],
        |r| Ok((r.get::<_, Option<String>>(5)?, r.get::<_, String>(0)?, mail_wait_task(&r.get::<_, String>(3)?, &r.get::<_, String>(4)?))),
    );
    for (session, id, task) in waits {
        out.add(session, format!("mail:{id}"), Some(task));
    }
    let prs = rows(
        db,
        "pull request waits",
        "SELECT id, session_key, pr_number, created_at FROM pr_waits WHERE state = 'open' AND expires_at > ?",
        [&now],
        |r| Ok((r.get::<_, Option<String>>(1)?, r.get::<_, String>(0)?, pr_wait_task(r.get(2)?, &r.get::<_, String>(3)?))),
    );
    for (session, id, task) in prs {
        out.add(session, format!("pr:{id}"), Some(task));
    }
    let locals = rows(
        db,
        "local waits",
        "SELECT id, session_key, kind, target, created_at FROM local_waits WHERE state = 'open' AND expires_at > ?",
        [&now],
        |r| Ok((r.get::<_, Option<String>>(1)?, r.get::<_, String>(0)?, local_wait_task(&r.get::<_, String>(2)?, &r.get::<_, String>(3)?, &r.get::<_, String>(4)?))),
    );
    for (session, id, task) in locals {
        out.add(session, format!("local:{id}"), Some(task));
    }
    let jobs = rows(
        db,
        "scheduled jobs",
        "SELECT j.id, j.name, j.enabled, j.awaiting_owner, j.next_run_at, j.schedule_json, j.created_at,
            EXISTS (SELECT 1 FROM scheduled_job_runs r WHERE r.job_id = j.id AND r.status IN ('starting', 'running')) AS running,
            (SELECT r.process_ref FROM scheduled_job_runs r WHERE r.job_id = j.id AND r.process_ref IS NOT NULL ORDER BY r.created_at DESC LIMIT 1) AS session_key
       FROM scheduled_jobs j
      WHERE j.deleted_at IS NULL AND COALESCE(j.shadow, 0) = 0
        AND json_extract(j.action_json, '$.kind') = 'agent' AND json_extract(j.action_json, '$.chatMode') = 'keep'",
        [],
        |r| {
            // An unreadable schedule is treated as recurring.
            let schedule = r.get::<_, Option<String>>(5)?.and_then(|t| serde_json::from_str::<Value>(&t).ok());
            let kind = schedule.as_ref().and_then(|v| text(v.as_object()?, "kind")).unwrap_or("cron").to_string();
            let job = json!({ "name": r.get::<_, Option<String>>(1)?, "enabled": r.get::<_, i64>(2)? == 1, "awaitingOwner": r.get::<_, Option<i64>>(3)? == Some(1),
                "nextRunAt": r.get::<_, Option<String>>(4)?, "running": r.get::<_, i64>(7)? == 1, "scheduleKind": kind, "createdAt": r.get::<_, Option<String>>(6)? });
            Ok((r.get::<_, Option<String>>(8)?, r.get::<_, String>(0)?, job))
        },
    );
    for (session, id, job) in jobs {
        out.add(session, format!("scheduled:{id}"), scheduled_job_task(&job, now_ms));
    }
    out
}

/// How long a burst of announcements waits to become one reading.
pub const COALESCE_MS: i64 = 200;
const CARD_SIGNATURES_KEEP: usize = 5000;
const CARD_FIELDS: [&str; 10] = ["status", "archived", "dispatchState", "waitReason", "checksState", "landIntent", "stage", "landingState", "assignedTopicId", "topicId"];

/// The last reading per session (`configureExternalWaits`). The read itself is
/// handed in, as is the clock: the owner runs [`Self::refresh`] when
/// [`Self::due`] says so.
#[derive(Default)]
pub struct ExternalWaits {
    current: Waits,
    pending: Option<i64>,
    signatures: HashMap<String, String>,
}

impl ExternalWaits {
    pub fn of(&self, session_key: &str) -> TaskMap {
        self.current.get(session_key).cloned().unwrap_or_default()
    }

    /// Takes a new reading and tells the host every session whose waits changed.
    pub fn refresh(&mut self, next: Waits, host: &mut dyn ExternalWaitsHost) -> Vec<String> {
        let mut changed: Vec<String> = Vec::new();
        for (key, _) in self.current.0.iter().chain(&next.0) {
            if !changed.contains(key) && !same_external_waits(self.current.get(key), next.get(key)) {
                changed.push(key.clone());
            }
        }
        self.current = next;
        for key in &changed {
            host.changed(key);
        }
        changed
    }

    /// The boot's reading: every session whose saved map holds a wait is rewritten too.
    pub fn rebuild(&mut self, next: Waits, host: &mut dyn ExternalWaitsHost) -> Vec<String> {
        let stale = json!({ "kind": "card-wait", "label": "", "startedAt": "" });
        self.current = Waits(host.persisted().into_iter().map(|k| (k, Map::from_iter([("boot:stale".to_string(), stale.clone())]))).collect());
        self.refresh(next, host)
    }

    /// Something a wait reads changed: one reading soon.
    pub fn note_changed(&mut self, now_ms: i64) {
        self.pending.get_or_insert(now_ms + COALESCE_MS);
    }

    /// An outbound frame: a wait for a mail or a local fact, or a card whose wait fields moved asks for a reading.
    pub fn note_frame(&mut self, message: &Value, now_ms: i64) {
        let Some(kind) = message["type"].as_str() else { return };
        if matches!(kind, "mail-wait:changed" | "local-wait:changed") {
            return self.note_changed(now_ms);
        }
        if !kind.starts_with("task:") || kind == "task:usage-live" {
            return;
        }
        let task = &message["task"];
        let id = task["id"].as_str();
        let (Some(id), false) = (id, kind == "task:deleted" || kind == "task:created") else { return self.note_changed(now_ms) };
        let signature = stringify(&Value::Array(CARD_FIELDS.iter().map(|f| task.get(*f).cloned().unwrap_or(Value::Null)).collect()));
        if self.signatures.get(id) == Some(&signature) {
            return;
        }
        if self.signatures.len() >= CARD_SIGNATURES_KEEP {
            self.signatures.clear();
        }
        self.signatures.insert(id.to_string(), signature);
        self.note_changed(now_ms);
    }

    /// Is a reading due? Says yes once per burst.
    pub fn due(&mut self, now_ms: i64) -> bool {
        let due = self.pending.is_some_and(|at| at <= now_ms);
        if due {
            self.pending = None;
        }
        due
    }
}
