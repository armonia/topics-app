//! What an automation puts on the bell of the person, and what takes it off.

use super::*;
use crate::schedule::attention_sync::{sync_automation_attention, AutomationBell};

#[derive(Default)]
struct Rang(Mutex<Vec<String>>);

impl AutomationBell for Rang {
    fn waits(&self, job_id: &str, wait_id: &str, _words: &str) {
        self.0.lock().unwrap().push(format!("waits {job_id} {wait_id}"));
    }
    fn clear(&self, job_id: &str) {
        self.0.lock().unwrap().push(format!("clear {job_id}"));
    }
    fn recovered(&self, job_id: &str) {
        self.0.lock().unwrap().push(format!("recovered {job_id}"));
    }
    fn failed(&self, job_id: &str, _turn_id: &str, _words: &str) {
        self.0.lock().unwrap().push(format!("failed {job_id}"));
    }
}

fn rung(db: &Connection, clock: &Clock) -> Vec<String> {
    let bell = Rang::default();
    sync_automation_attention(db, &bell, clock.now_ms()).unwrap();
    bell.0.into_inner().unwrap()
}

/// AUTO-05: a one-time job whose date passed cannot be switched on by anybody.
#[test]
fn an_expired_one_time_job_waits_for_nobody() {
    let (_path, db) = database("spent");
    add_job(&db, "j", json!({ "kind": "at", "at": "2026-12-05T09:00:00.000Z" }), "2026-12-05T09:00:00.000Z");
    db.execute("UPDATE scheduled_jobs SET enabled = 0, awaiting_owner = 1, next_run_at = NULL", []).unwrap();
    let clock = Clock::at("2026-12-04T09:00:00.000Z", "UTC");
    let jobs = JobsService { host: clock.clone(), hooks: Arc::new(NoHooks), engine: Arc::new(engine(&clock, &Arc::new(Launches::default()))) as Arc<dyn JobsEngine> };
    assert_eq!(rung(&db, &clock), ["waits j switch-on"]);
    clock.set("2026-12-06T09:00:00.000Z");
    assert_eq!(rung(&db, &clock), ["clear j"]);
    assert_eq!(jobs.get(&db, "j").unwrap()["waitsForSwitchOn"], false);
}

/// AUTO-05: the next good round takes a failure off the bell.
#[test]
fn a_good_round_takes_the_failure_off() {
    let (_path, db) = database("recovered");
    add_job(&db, "j", json!({ "kind": "every", "minutes": 60 }), "2027-01-01T00:00:00.000Z");
    let round = |id: &str, status: &str, at: &str| {
        db.execute("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at) VALUES (?1, 'j', ?1, ?3, ?2, ?3)", [id, status, at]).unwrap();
    };
    let clock = Clock::at("2026-12-04T09:00:00.000Z", "UTC");
    round("a", "error", "2026-12-04T07:00:00.000Z");
    assert_eq!(rung(&db, &clock), ["clear j", "failed j"]);
    round("b", "running", "2026-12-04T08:00:00.000Z");
    assert_eq!(rung(&db, &clock), ["clear j"]);
    db.execute("UPDATE scheduled_job_runs SET status = 'ok' WHERE id = 'b'", []).unwrap();
    assert_eq!(rung(&db, &clock), ["clear j", "recovered j"]);
}

/// AUTO-05: a job switched off after a failure asks nobody; a one-time job is off because it ran, and its failure stays.
#[test]
fn a_job_switched_off_takes_its_failure_off() {
    let (_path, db) = database("put-away");
    add_job(&db, "j", json!({ "kind": "every", "minutes": 60 }), "2027-01-01T00:00:00.000Z");
    db.execute("INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at) VALUES ('a', 'j', 'a', '2026-12-04T07:00:00.000Z', 'error', '2026-12-04T07:00:00.000Z')", []).unwrap();
    let clock = Clock::at("2026-12-04T09:00:00.000Z", "UTC");
    assert_eq!(rung(&db, &clock), ["clear j", "failed j"]);
    db.execute("UPDATE scheduled_jobs SET enabled = 0", []).unwrap();
    assert_eq!(rung(&db, &clock), ["clear j", "recovered j"]);
    db.execute("UPDATE scheduled_jobs SET schedule_json = ?1", [json!({ "kind": "at", "at": "2026-12-04T07:00:00.000Z" }).to_string()]).unwrap();
    assert_eq!(rung(&db, &clock), ["clear j"]);
}

