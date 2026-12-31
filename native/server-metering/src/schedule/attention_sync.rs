//! What waits for the person reaches the bell (`server/schedule/attention-sync.ts`).
//! Read off the tables at every tick, so a restart, an approval or a switch-on
//! needs no second bookkeeping.

use std::collections::HashMap;

use topics_server_core::rusqlite::{params, Connection};

use crate::schedule::api::JobSchedule;
use crate::schedule::store::{self, all, one, Fail};
use crate::schedule::time::iso;
use crate::schedule::workflow::{current_step, state_of};

pub trait AutomationBell {
    /// A wait is open (the same id again is the same wait).
    fn waits(&self, job_id: &str, wait_id: &str, words: &str);
    /// Nothing of this job waits any more.
    fn clear(&self, job_id: &str);
    /// A good round, or the job is gone or switched off: a failure still on the bell is over.
    fn recovered(&self, job_id: &str);
    fn failed(&self, job_id: &str, turn_id: &str, words: &str);
}

/// The wait of a job nobody has switched on yet: nothing of it runs, so it is `parked`, not a turn stopped on a step.
pub const SWITCH_ON: &str = "switch-on";

const BAD: [&str; 4] = ["error", "timeout", "failed_to_start", "interrupted"];

/// How the last round that ended well or badly did; a round at work, missed or cancelled says nothing.
fn last_outcome(db: &Connection, job_id: &str) -> Result<Option<String>, Fail> {
    one(
        db,
        "SELECT status FROM scheduled_job_runs WHERE job_id = ? AND status IN ('ok', 'error', 'timeout', 'failed_to_start', 'interrupted') ORDER BY created_at DESC, rowid DESC LIMIT 1",
        [job_id],
        |r| r.get(0),
    )
}

pub fn sync_automation_attention(db: &Connection, bell: &dyn AutomationBell, now: i64) -> Result<(), Fail> {
    let open: Vec<(String, String, String)> = all(
        db,
        "SELECT id, job_id, workflow_json FROM scheduled_job_runs WHERE status = 'running' AND status IN ('pending', 'starting', 'running') AND workflow_json IS NOT NULL",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let mut asking: HashMap<String, (String, String)> = HashMap::new();
    for (run_id, job_id, text) in open {
        let Some(state) = state_of(Some(&text)) else { continue };
        if let Some(step) = current_step(&state).filter(|s| s["state"] == "asking") {
            let wait = format!("{run_id}:{}", state["at"]);
            asking.insert(job_id, (wait, step["title"].as_str().unwrap_or("").to_string()));
        }
    }
    type Row = (String, String, i64, i64, Option<String>, String);
    let jobs: Vec<Row> = all(db, "SELECT id, name, enabled, awaiting_owner, deleted_at, schedule_json FROM scheduled_jobs", [], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
    })?;
    for (id, name, enabled, awaiting_owner, deleted_at, schedule) in jobs {
        // A one-time job past its date: nobody can switch it on. An unreadable schedule is not called spent.
        let schedule = serde_json::from_str::<JobSchedule>(&schedule).ok();
        let spent = schedule.as_ref().is_some_and(|s| s.is_spent_one_time(now));
        let deleted = deleted_at.is_some_and(|d| !d.is_empty());
        match asking.get(&id).filter(|_| !deleted) {
            Some((wait, title)) => bell.waits(&id, wait, &format!("{name} · {title}")),
            None if !deleted && awaiting_owner == 1 && !spent => bell.waits(&id, SWITCH_ON, &name),
            None => bell.clear(&id),
        }
        // A one-time job is off as soon as it has run: its failure is still news. Any other job that is off was put away.
        let put_away = enabled != 1 && !matches!(schedule, Some(JobSchedule::At { .. }));
        if deleted || put_away || last_outcome(db, &id)?.as_deref() == Some("ok") {
            bell.recovered(&id);
        }
        if deleted || enabled != 1 {
            continue;
        }
        let last: Option<(String, String, Option<String>)> = one(
            db,
            "SELECT id, status, bell_at FROM scheduled_job_runs WHERE job_id = ? AND status != 'missed' ORDER BY created_at DESC, rowid DESC LIMIT 1",
            [&id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let Some((run_id, status, rung)) = last else { continue };
        if rung.is_some_and(|r| !r.is_empty()) || !BAD.contains(&status.as_str()) {
            continue;
        }
        store::run(db, "UPDATE scheduled_job_runs SET bell_at = ? WHERE id = ?", params![iso(now)?, run_id])?;
        bell.failed(&id, &format!("job-run:{run_id}"), &name);
    }
    Ok(())
}
