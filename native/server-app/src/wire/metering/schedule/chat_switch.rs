//! `server/schedule/chat-job-switch.ts`: the jobs a chat question names, shown
//! and switched on by the person's answer.

use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::Connection;
use topics_server_metering::schedule::store::{job_row, parse_job, Fail};
use topics_server_metering::schedule::cron::first_occurrence;
use topics_server_metering::schedule::time::parse_date;

use super::Schedule;
use crate::App;

/// The most characters of what a job runs.
const MAX_RUNS_CHARS: usize = 200;

/// `{jobId, verdict, ..}` for one job; `asked_at` is when the question was put.
fn look(schedule: &Schedule, db: &Connection, id: &str, asked_at: Option<i64>) -> Result<Value, Fail> {
    let Some(row) = job_row(db, id)?.filter(|r| r.deleted_at.as_deref().is_none_or(str::is_empty)) else {
        return Ok(json!({ "jobId": id, "verdict": "not_found" }));
    };
    let view = schedule.jobs.get(db, id).map_err(|e| e.message)?;
    let job = parse_job(&row)?;
    let updated = view["updatedAt"].as_str().and_then(|t| parse_date(t, "UTC"));
    let verdict = match asked_at {
        None => "changed",
        Some(asked) if updated.is_some_and(|at| at > asked) => "changed",
        Some(_) if job.enabled => "already_on",
        Some(_) => "switchable",
    };
    let local = || schedule.host.device_zone();
    let next = first_occurrence(&job.schedule, schedule.host.now_ms(), &local).ok().flatten().map(iso_time);
    let argv = job.action["argv"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" "));
    let text = argv.or_else(|| ["prompt", "text", "kind"].iter().find_map(|k| job.action[*k].as_str().map(str::to_string))).unwrap_or_default();
    let runs = match text.char_indices().nth(MAX_RUNS_CHARS) {
        Some((cut, _)) => format!("{}\u{2026}", &text[..cut]),
        None => text,
    };
    Ok(json!({
        "jobId": id, "verdict": verdict, "name": job.name, "schedule": job.schedule_value,
        "next": next, "deliver": view["deliver"], "runs": runs,
    }))
}

pub(in crate::wire) fn look_jobs(app: &Arc<App>, ids: &[String], asked_at: Option<i64>) -> Option<Vec<Value>> {
    let schedule = app.services.find::<Schedule>()?;
    let looked = schedule.db.run(|db| ids.iter().map(|id| look(&schedule, db, id, asked_at)).collect::<Result<Vec<_>, _>>());
    looked.map_err(|why| eprintln!("[chat-job-switch] the jobs cannot be read: {why}")).ok()
}

/// One job: `{jobId, name?, outcome, reason?}`.
fn switch_on(schedule: &Schedule, db: &Connection, id: &str, asked_at: Option<i64>, author: &str) -> Result<Value, Fail> {
    let seen = look(schedule, db, id, asked_at)?;
    let mut outcome = json!({ "jobId": id, "outcome": seen["verdict"] });
    if let Some(name) = seen["name"].as_str() {
        outcome["name"] = name.into();
    }
    if seen["verdict"] != "switchable" {
        return Ok(outcome);
    }
    let input = Map::from_iter([("enabled".to_string(), Value::Bool(true))]);
    match schedule.jobs.update(db, id, &input) {
        Ok(_) => {
            // The person signed this switch-on: nothing of it stays marked.
            db.execute("UPDATE scheduled_jobs SET unsigned_start = NULL, switched_off_by = NULL WHERE id = ?", [id]).map_err(|e| e.to_string())?;
            eprintln!("[chat-job-switch] job {id} switched on from a chat question by {author}");
            outcome["outcome"] = "switched_on".into();
        }
        Err(refused) => {
            outcome["outcome"] = "refused".into();
            outcome["reason"] = refused.message.into();
        }
    }
    Ok(outcome)
}

pub(in crate::wire) fn switch_jobs(app: &Arc<App>, ids: &[String], asked_at: Option<i64>, author: &str) -> Vec<Value> {
    let Some(schedule) = app.services.find::<Schedule>() else { return Vec::new() };
    let done = ids.iter().map(|id| {
        schedule
            .db
            .run(|db| switch_on(&schedule, db, id, asked_at, author))
            .unwrap_or_else(|why| json!({ "jobId": id, "outcome": "refused", "reason": why }))
    });
    done.collect()
}
