//! What waits for the person reaches the bell (`server/schedule/attention-sync.ts`).
//! Read off the tables at every tick, so a restart, an approval or a switch-on
//! needs no second bookkeeping.

use std::collections::HashMap;

use topics_server_core::rusqlite::{params, Connection};

use crate::schedule::store::{self, all, one, Fail};
use crate::schedule::time::iso;
use crate::schedule::workflow::{current_step, state_of};

pub trait AutomationBell {
    /// A wait is open (the same id again is the same wait).
    fn waits(&self, job_id: &str, wait_id: &str, words: &str);
    /// Nothing of this job waits any more.
    fn clear(&self, job_id: &str);
    fn failed(&self, job_id: &str, turn_id: &str, words: &str);
}

const BAD: [&str; 4] = ["error", "timeout", "failed_to_start", "interrupted"];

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
    let jobs: Vec<(String, String, i64, i64, Option<String>)> =
        all(db, "SELECT id, name, enabled, awaiting_owner, deleted_at FROM scheduled_jobs", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?;
    for (id, name, enabled, awaiting_owner, deleted_at) in jobs {
        let deleted = deleted_at.is_some_and(|d| !d.is_empty());
        match asking.get(&id).filter(|_| !deleted) {
            Some((wait, title)) => bell.waits(&id, wait, &format!("{name} · {title}")),
            None if !deleted && awaiting_owner == 1 => bell.waits(&id, "switch-on", &name),
            None => bell.clear(&id),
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
