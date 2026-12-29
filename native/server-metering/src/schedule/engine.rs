//! The scheduled-jobs engine (`server/schedule/engine.ts`, `shadow.ts`).
//!
//! One occurrence is one row of `scheduled_job_runs`: the key is the UTC
//! instant, the insert is `ON CONFLICT DO NOTHING`, `next_run_at` always moves
//! forward and `pending` to `starting` is a conditional UPDATE. So a restart, a
//! second tick or a second server on the same file never start it twice.

use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;

use serde_json::Value;
use topics_server_core::holding_the_writer;
use topics_server_core::rusqlite::{params, Connection};

use crate::schedule::api::JobSchedule;
use crate::schedule::cron::{is_repeated_wall_time, next_occurrence, zone_used_by};
use crate::schedule::ports::ScheduleHost;
use crate::schedule::store::{self, all, exists, one, run_row, said, Fail, Job, RunRow};
use crate::schedule::time::{iso, parse_date, Zone};
use crate::schedule::workflow::{advance_workflow, has_open_workflow_round};

pub const TICK_INTERVAL_MS: i64 = 15_000;
/// A job whose action reported no process or turn this long after `starting` did not start.
pub const STARTING_GRACE_MS: i64 = 60_000;
const COMMAND_WINDOW_MS: f64 = 6.0 * 3_600_000.0;
const AT_WINDOW_MS: f64 = 24.0 * 3_600_000.0;
const AT_AGENT_BRAKE_WAIT_MS: i64 = 12 * 3_600_000;
pub const DEFAULT_MAX_CONCURRENT: i64 = 32;
const MAX_COUNTED_OCCURRENCES: usize = 1_000;
pub const HISTORY_DAYS: i64 = 30;
const PRUNE_EVERY_MS: i64 = 3_600_000;

#[derive(Debug, Clone, Default)]
pub struct StartResult {
    /// The action is already over; otherwise the engine waits for the run to be closed.
    pub ok: bool,
    pub task_id: Option<String>,
    pub process_ref: Option<String>,
}

pub trait Executor: Send + Sync {
    /// The person's answer to a step the run is stopped on (workflows only).
    fn answer(&self, _db: &Connection, _job_id: &str, _run_id: &str, _approve: bool, _step: usize, _now: i64) -> Result<bool, Fail> {
        Ok(false)
    }
    /// The action must happen inside the same transaction as the run (cards).
    fn atomic(&self) -> bool {
        false
    }
    /// A previous run of the job is still open, judged from the real thing (R6).
    fn is_busy(&self, _db: &Connection, _job: &Job) -> Result<bool, Fail> {
        Ok(false)
    }
    fn start(&self, db: &Connection, job: &Job, run: &RunRow, now: i64) -> Result<StartResult, Fail>;
    /// Stops what the run started; its final state is already written.
    fn stop(&self, _db: &Connection, _job: &Job, _run: &RunRow) -> Result<(), Fail> {
        Ok(())
    }
    /// A brake is in force for this job right now (R8, R27): why.
    fn held(&self, _job: &Job, _now: i64) -> Option<String> {
        None
    }
    /// Called at every tick: reconciles open runs with the real thing.
    fn sweep(&self, _db: &Connection, _now: i64) -> Result<(), Fail> {
        Ok(())
    }
}

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct TickResult {
    pub created: Vec<String>,
    pub skipped: Vec<String>,
    pub started: Vec<String>,
}

type Hook = Box<dyn Fn(&Connection, i64) -> Result<(), Fail> + Send + Sync>;

pub struct Engine {
    host: Arc<dyn ScheduleHost>,
    /// In the order they were given: the sweeps run in it.
    executors: Vec<(&'static str, Arc<dyn Executor>)>,
    max_concurrent: Box<dyn Fn() -> i64 + Send + Sync>,
    on_tick: Option<Hook>,
    /// Only the primary server decides.
    active: Box<dyn Fn() -> bool + Send + Sync>,
    starts_paused: AtomicBool,
    last_prune_at: AtomicI64,
}

/// What a closing writes besides the status and the reason.
#[derive(Debug, Default)]
pub struct Closing<'a> {
    pub exit_code: Option<i64>,
    pub stdout_tail: Option<&'a str>,
    pub stderr_tail: Option<&'a str>,
}

