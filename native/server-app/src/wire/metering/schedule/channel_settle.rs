//! The jobs of the channels whose definition is not the one that was judged
//! (PERMPOL-13): changed in the service after they were made, or held since
//! before their launcher carried a definition. Each text is judged once.

use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_metering::schedule::channel_job::{same_work, FIRE};
use topics_server_metering::schedule::store::{all, exists, parse_job, Fail, JobRow};

use super::channel_jobs::Channels;
use super::ports::registry_home;
use super::{routes, unsigned, Schedule};

/// The reviewer was silent: how long before it is asked again.
const SILENT: Duration = Duration::from_secs(5 * 60);
/// A rewrite closes the round that is open: one at work is let finish first.
const BUSY: Duration = Duration::from_secs(30);

#[derive(Default)]
pub struct Settled {
    /// The jobs file when every job in it had been dealt with.
    file: Option<(SystemTime, u64)>,
    wait: Option<Instant>,
}

/// A rewrite of one job, as an agent would ask for it.
pub struct Change {
    pub job_id: String,
    /// The job as it was read: one that moved meanwhile is left to the next round.
    pub updated_at: String,
    pub body: Value,
}

pub async fn settle(schedule: Arc<Schedule>) {
    // One at a time: a round lasts as long as its questions to the reviewer.
    let Ok(mut settled) = schedule.channel_jobs.try_lock() else { return };
    if settled.wait.is_some_and(|until| Instant::now() < until) {
        return;
    }
    let (me, known) = (schedule.clone(), settled.file);
    let found = tokio::task::spawn_blocking(move || {
        let app = me.app.upgrade()?;
        let file = std::fs::metadata(registry_home(&app.ctx.home).join("jobs.json")).ok()?;
        let file = (file.modified().ok()?, file.len());
        if known == Some(file) {
            return None;
        }
        let channels = Channels::of(&app);
        let starts = me.jobs.hooks.agent_job_mode() == "auto";
        let changes = me.db.run(|db| changes(db, &channels, starts, me.host.now_ms()));
        Some((file, changes.unwrap_or_else(|error| {
            eprintln!("[schedule] the jobs of the channels could not be read: {error}");
            (Vec::new(), true)
        })))
    });
    let Ok(Some((file, (changes, busy)))) = found.await else { return };
    if !changes.is_empty() {
        println!("[schedule] {} jobs of the channels to judge again", changes.len());
    }
    let mut wait = busy.then_some(BUSY);
    for change in changes {
        if !routes::change_unsigned(&schedule, &change).await {
            wait = Some(SILENT);
        }
    }
    settled.file = wait.is_none().then_some(file);
    settled.wait = wait.map(|wait| Instant::now() + wait);
}

/// What to rewrite now, and whether a job is left for later because it is at work.
/// `starts`: a held job may be switched on by this. Where only the person does it, the
/// text alone follows, so that what they switch on is what runs.
fn changes(db: &Connection, channels: &Channels, starts: bool, now: i64) -> Result<(Vec<Change>, bool), Fail> {
    let definitions = channels.definitions();
    let sql = "SELECT * FROM scheduled_jobs WHERE deleted_at IS NULL AND shadow = 0 AND (enabled = 1 OR (awaiting_owner = 1 AND COALESCE(switched_off_by, '') != 'user'))";
    let at_work = "SELECT 1 FROM scheduled_job_runs WHERE job_id = ? AND status IN ('pending', 'starting', 'running')";
    let (mut out, mut busy) = (Vec::new(), false);
    for row in all(db, sql, [], JobRow::read)? {
        let Ok(job) = parse_job(&row) else { continue };
        let Some((definition, verb)) = definitions.get(&job.id).zip(channels.verb(&job.action)) else { continue };
        let carried: Value = serde_json::from_str(job.action["stdin"].as_str().unwrap_or_default()).unwrap_or_default();
        let same = verb == FIRE && same_work(&carried, definition);
        // The person let this one run whatever its definition says, before launchers carried any.
        let signed = verb != FIRE && unsigned::record_of(db, &job.id).is_none();
        // Not paused in the service, it runs from there: on here too, it would start twice.
        let runs_there = definition["paused"] != json!(true);
        if same || signed || (!job.enabled && (runs_there || job.schedule.is_spent_one_time(now))) {
            continue;
        }
        if exists(db, at_work, [&job.id])? {
            busy = true;
            continue;
        }
        let Some(action) = channels.carrying(&job.action, definition) else { continue };
        let mut body = json!({ "action": action });
        if !job.enabled && starts {
            body["enabled"] = json!(true);
        }
        out.push(Change { job_id: job.id, updated_at: row.updated_at, body });
    }
    Ok((out, busy))
}
