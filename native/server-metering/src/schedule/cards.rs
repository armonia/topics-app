//! The board's scheduled-cards door (`cards-service.ts`, the shape of
//! `shared/scheduled-cards.ts`): a recurrence is a job with a `card` action.

use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_core::js::stringify;
use topics_server_core::rusqlite::{params, Connection};

use crate::schedule::api::JobSchedule;
use crate::schedule::card_action::normalize_labels;
use crate::schedule::cron::{next_cron_occurrence, validate_schedule, zone_used_by, ValidateOptions};
use crate::schedule::jobs::JobsError;
use crate::schedule::ports::ScheduleHost;
use crate::schedule::store::{self, all, one, JobRow, RunRow};
use crate::schedule::time::{iso, js_head, js_trim};

const CARD_JOBS: &str = "json_extract(action_json, '$.kind') = 'card'";

pub struct CardsService {
    pub host: Arc<dyn ScheduleHost>,
}

struct Valid {
    text: String,
    schedule_json: String,
    action_json: String,
    next: i64,
    next_zone: Option<String>,
}

type Outcome<T> = Result<T, JobsError>;

fn refused(message: &str) -> JobsError {
    JobsError::new(message, 400)
}

fn gone() -> JobsError {
    JobsError::new("Ricorrenza non trovata.", 404)
}

fn last_run(db: &Connection, id: &str) -> Outcome<Option<RunRow>> {
    Ok(one(db, "SELECT * FROM scheduled_job_runs WHERE job_id = ? AND status NOT IN ('missed') ORDER BY created_at DESC, rowid DESC LIMIT 1", [id], RunRow::read)?)
}

fn map_row(row: &JobRow, last: Option<RunRow>) -> Outcome<Value> {
    let parse = |t: &str| serde_json::from_str::<Value>(t).map_err(|e| JobsError::new(format!("JSON Parse error: {e}"), 500));
    let (schedule, action) = (parse(&row.schedule_json)?, parse(&row.action_json)?);
    let task = last.as_ref().and_then(|l| l.task_id.as_deref()).is_some_and(|t| !t.is_empty());
    let mut card = Map::new();
    let mut put = |key: &str, value: Option<Value>| {
        if let Some(value) = value {
            card.insert(key.into(), value);
        }
    };
    put("id", Some(json!(row.id)));
    put("projectId", Some(json!(row.project_id.clone().unwrap_or_default())));
    put("text", action.get("text").cloned());
    put("status", action.get("status").cloned());
    put("labels", action.get("labels").cloned());
    put("cron", schedule.get("expr").cloned());
    put("timeZone", schedule.get("tz").cloned());
    put("enabled", Some(json!(row.enabled == 1)));
    put("awaitingOwner", Some(json!(row.awaiting_owner == 1)));
    put("nextRunAt", Some(json!(row.next_run_at.clone().unwrap_or_default())));
    put("lastRunAt", Some(json!(last.as_ref().map(|l| l.created_at.clone()))));
    put("lastResult", Some(json!(last.as_ref().map(|_| if task { "created" } else { "skipped" }))));
    put("lastReason", Some(json!(last.as_ref().filter(|_| !task).and_then(|l| l.reason.clone()))));
    Ok(Value::Object(card))
}

impl CardsService {
    fn read(&self, db: &Connection, id: &str) -> Outcome<Option<JobRow>> {
        Ok(one(db, &format!("SELECT * FROM scheduled_jobs WHERE id = ? AND {CARD_JOBS}"), [id], JobRow::read)?)
    }

    fn view(&self, db: &Connection, id: &str) -> Outcome<Value> {
        let row = self.read(db, id)?.ok_or_else(gone)?;
        map_row(&row, last_run(db, id)?)
    }

    fn live(&self, db: &Connection, id: &str, project_id: &str) -> Outcome<JobRow> {
        self.read(db, id)?.filter(|r| r.project_id.as_deref() == Some(project_id) && r.deleted_at.as_deref().is_none_or(str::is_empty)).ok_or_else(gone)
    }

    fn validate(&self, project_id: &str, input: &Value) -> Outcome<Valid> {
        let (Some(text), Some(cron)) = (input["text"].as_str(), input["cron"].as_str()) else { return Err(refused("Testo e regola cron sono obbligatori.")) };
        let zone = match input.get("timeZone") {
            None => None,
            Some(Value::String(z)) => Some(js_trim(z)),
            Some(_) => return Err(refused("Fuso orario non valido.")),
        };
        let text = js_trim(text).to_string();
        if project_id.is_empty() || text.is_empty() {
            return Err(refused("Board e testo sono obbligatori."));
        }
        let status = input["status"].as_str().filter(|s| ["backlog", "todo", "in_progress", "review"].contains(s)).ok_or_else(|| refused("Colonna non valida."))?;
        let labels = normalize_labels(&input["labels"]);
        let mut asked = json!({ "kind": "cron", "expr": cron });
        if let Some(zone) = zone.filter(|z| !z.is_empty()) {
            asked["tz"] = json!(zone);
        }
        let local = || self.host.device_zone();
        let now = self.host.now_ms();
        let schedule = validate_schedule(&asked, &ValidateOptions { now, reject_past: false, require_zone: false, local: &local })?;
        let JobSchedule::Cron { expr, tz } = &schedule else { return Err(refused("La regola deve essere un cron.")) };
        Ok(Valid {
            next: next_cron_occurrence(expr, tz, now, &local)?,
            next_zone: zone_used_by(&schedule, &local),
            schedule_json: stringify(&json!({ "kind": "cron", "expr": expr, "tz": tz })),
            action_json: stringify(&json!({ "kind": "card", "text": text, "status": status, "labels": labels })),
            text,
        })
    }