/// A run still open, closed as `status` only if nobody closed it first.
pub fn close_if_open(db: &Connection, run_id: &str, status: &str, reason: Option<&str>, extra: Closing, at: i64) -> Result<bool, Fail> {
    // A workflow step that ended well hands over to the next: the run stays open.
    if advance_workflow(db, run_id, status, extra.stdout_tail.as_deref())? {
        return Ok(true);
    }
    let changed = store::run(
        db,
        "UPDATE scheduled_job_runs SET status = ?, finished_at = ?, reason = COALESCE(?, reason),
      exit_code = COALESCE(?, exit_code), stdout_tail = COALESCE(?, stdout_tail), stderr_tail = COALESCE(?, stderr_tail)
      WHERE id = ? AND status IN ('pending','starting','running')",
        params![status, iso(at)?, reason, extra.exit_code, extra.stdout_tail, extra.stderr_tail, run_id],
    )?;
    Ok(changed == 1)
}

fn finish(db: &Connection, run_id: &str, status: &str, at: i64, reason: Option<&str>) -> Result<(), Fail> {
    store::run(db, "UPDATE scheduled_job_runs SET status = ?, finished_at = ?, reason = COALESCE(?, reason) WHERE id = ?", params![status, iso(at)?, reason, run_id])?;
    Ok(())
}

fn awaiting_owner(db: &Connection, job_id: &str) -> Result<bool, Fail> {
    exists(db, "SELECT 1 FROM scheduled_jobs WHERE id = ? AND awaiting_owner = 1", [job_id])
}

/// A workflow with no step in flight holds no slot: it waits for the person, maybe for days.
const HOLDS_A_SLOT: &str = "(workflow_json IS NULL OR json_extract(action_json, '$.kind') != 'workflow')";

/// Runs that hold a slot: `(run id, job id)`.
pub fn in_flight_runs(db: &Connection) -> Result<Vec<(String, String)>, Fail> {
    let sql = format!("SELECT id, job_id FROM scheduled_job_runs WHERE status IN ('starting','running') AND {HOLDS_A_SLOT} ORDER BY id");
    all(db, &sql, [], |r| Ok((r.get(0)?, r.get(1)?)))
}

pub fn in_flight(db: &Connection) -> Result<i64, Fail> {
    let sql = format!("SELECT COUNT(*) FROM scheduled_job_runs WHERE status IN ('starting','running') AND status IN ('pending', 'starting', 'running') AND {HOLDS_A_SLOT}");
    Ok(one(db, &sql, [], |r| r.get(0))?.unwrap_or(0))
}

/// One `would_run` row per occurrence; one already written is left alone (R32).
pub fn record_would_run(db: &Connection, id: &str, job_id: &str, occurrence: i64, at: i64) -> Result<usize, Fail> {
    let key = iso(occurrence)?;
    store::run(
        db,
        "INSERT INTO scheduled_shadow_runs (id, job_id, occurrence_key, scheduled_for, created_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(job_id, occurrence_key) DO NOTHING",
        params![id, job_id, key, key, iso(at)?],
    )
}

/// What a shadow job would have run, newest first, in the shape of a run.
pub fn list_would_run(db: &Connection, job_id: &str, limit: i64) -> Result<Vec<Value>, Fail> {
    all(db, "SELECT id, job_id, occurrence_key, scheduled_for, status FROM scheduled_shadow_runs WHERE job_id = ? ORDER BY scheduled_for DESC LIMIT ?", params![job_id, limit], |r| {
        Ok(serde_json::json!({
            "id": r.get::<_, String>(0)?, "jobId": r.get::<_, String>(1)?, "occurrenceKey": r.get::<_, String>(2)?, "scheduledFor": r.get::<_, String>(3)?,
            "status": r.get::<_, String>(4)?, "cause": null, "reason": null, "missedCount": 0, "processRef": null, "startedAt": null,
            "finishedAt": null, "exitCode": null, "stdout": null, "stderr": null, "delivery": null,
        }))
    })
}

