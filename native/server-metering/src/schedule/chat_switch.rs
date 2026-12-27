//! `chat-job-switch.ts`: the jobs a chat answer may switch on, read and written
//! through the jobs service (SCHED-16).

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::Connection;

use crate::schedule::cron::first_occurrence;
use crate::schedule::jobs::{JobsError, JobsService};
use crate::schedule::store::{job_row, parse_job};
use crate::schedule::time::{iso, js_head, js_len, parse_date};

/// What the panel shows of a command or a prompt. A cut one says so, or the
/// person agrees to less than it runs.
const MAX_RUNS_SHOWN: usize = 200;

fn runs_of(action: &Value) -> String {
    let text = |key: &str| action[key].as_str().map(str::to_string);
    let argv = action["argv"].as_array().map(|words| words.iter().map(|w| w.as_str().unwrap_or_default()).collect::<Vec<_>>().join(" "));
    let runs = argv.or_else(|| text("prompt")).or_else(|| text("text")).or_else(|| text("kind")).unwrap_or_default();
    if js_len(&runs) > MAX_RUNS_SHOWN {
        format!("{}…", js_head(&runs, MAX_RUNS_SHOWN))
    } else {
        runs
    }
}

/// `asked_at`: when the question was asked, in ms, read from its stored call.
fn look_one(jobs: &JobsService, db: &Connection, id: &str, asked_at: Option<f64>) -> Result<Value, JobsError> {
    let job = match jobs.get(db, id) {
        Ok(job) => job,
        Err(error) if error.status == 404 => return Ok(json!({ "jobId": id, "verdict": "not_found" })),
        Err(error) => return Err(error),
    };
    // Every write of a job stamps `updatedAt`. With no time for the question, or
    // none on the job, there is nothing to compare: closed.
    let updated = job["updatedAt"].as_str().and_then(|at| parse_date(at, "UTC"));
    let unchanged = matches!((asked_at, updated), (Some(asked), Some(updated)) if updated as f64 <= asked);
    let verdict = match (unchanged, &job["enabled"]) {
        (false, _) => "changed",
        (true, Value::Bool(true)) => "already_on",
        _ => "switchable",
    };
    let schedule = job_row(db, id)?.map(|row| parse_job(&row)).transpose()?.map(|j| j.schedule);
    let local = || jobs.host.device_zone();
    // A schedule with no instant left has no next one.
    let next = schedule.and_then(|s| first_occurrence(&s, jobs.host.now_ms(), &local).ok().flatten()).and_then(|at| iso(at).ok());
    Ok(json!({
        "jobId": id, "verdict": verdict, "name": job["name"], "schedule": job["schedule"], "next": next,
        "deliver": job["deliver"], "runs": runs_of(&job["action"]),
    }))
}

/// What each id is now, for the panel.
pub fn look(jobs: &JobsService, db: &Connection, ids: &[String], asked_at: Option<f64>) -> Result<Vec<Value>, JobsError> {
    ids.iter().map(|id| look_one(jobs, db, id, asked_at)).collect()
}

/// Switches on, in the person's name, the jobs that pass the check `look` runs.
pub fn switch_on(jobs: &JobsService, db: &Connection, ids: &[String], asked_at: Option<f64>, author: &str) -> Result<Vec<Value>, JobsError> {
    let mut outcomes = Vec::new();
    for id in ids {
        let seen = look_one(jobs, db, id, asked_at)?;
        let mut outcome = json!({ "jobId": id });
        if let Some(name) = seen.get("name") {
            outcome["name"] = name.clone();
        }
        outcome["outcome"] = seen["verdict"].clone();
        if seen["verdict"] == "switchable" {
            let input = Map::from_iter([("enabled".to_string(), Value::Bool(true))]);
            let before = job_row(db, id)?.map(|row| parse_job(&row)).transpose()?;
            match jobs.update(db, id, &input).and_then(|_| jobs.record_provenance(db, id, before.as_ref(), &input, true, author)) {
                Ok(()) => outcome["outcome"] = "switched_on".into(),
                Err(error) if error.status == 500 => return Err(error),
                Err(error) => {
                    outcome["outcome"] = "refused".into();
                    outcome["reason"] = error.message.into();
                }
            }
        }
        outcomes.push(outcome);
    }
    Ok(outcomes)
}
