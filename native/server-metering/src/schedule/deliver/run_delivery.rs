//! `deliver/run-delivery.ts`: what a finished run sends, and when a job broke.
//! The register keys on the run id, so a restart loses nothing and sends nothing twice.

use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::Value;
use topics_server_core::rusqlite::{params, Connection};

use crate::schedule::agent::Store;
use crate::schedule::deliver::owner_alert::{OwnerAlert, OwnerAlertRequest};
use crate::schedule::deliver::registry;
use crate::schedule::deliver::send::SendRequest;
use crate::schedule::deliver::settings::{DeliverySettings, Destination};
use crate::schedule::store::{all, job_row, one, run_row, Fail, RunRow};
use crate::schedule::time::{iso, js_head, js_trim};

pub const DELIVERED_CHARS: usize = 4000;
pub const FAILURES_BEFORE_ALERT: usize = 3;
const NO_REPLY: &str = "NO_REPLY";
const AUTOMATION_FAILED: &str = "AUTOMATION_FAILED";
const FRESH_MS: i64 = 24 * 3_600_000;
const CARD_FRESH_MS: i64 = 7 * FRESH_MS;
const COUNTED: &str = "'ok','error','timeout','failed_to_start'";

/// The text of a run, or `None` when nothing should be said.
pub fn text_to_send(status: &str, stdout_tail: Option<&str>, exit_code: Option<i64>, job_name: &str, previous_was_ok: bool) -> Option<String> {
    if status != "ok" && status != "error" {
        return None;
    }
    let mut out = js_trim(stdout_tail.unwrap_or("")).to_string();
    // The failure marker on the first line is not for the person.
    if out.starts_with(AUTOMATION_FAILED) {
        out = js_trim(out.split_once('\n').map_or("", |(_, rest)| rest)).to_string();
    }
    if out == NO_REPLY || out.ends_with(&format!("\n{NO_REPLY}")) {
        return None;
    }
    if !out.is_empty() {
        return Some(js_head(&out, DELIVERED_CHARS).to_string());
    }
    if status == "error" && previous_was_ok {
        let code = exit_code.map_or("unknown".into(), |c| c.to_string());
        return Some(format!("{job_name}: the command failed (exit code {code})."));
    }
    None
}

#[derive(Debug, PartialEq)]
pub enum CardOutcome {
    /// Not a recurring agent card: the run keeps its own text.
    NotACard,
    /// The card is still worked.
    Open,
    Text(Option<String>),
}