struct NewRun<'a> {
    key: &'a str,
    scheduled_for: i64,
    status: &'a str,
    cause: Option<&'a str>,
    reason: Option<&'a str>,
    missed: i64,
}

impl Engine {
    pub fn new(host: Arc<dyn ScheduleHost>, executors: Vec<(&'static str, Arc<dyn Executor>)>) -> Self {
        Self {
            host,
            executors,
            max_concurrent: Box::new(|| DEFAULT_MAX_CONCURRENT),
            on_tick: None,
            active: Box::new(|| true),
            starts_paused: AtomicBool::new(false),
            last_prune_at: AtomicI64::new(0),
        }
    }

    pub fn with_max_concurrent(mut self, cap: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        self.max_concurrent = Box::new(cap);
        self
    }

    pub fn with_on_tick(mut self, hook: impl Fn(&Connection, i64) -> Result<(), Fail> + Send + Sync + 'static) -> Self {
        self.on_tick = Some(Box::new(hook));
        self
    }

    pub fn with_active(mut self, active: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        self.active = Box::new(active);
        self
    }

    /// R28: no occurrence starts while paused.
    pub fn pause_starts(&self) {
        self.starts_paused.store(true, Ordering::SeqCst);
    }

    pub fn resume_starts(&self) {
        self.starts_paused.store(false, Ordering::SeqCst);
    }

    pub fn is_paused(&self) -> bool {
        self.starts_paused.load(Ordering::SeqCst)
    }

    fn executor(&self, kind: &str) -> Option<&Arc<dyn Executor>> {
        self.executors.iter().find(|(k, _)| *k == kind).map(|(_, e)| e)
    }

    fn zone(&self) -> impl Fn() -> String + '_ {
        || self.host.device_zone()
    }

    fn last_tick_at(&self, db: &Connection) -> Result<Option<i64>, Fail> {
        let text: Option<Option<String>> = one(db, "SELECT last_tick_at FROM scheduled_engine_state WHERE id = 1", [], |r| r.get(0))?;
        Ok(text.flatten().and_then(|t| parse_date(&t, "UTC")))
    }

    fn insert_run(&self, db: &Connection, job: &Job, new: NewRun, at: i64) -> Result<Option<RunRow>, Fail> {
        let id = self.host.new_id();
        let finished = (new.status != "pending").then(|| iso(at)).transpose()?;
        let changed = store::run(
            db,
            "INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, cause, reason, missed_count, created_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(job_id, occurrence_key) DO NOTHING",
            params![id, job.id, new.key, iso(new.scheduled_for)?, new.status, new.cause, new.reason, new.missed, iso(at)?, finished],
        )?;
        if changed != 1 {
            return Ok(None);
        }
        run_row(db, &id)
    }

    fn has_open_run(db: &Connection, job_id: &str) -> Result<bool, Fail> {
        // `INDEXED BY`: by `job_id` alone a job with no open run reads its whole history.
        exists(db, "SELECT 1 FROM scheduled_job_runs INDEXED BY scheduled_job_runs_open WHERE job_id = ? AND status IN ('pending','starting','running') LIMIT 1", [job_id])
    }