    pub fn create(&self, db: &Connection, input: &Value) -> Outcome<Value> {
        let project = input["projectId"].as_str().unwrap_or("");
        let value = self.validate(project, input)?;
        let id = self.host.new_id();
        let stamp = iso(self.host.now_ms())?;
        // Born off means born waiting for the person.
        let off = input["enabled"] == json!(false);
        store::run(
            db,
            "INSERT INTO scheduled_jobs (id, name, project_id, schedule_json, action_json, enabled, awaiting_owner, next_run_at, next_run_zone, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'user', ?, ?)",
            params![id, js_head(&value.text, 120), project, value.schedule_json, value.action_json, i64::from(!off), i64::from(off), iso(value.next)?, value.next_zone, stamp, stamp],
        )?;
        self.view(db, &id)
    }

    /// `input.unsigned` is there when the person did not sign: `interface`, the app
    /// before it asks them, or `agent`. What an approved card creates, and when, is
    /// theirs as for any job (PERSON-SIG-16): the app is refused so that it signs, an
    /// agent's change takes the approval away.
    pub fn update(&self, db: &Connection, id: &str, project_id: &str, input: &Value) -> Outcome<Value> {
        let current = self.live(db, id, project_id)?;
        let value = self.validate(project_id, input)?;
        let same = |stored: &str, asked: &str| serde_json::from_str::<Value>(stored).ok() == serde_json::from_str::<Value>(asked).ok();
        let changed = !same(&current.schedule_json, &value.schedule_json) || !same(&current.action_json, &value.action_json);
        let unsigned = input["unsigned"].as_str().filter(|_| changed && current.awaiting_owner == 0);
        if unsigned == Some("interface") {
            return Err(JobsError::new("Only the person can change a scheduled card they approved.", 403));
        }
        let revoke = unsigned.is_some();
        let stamp = iso(self.host.now_ms())?;
        let on = !revoke && input["enabled"] == json!(true);
        // An edit that says nothing about `enabled` never switches the recurrence on.
        let enabled = match input.get("enabled") {
            None if !revoke => current.enabled,
            _ => i64::from(on),
        };
        let awaiting_owner = if revoke { 1 } else if on { 0 } else { current.awaiting_owner };
        store::run(
            db,
            "UPDATE scheduled_jobs SET name=?, schedule_json=?, action_json=?, enabled=?, awaiting_owner=?, next_run_at=?, next_run_zone=?, updated_at=? WHERE id=? AND project_id=?",
            params![js_head(&value.text, 120), value.schedule_json, value.action_json, enabled, awaiting_owner, iso(value.next)?, value.next_zone, stamp, id, project_id],
        )?;
        self.view(db, id)
    }

    pub fn set_enabled(&self, db: &Connection, id: &str, project_id: &str, enabled: bool) -> Outcome<Value> {
        let current = self.live(db, id, project_id)?;
        let schedule: JobSchedule = serde_json::from_str(&current.schedule_json).map_err(|e| JobsError::new(e.to_string(), 500))?;
        let (mut next, mut zone) = (current.next_run_at.clone(), current.next_run_zone.clone());
        let now = self.host.now_ms();
        if enabled {
            let local = || self.host.device_zone();
            let JobSchedule::Cron { expr, tz } = &schedule else { return Err(refused("Invalid time zone or cron rule.")) };
            next = Some(iso(next_cron_occurrence(expr, tz, now, &local)?)?);
            zone = zone_used_by(&schedule, &local);
        }
        store::run(
            db,
            "UPDATE scheduled_jobs SET enabled=?, awaiting_owner=?, next_run_at=?, next_run_zone=?, updated_at=? WHERE id=? AND project_id=?",
            params![i64::from(enabled), if enabled { 0 } else { current.awaiting_owner }, next, zone, iso(now)?, id, project_id],
        )?;
        self.view(db, id)
    }

    pub fn remove(&self, db: &Connection, id: &str, project_id: &str) -> Outcome<()> {
        let at = iso(self.host.now_ms())?;
        let sql = format!("UPDATE scheduled_jobs SET enabled=0, deleted_at=?, updated_at=? WHERE id=? AND project_id=? AND deleted_at IS NULL AND {CARD_JOBS}");
        store::run(db, &sql, params![at, at, id, project_id])?;
        Ok(())
    }

    pub fn list(&self, db: &Connection, project_id: &str) -> Outcome<Value> {
        let sql = format!("SELECT * FROM scheduled_jobs WHERE project_id = ? AND deleted_at IS NULL AND {CARD_JOBS} ORDER BY created_at, id");
        let rows = all(db, &sql, [project_id], JobRow::read)?;
        rows.iter().map(|row| map_row(row, last_run(db, &row.id)?)).collect::<Outcome<Vec<_>>>().map(Value::Array)
    }
}