/// The outcome of a run that made a recurring agent card (SCHED-11).
pub fn card_outcome(db: &Connection, action_json: &str, task_id: &str) -> Result<CardOutcome, Fail> {
    let action: Value = serde_json::from_str(action_json).map_err(|e| format!("JSON Parse error: {e}"))?;
    if action["kind"] != "card" || action["prompt"].as_str().is_none_or(|p| js_trim(p).is_empty()) {
        return Ok(CardOutcome::NotACard);
    }
    let task: Option<(String, Option<String>, i64)> = one(db, "SELECT status, human_ask, archived FROM tasks WHERE id = ?", [task_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    let Some((status, ask, _)) = task.filter(|t| t.2 != 1) else { return Ok(CardOutcome::Text(None)) };
    if status != "done" && status != "review" {
        return Ok(CardOutcome::Open);
    }
    let summary: Option<String> = one(db, "SELECT content FROM task_comments WHERE task_id = ? AND kind = 'delivery' ORDER BY created_at DESC, rowid DESC LIMIT 1", [task_id], |r| r.get(0))?;
    let summary = summary.map(|s| js_trim(&s).to_string()).unwrap_or_default();
    let ask = if status == "review" { ask.map(|a| js_trim(&a).to_string()).unwrap_or_default() } else { String::new() };
    let question = if ask.is_empty() { String::new() } else { format!("Question: {ask}") };
    let text = [summary, question].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n\n");
    Ok(CardOutcome::Text((!text.is_empty()).then(|| js_head(&text, DELIVERED_CHARS).to_string())))
}

/// `{ "to": "owner" }` or `{ channel, chat, thread }`.
fn destination_of(deliver: &Value, settings: &DeliverySettings) -> Option<Destination> {
    if deliver["to"] == "owner" {
        return settings.owner.clone();
    }
    let text = |k: &str| deliver[k].as_str().unwrap_or("").to_string();
    let (channel, chat) = (text("channel"), text("chat"));
    if channel.is_empty() && chat.is_empty() {
        return None;
    }
    Some(Destination { channel, chat, thread: text("thread") })
}

/// How many of the last counted runs of a job failed in a row, up to three.
pub fn failure_streak(db: &Connection, job_id: &str) -> Result<usize, Fail> {
    let sql = format!("SELECT status FROM scheduled_job_runs WHERE job_id = ? AND status IN ({COUNTED}) ORDER BY finished_at DESC, rowid DESC LIMIT ?");
    let last: Vec<String> = all(db, &sql, params![job_id, FAILURES_BEFORE_ALERT as i64], |r| r.get(0))?;
    Ok(last.iter().take_while(|s| *s != "ok").count())
}

fn previous_was_ok(db: &Connection, run: &RunRow) -> Result<bool, Fail> {
    let sql = format!(
        "SELECT status FROM scheduled_job_runs WHERE job_id = ?1 AND status IN ({COUNTED}) AND id != ?2 AND (finished_at < ?3 OR (finished_at = ?3 AND rowid < (SELECT rowid FROM scheduled_job_runs WHERE id = ?2)))
      ORDER BY finished_at DESC, rowid DESC LIMIT 1"
    );
    let before: Option<String> = one(db, &sql, params![run.job_id, run.id, run.finished_at], |r| r.get(0))?;
    Ok(before.as_deref() == Some("ok"))
}

pub struct RunDelivery {
    pub alert: OwnerAlert,
    sweeping: AtomicBool,
}

impl RunDelivery {
    pub fn new(alert: OwnerAlert) -> Self {
        Self { alert, sweeping: AtomicBool::new(false) }
    }

    fn alerts(&self, db: &Connection) -> Result<Vec<SendRequest>, Fail> {
        let since = iso(self.alert.sender.host.now_ms() - FRESH_MS)?;
        let jobs: Vec<(String, String)> = all(
            db,
            // A job that broke has its last counted run in error, so its last one is enough:
            // every run of the day was read here, for every job.
            &format!(
                "SELECT j.id, j.name FROM scheduled_jobs j
      WHERE j.deleted_at IS NULL AND j.enabled = 1
        AND (SELECT CASE WHEN r.status != 'ok' THEN r.finished_at END FROM scheduled_job_runs r WHERE r.job_id = j.id AND r.status IN ({COUNTED}) ORDER BY r.finished_at DESC, r.rowid DESC LIMIT 1) > ?"
            ),
            [since],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let mut outside = Vec::new();
        for (id, name) in jobs {
            if failure_streak(db, &id)? < FAILURES_BEFORE_ALERT {
                continue;
            }
            let (_, send) = self.alert.raise(
                db,
                &OwnerAlertRequest {
                    subject: &self.alert.bell.job_subject(&id),
                    scope: &format!("job:{id}"),
                    title: &format!("{name} has failed {FAILURES_BEFORE_ALERT} times in a row"),
                    body: "The scheduled job keeps ending in error. Open its history to read the last outputs.",
                    job_id: Some(&id),
                },
            )?;
            outside.extend(send);
        }
        Ok(outside)
    }

    /// What has to be sent now; the runs with nothing to say are closed here.
    fn pending(&self, db: &Connection) -> Result<Vec<SendRequest>, Fail> {
        let now = self.alert.sender.host.now_ms();
        // From the jobs that deliver to their runs (CROSS JOIN keeps that order), ids only:
        // from the dates, this read the whole week of every job, 79,947 rows for none (28/12).
        let owed: Vec<String> = all(
            db,
            "SELECT r.id FROM scheduled_jobs j CROSS JOIN scheduled_job_runs r ON r.job_id = j.id
      WHERE j.deliver_json IS NOT NULL AND j.awaiting_owner = 0 AND r.finished_at > ?2 AND (r.finished_at > ?1 OR r.task_id IS NOT NULL)
        AND r.status IN ('ok','error','timeout','cancelled')
        AND (j.deliver_since IS NULL OR r.finished_at > j.deliver_since)
        AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.key = r.id) ORDER BY r.finished_at, r.rowid",
            [iso(now - FRESH_MS)?, iso(now - CARD_FRESH_MS)?],
            |r| r.get(0),
        )?;
        let settings = self.alert.sender.settings();
        let mut out = Vec::new();
        for id in owed {
            let Some(run) = run_row(db, &id)? else { continue };
            let job = job_row(db, &run.job_id)?.ok_or("The job is gone.")?;
            // A recurring agent card speaks when its card is delivered, not when it is born.
            let card = match run.task_id.as_deref().filter(|t| !t.is_empty()) {
                Some(task) => card_outcome(db, &job.action_json, task)?,
                None => CardOutcome::NotACard,
            };
            let text = match card {
                CardOutcome::Open => continue,
                CardOutcome::Text(text) => text,
                CardOutcome::NotACard => text_to_send(&run.status, run.stdout_tail.as_deref(), run.exit_code, &job.name, previous_was_ok(db, &run)?),
            };
            let Some(text) = text else {
                let why = if run.status == "ok" || run.status == "error" { "Nothing to say.".to_string() } else { format!("Run {}: nothing is delivered.", run.status) };
                registry::record(db, &run.id, "run", "empty", &why, now)?;
                continue;
            };
            let deliver: Value = serde_json::from_str(job.deliver_json.as_deref().unwrap_or("null")).map_err(|e| format!("JSON Parse error: {e}"))?;
            let Some(destination) = destination_of(&deliver, &settings) else {
                registry::record(db, &run.id, "run", "not_delivered", "The job names no destination.", now)?;
                continue;
            };
            out.push(SendRequest { key: run.id.clone(), kind: "run".into(), text, destination, title: job.name.clone(), job_id: job.id.clone(), run_id: run.id });
        }
        Ok(out)
    }

    /// Never reentrant: a slow adapter does not pile up sweeps.
    pub fn sweep(&self, store: &dyn Store) -> Result<(), Fail> {
        if self.sweeping.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        let result = self.sweep_once(store);
        self.sweeping.store(false, Ordering::SeqCst);
        result
    }

    fn sweep_once(&self, store: &dyn Store) -> Result<(), Fail> {
        let sender = &self.alert.sender;
        let mut alerts = Vec::new();
        // An alert that fails must not hold back the outcomes.
        if let Err(error) = store.with(&mut |db| {
            alerts = self.alerts(db)?;
            Ok(())
        }) {
            sender.host.warn(&format!("[schedule] failure alerts failed: {error}"));
        }
        for alert in alerts {
            if let Err(error) = sender.send(store, &alert) {
                sender.host.warn(&format!("[schedule] alert delivery failed: {error}"));
            }
        }
        let mut pending = Vec::new();
        store.with(&mut |db| {
            pending = self.pending(db)?;
            Ok(())
        })?;
        for request in pending {
            sender.send(store, &request)?;
        }
        Ok(())
    }
}