    /// `pending` to `starting` to the action.
    fn launch(&self, db: &Connection, run: &RunRow, at: i64) -> Result<Option<StartResult>, Fail> {
        // The one place two engines on the same file are told apart.
        let claimed = store::run(db, "UPDATE scheduled_job_runs SET status = 'starting', started_at = ? WHERE id = ? AND status = 'pending'", params![iso(at)?, run.id])?;
        if claimed != 1 {
            return Ok(None);
        }
        let job = store::job(db, &run.job_id)?;
        let executor = job.as_ref().and_then(|j| self.executor(j.kind()));
        if let Some(job) = &job {
            let refusal = if job.deleted || (!job.enabled && !job.is_at()) {
                Some("The job was turned off or deleted before the run started.")
            } else if job.shadow {
                Some("The job is in shadow mode: it only records what it would run.")
            } else if awaiting_owner(db, &job.id)? {
                Some("The job waits for the owner to turn it on.")
            } else {
                None
            };
            if let Some(reason) = refusal {
                finish(db, &run.id, "cancelled", at, Some(reason))?;
                return Ok(None);
            }
        }
        let (Some(job), Some(executor)) = (&job, executor) else {
            let reason = job.as_ref().map_or("The job is gone.".to_string(), |j| format!("No executor for action {}.", j.kind()));
            finish(db, &run.id, "failed_to_start", at, Some(&reason))?;
            return Ok(None);
        };
        // The action is written on the run: a job rewritten later does not change a round already started.
        let action = job.action.to_string();
        store::run(db, "UPDATE scheduled_job_runs SET action_json = ? WHERE id = ?", params![action, run.id])?;
        let starting = RunRow { status: "starting".into(), action_json: Some(action), ..run.clone() };
        let outcome = executor.start(db, job, &starting, at).and_then(|result| {
            if result.ok {
                store::run(db, "UPDATE scheduled_job_runs SET status = 'ok', finished_at = ?, task_id = ?, process_ref = ? WHERE id = ?", params![iso(at)?, result.task_id, result.process_ref, run.id])?;
            } else {
                store::run(db, "UPDATE scheduled_job_runs SET status = 'running', task_id = ?, process_ref = ? WHERE id = ?", params![result.task_id, result.process_ref, run.id])?;
            }
            Ok(result)
        });
        match outcome {
            Ok(result) => Ok(Some(result)),
            Err(error) => {
                finish(db, &run.id, "failed_to_start", at, Some(&error))?;
                Ok(None)
            }
        }
    }

    fn window_ms(job: &Job) -> Option<f64> {
        if let Some(window) = job.policy.get("windowMs") {
            // A stored `null` compares as 0, as in JavaScript.
            return Some(window.as_f64().unwrap_or(0.0));
        }
        if job.kind() == "card" {
            return None;
        }
        Some(if job.is_at() { AT_WINDOW_MS } else { COMMAND_WINDOW_MS })
    }

    /// Every occurrence from `first` up to `instant`, oldest first, without the repeated wall times.
    fn due_occurrences(&self, schedule: &JobSchedule, first: i64, instant: i64) -> Result<(Vec<i64>, bool), Fail> {
        match schedule {
            JobSchedule::At { .. } => Ok((vec![first], false)),
            JobSchedule::Every { minutes } => {
                let step = minutes * 60_000.0;
                let count = ((instant - first) as f64 / step).floor() + 1.0;
                let kept = count.clamp(0.0, MAX_COUNTED_OCCURRENCES as f64) as usize;
                let list = (0..kept).map(|i| first + (i as f64 * step) as i64).collect();
                Ok((list, count > MAX_COUNTED_OCCURRENCES as f64))
            }
            JobSchedule::Cron { tz, .. } => {
                let zone = self.zone();
                let mut list = Vec::new();
                let mut cursor = Some(first);
                while let Some(at) = cursor.filter(|at| *at <= instant && list.len() < MAX_COUNTED_OCCURRENCES) {
                    if !is_repeated_wall_time(tz, at, &zone).map_err(|e| e.0)? {
                        list.push(at);
                    }
                    cursor = next_occurrence(schedule, at, &zone).map_err(|e| e.0)?;
                }
                Ok((list, cursor.is_some_and(|at| at <= instant)))
            }
        }
    }

    /// The slot after `instant`, strictly in the future, never counted from the start of the run.
    fn slot_after(&self, schedule: &JobSchedule, scheduled_for: i64, instant: i64) -> Result<Option<i64>, Fail> {
        if let JobSchedule::Every { minutes } = schedule {
            let step = minutes * 60_000.0;
            let passed = ((instant - scheduled_for) as f64 / step).floor() + 1.0;
            return Ok(Some((scheduled_for as f64 + step * passed) as i64));
        }
        next_occurrence(schedule, instant, &self.zone()).map_err(|e| e.0)
    }

    fn process_due(&self, db: &Connection, job_id: &str, instant: i64, previous_tick: Option<i64>, out: &mut TickResult) -> Result<(), Fail> {
        let Some(job) = store::job(db, job_id)? else { return Ok(()) };
        let Some(first) = job.next_run_at.filter(|at| job.enabled && !job.deleted && *at <= instant) else { return Ok(()) };
        let executor = self.executor(job.kind());
        let (list, truncated) = self.due_occurrences(&job.schedule, first, instant)?;
        let zone = self.zone();
        if job.shadow {
            // Counted and written down, nothing launched, no run row.
            for occurrence in &list {
                record_would_run(db, &self.host.new_id(), &job.id, *occurrence, instant)?;
            }
            let following = if job.is_at() { None } else { self.slot_after(&job.schedule, first, instant)? };
            store::run(
                db,
                "UPDATE scheduled_jobs SET next_run_at = ?, next_run_zone = ?, enabled = ?, updated_at = ? WHERE id = ?",
                params![following.map(iso).transpose()?, zone_used_by(&job.schedule, &zone), i64::from(!job.is_at()), iso(instant)?, job.id],
            )?;
            return Ok(());
        }
        let cause = match previous_tick {
            Some(previous) if instant - previous <= 2 * TICK_INTERVAL_MS => "stall",
            _ => "down",
        };
        let card = job.kind() == "card";
        let is_cron = matches!(job.schedule, JobSchedule::Cron { .. });

        // Which occurrence runs. The others are lost and counted, never replayed.
        let mut chosen = None;
        let mut lost: &[i64] = &list;
        if let Some((&oldest, &newest)) = list.first().zip(list.last()) {
            let limit = Self::window_ms(&job).unwrap_or(f64::INFINITY);
            if is_cron && !card {
                if (instant - newest) as f64 <= limit {
                    chosen = Some(newest);
                    lost = &list[..list.len() - 1];
                }
            } else if job.is_at() && !card {
                let never = !exists(db, "SELECT 1 FROM scheduled_job_runs WHERE job_id = ? AND status NOT IN ('missed','skipped') LIMIT 1", [&job.id])?;
                if never && (instant - oldest) as f64 <= limit {
                    chosen = Some(oldest);
                    lost = &[];
                }
            } else {
                chosen = Some(oldest);
                lost = &list[1..];
            }
        }

        // A command or agent still running makes an `every` job wait.
        let busy = match chosen {
            Some(_) => Self::has_open_run(db, &job.id)? || executor.map_or(Ok(false), |e| e.is_busy(db, &job))?,
            None => false,
        };
        if busy && matches!(job.schedule, JobSchedule::Every { .. }) && !card {
            return Ok(());
        }

        let lost_count = lost.len() + usize::from(truncated);
        if lost_count > 0 {
            let at = lost.first().copied().unwrap_or(first);
            let key = format!("missed:{}", iso(at)?);
            let new = NewRun { key: &key, scheduled_for: at, status: "missed", cause: Some(if busy { "overlap" } else { cause }), reason: None, missed: lost_count as i64 };
            self.insert_run(db, &job, new, instant)?;
        }
        if let Some(chosen) = chosen {
            let key = iso(chosen)?;
            if busy {
                let reason = if card { "La card precedente è ancora aperta." } else { "Il giro precedente è ancora in corso." };
                let new = NewRun { key: &key, scheduled_for: chosen, status: "skipped", cause: Some("overlap"), reason: Some(reason), missed: 0 };
                self.insert_run(db, &job, new, instant)?;
                out.skipped.push(job.id.clone());
            } else {
                let new = NewRun { key: &key, scheduled_for: chosen, status: "pending", cause: None, reason: None, missed: 0 };
                let run = self.insert_run(db, &job, new, instant)?;
                if let Some(run) = run.filter(|_| executor.is_some_and(|e| e.atomic())) {
                    if let Some(task) = self.launch(db, &run, instant)?.and_then(|r| r.task_id) {
                        out.created.push(task);
                    }
                }
            }
        }
        let next = if job.is_at() { None } else { self.slot_after(&job.schedule, first, instant)? };
        store::run(
            db,
            "UPDATE scheduled_jobs SET next_run_at = ?, next_run_zone = ?, enabled = ?, updated_at = ? WHERE id = ?",
            params![next.map(iso).transpose()?, zone_used_by(&job.schedule, &zone), i64::from(!job.is_at() && job.enabled), iso(instant)?, job.id],
        )?;
        Ok(())
    }

    /// The occurrence after the zone changed: a cron that runs at most once a day
    /// keeps one run per calendar day of the new zone.
    fn rebase_local(&self, db: &Connection, job_id: &str, schedule: &JobSchedule, zone_name: &str, instant: i64, stored_next: Option<i64>) -> Result<Option<i64>, Fail> {
        let resolve = self.zone();
        let zone = Zone::parse(zone_name).ok_or("Invalid time zone specified")?;
        let day_in = |at: i64| zone.wall(at).map(|w| w.day_text()).ok_or_else(|| "Invalid time value".to_string());
        let after = |at: i64| next_occurrence(schedule, at, &resolve).map_err(|e| e.0);
        let Some(mut next) = after(instant)? else { return Ok(None) };
        let mut probe = vec![next];
        for _ in 0..2 {
            let Some(more) = after(probe[probe.len() - 1])? else { break };
            probe.push(more);
        }
        for pair in probe.windows(2) {
            if day_in(pair[0])? == day_in(pair[1])? {
                return Ok(Some(next));
            }
        }
        let served: Option<Option<String>> = one(
            db,
            "SELECT MAX(scheduled_for) FROM scheduled_job_runs WHERE job_id = ? AND status != 'missed' AND occurrence_key NOT LIKE 'manual:%'",
            [job_id],
            |r| r.get(0),
        )?;
        let last_served = served.flatten().and_then(|t| parse_date(&t, "UTC")).map(day_in).transpose()?;
        for _ in 0..3 {
            if last_served.as_ref() != Some(&day_in(next)?) {
                break;
            }
            match after(next)? {
                Some(later) => next = later,
                None => return Ok(None),
            }
        }
        // The stored occurrence still falls on a day of the new zone that has not run: keep it.
        let stored = stored_next.ok_or("Invalid time value")?;
        let stored_day = day_in(stored)?;
        if last_served.as_ref() != Some(&stored_day) && day_in(next)? > stored_day {
            return Ok(Some(stored));
        }
        Ok(Some(next))
    }

    /// A `local` cron follows the user: when the zone changed, the next occurrence is calculated again.
    fn recalculate_local_crons(&self, db: &Connection, instant: i64) -> Result<(), Fail> {
        let rows: Vec<(String, String, Option<String>, String)> = all(
            db,
            "SELECT id, schedule_json, next_run_zone, next_run_at FROM scheduled_jobs
      WHERE enabled = 1 AND deleted_at IS NULL AND next_run_at > ? AND json_extract(schedule_json, '$.kind') = 'cron'",
            [iso(instant)?],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        for (id, schedule_json, saved_zone, next_run_at) in rows {
            let recalculated = (|| -> Result<(), Fail> {
                let schedule: JobSchedule = serde_json::from_str(&schedule_json).map_err(|e| e.to_string())?;
                let Some(zone) = zone_used_by(&schedule, &self.zone()) else { return Ok(()) };
                if saved_zone.as_deref() == Some(zone.as_str()) {
                    return Ok(());
                }
                // No saved zone: only the label moves.
                let next = match saved_zone {
                    Some(_) => self.rebase_local(db, &id, &schedule, &zone, instant, parse_date(&next_run_at, "UTC"))?,
                    None => None,
                };
                store::run(
                    db,
                    "UPDATE scheduled_jobs SET next_run_at = COALESCE(?, next_run_at), next_run_zone = ?, updated_at = ? WHERE id = ?",
                    params![next.map(iso).transpose()?, zone, iso(instant)?, id],
                )?;
                Ok(())
            })();
            if let Err(error) = recalculated {
                self.host.warn(&format!("[schedule] could not recalculate a local schedule {id} {error}"));
            }
        }
        Ok(())
    }

    /// Rows `pending` move on at every tick, within the cap.
    fn advance_pending(&self, db: &Connection, instant: i64, out: &mut TickResult) -> Result<(), Fail> {
        let pending = all(db, "SELECT * FROM scheduled_job_runs WHERE status = 'pending' AND status IN ('pending', 'starting', 'running') ORDER BY scheduled_for, id", [], RunRow::read)?;
        let sql = "SELECT COUNT(*) FROM scheduled_job_runs r JOIN scheduled_jobs j ON j.id = r.job_id
      WHERE r.status IN ('starting','running') AND r.status IN ('pending', 'starting', 'running') AND json_extract(j.action_json, '$.kind') = 'command'";
        let mut open: i64 = one(db, sql, [], |r| r.get(0))?.unwrap_or(0);
        let cap = (self.max_concurrent)();
        for row in pending {
            let job = store::job(db, &row.job_id)?;
            if let Some(job) = &job {
                let manual = row.occurrence_key.starts_with("manual:");
                let reason = if manual { None } else { self.executor(job.kind()).and_then(|e| e.held(job, instant)) };
                if let Some(reason) = reason.filter(|r| !r.is_empty()) {
                    // R8: a recurring occurrence is not replayed later; an `at` waits for the brake.
                    let waited = parse_date(&row.scheduled_for, "UTC").map(|at| instant - at);
                    if job.is_at() && waited.is_some_and(|w| w <= AT_AGENT_BRAKE_WAIT_MS) {
                        continue;
                    }
                    store::run(
                        db,
                        "UPDATE scheduled_job_runs SET status = 'skipped', cause = 'provider', reason = ?, finished_at = ? WHERE id = ? AND status = 'pending'",
                        params![reason, iso(instant)?, row.id],
                    )?;
                    out.skipped.push(job.id.clone());
                    continue;
                }
                if job.kind() == "command" {
                    if open >= cap {
                        continue;
                    }
                    open += 1;
                }
            }
            if let Some(result) = self.launch(db, &row, instant)? {
                if let Some(task) = result.task_id {
                    out.created.push(task);
                }
                out.started.push(row.id.clone());
            }
        }
        Ok(())
    }

    /// R14: closed runs older than the history window go, at most once an hour.
    fn prune_history(&self, db: &Connection, instant: i64) -> Result<(), Fail> {
        if instant - self.last_prune_at.load(Ordering::SeqCst) < PRUNE_EVERY_MS {
            return Ok(());
        }
        self.last_prune_at.store(instant, Ordering::SeqCst);
        let cutoff = iso(instant - HISTORY_DAYS * 86_400_000)?;
        store::run(db, "DELETE FROM scheduled_job_runs WHERE finished_at IS NOT NULL AND finished_at < ?", [&cutoff])?;
        store::run(db, "DELETE FROM scheduled_shadow_runs WHERE created_at < ?", [&cutoff])?;
        Ok(())
    }

    pub fn tick(&self, db: &Connection) -> Result<TickResult, Fail> {
        let mut out = TickResult::default();
        if self.is_paused() || !(self.active)() {
            return Ok(out);
        }
        let instant = self.host.now_ms();
        let previous_tick = self.last_tick_at(db)?;
        store::run(db, "INSERT INTO scheduled_engine_state (id, last_tick_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_tick_at = excluded.last_tick_at", [iso(instant)?])?;
        // `starting` rows that never got a process or a turn do not block the next occurrences.
        store::run(
            db,
            "UPDATE scheduled_job_runs SET status = 'failed_to_start', finished_at = ?, reason = 'Never started.'
  WHERE status = 'starting' AND status IN ('pending', 'starting', 'running') AND process_ref IS NULL AND task_id IS NULL AND started_at < ?",
            [iso(instant)?, iso(instant - STARTING_GRACE_MS)?],
        )?;
        for (_, executor) in &self.executors {
            if let Err(error) = executor.sweep(db, instant) {
                self.host.warn(&format!("[schedule] sweep failed: {error}"));
            }
        }
        self.prune_history(db, instant)?;
        self.recalculate_local_crons(db, instant)?;
        let due: Vec<String> = all(db, "SELECT id FROM scheduled_jobs WHERE enabled = 1 AND deleted_at IS NULL AND next_run_at <= ? ORDER BY next_run_at, id", [iso(instant)?], |r| r.get(0))?;
        for id in due {
            db.execute_batch("BEGIN IMMEDIATE").map_err(said)?;
            let processed = holding_the_writer(db, || {
                self.process_due(db, &id, instant, previous_tick, &mut out)?;
                db.execute_batch("COMMIT").map_err(said)
            });
            if let Err(error) = processed {
                if !db.is_autocommit() {
                    db.execute_batch("ROLLBACK").map_err(said)?;
                }
                // A job with broken data must not hold the others back: switched off.
                store::run(db, "UPDATE scheduled_jobs SET enabled = 0, next_run_at = NULL, updated_at = ? WHERE id = ?", params![iso(instant)?, id])?;
                self.host.warn(&format!("[schedule] job switched off after an error {id} {error}"));
            }
        }
        self.advance_pending(db, instant, &mut out)?;
        if let Some(hook) = &self.on_tick {
            if let Err(error) = hook(db, instant) {
                self.host.warn(&format!("[schedule] after-tick hook failed: {error}"));
            }
        }
        Ok(out)
    }

    /// Closes a run the action reported over; a job waiting on it restarts right away (R9).
    pub fn finish_run(&self, db: &Connection, run_id: &str, status: &str, reason: Option<&str>) -> Result<TickResult, Fail> {
        store::run(
            db,
            "UPDATE scheduled_job_runs SET status = ?, finished_at = ?, reason = COALESCE(?, reason) WHERE id = ? AND status IN ('starting','running')",
            params![status, iso(self.host.now_ms())?, reason, run_id],
        )?;
        self.tick(db)
    }

    /// R25: the run in flight is `cancelled` first, then stopped.
    pub fn cancel_open_runs(&self, db: &Connection, job_id: &str, reason: &str) -> Result<usize, Fail> {
        let job = store::job(db, job_id)?;
        let open = all(db, "SELECT * FROM scheduled_job_runs INDEXED BY scheduled_job_runs_open WHERE job_id = ? AND status IN ('pending','starting','running')", [job_id], RunRow::read)?;
        let mut cancelled = 0;
        for row in open {
            if !close_if_open(db, &row.id, "cancelled", Some(reason), Closing::default(), self.host.now_ms())? {
                continue;
            }
            cancelled += 1;
            if let Some((job, executor)) = job.as_ref().and_then(|j| Some((j, self.executor(j.kind())?))) {
                if let Err(error) = executor.stop(db, job, &row) {
                    self.host.warn(&format!("[schedule] stop failed: {error}"));
                }
            }
        }
        Ok(cancelled)
    }

    /// The person's answer to a workflow step; `false` when it is not waiting any more.
    pub fn answer_step(&self, db: &Connection, job_id: &str, run_id: &str, approve: bool, step: usize) -> Result<bool, Fail> {
        match self.executor("workflow") {
            Some(executor) => executor.answer(db, job_id, run_id, approve, step, self.host.now_ms()),
            None => Ok(false),
        }
    }

    /// R5: `run now` has its own key and never moves `next_run_at`.
    pub fn run_now(&self, db: &Connection, job_id: &str) -> Result<Option<RunRow>, Fail> {
        let job = store::job(db, job_id)?;
        let Some(job) = job.filter(|j| !j.deleted && !j.shadow) else { return Ok(None) };
        if awaiting_owner(db, job_id)? || has_open_workflow_round(db, job_id)? {
            return Ok(None);
        }
        let at = self.host.now_ms();
        let key = format!("manual:{}", self.host.new_id());
        let new = NewRun { key: &key, scheduled_for: at, status: "pending", cause: None, reason: None, missed: 0 };
        let Some(run) = self.insert_run(db, &job, new, at)? else { return Ok(None) };
        self.tick(db)?;
        run_row(db, &run.id)
    }
}
