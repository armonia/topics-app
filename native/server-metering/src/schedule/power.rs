//! `server/services/power-schedule.ts`: stay awake just before a job, and
//! optionally wake the machine for one. Decisions and the argv only.

use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use crate::schedule::store::{one, Fail};
use crate::schedule::time::{iso_time, parse_date, Zone};

pub const MAX_PRE_JOB_AWAKE_MINUTES: i64 = 30;
pub const WAKE_BEFORE_JOB_MS: i64 = 2 * 60_000;

/// A stored lead clamped to [0, 30]; nothing, NaN and negatives mean off.
pub fn normalize_pre_job_awake_minutes(raw: Option<f64>) -> i64 {
    match raw {
        Some(raw) if raw.is_finite() && raw > 0.0 => (raw.floor() as i64).min(MAX_PRE_JOB_AWAKE_MINUTES),
        _ => 0,
    }
}

/// The next instant a job is due, strictly after `now`.
pub fn next_due_instant(db: &Connection, now: i64) -> Result<Option<i64>, Fail> {
    let next: Option<Option<String>> = one(
        db,
        "SELECT MIN(next_run_at) FROM scheduled_jobs WHERE enabled = 1 AND deleted_at IS NULL AND shadow = 0 AND awaiting_owner = 0 AND next_run_at IS NOT NULL AND next_run_at > ?",
        [iso_time(now)],
        |r| r.get(0),
    )?;
    Ok(next.flatten().and_then(|n| parse_date(&n, "UTC")))
}

/// True while the next due job starts within (now, now + lead].
pub fn should_hold_for_job(next_due: Option<i64>, now: i64, lead_minutes: f64) -> bool {
    let lead = normalize_pre_job_awake_minutes(Some(lead_minutes));
    let delta = next_due.map(|n| n - now);
    lead != 0 && delta.is_some_and(|d| d > 0 && d <= lead * 60_000)
}

/// When to wake the machine, or `None` when the awake window covers the job.
pub fn wake_instant_for(next_due: Option<i64>, now: i64, lead_minutes: f64) -> Option<i64> {
    let next = next_due?;
    let covered = (normalize_pre_job_awake_minutes(Some(lead_minutes)) * 60_000).max(WAKE_BEFORE_JOB_MS);
    (next - now > covered).then_some(next - WAKE_BEFORE_JOB_MS)
}

/// `MM/dd/yy HH:mm:ss` on the local clock.
pub fn pmset_date(at: i64, device_zone: &str) -> String {
    let wall = Zone::parse(device_zone).and_then(|z| z.wall(at));
    let seconds = DateTime::<Utc>::from_timestamp_millis(at).map_or(0, |d| d.timestamp().rem_euclid(60));
    wall.map_or_else(String::new, |w| format!("{:02}/{:02}/{:02} {:02}:{:02}:{seconds:02}", w.month, w.day, w.year % 100, w.hour, w.minute))
}

/// `sudo -n` never prompts.
pub fn pmset_wake_command(at: i64, cancel: bool, device_zone: &str) -> (&'static str, Vec<String>) {
    let verb: &[&str] = if cancel { &["schedule", "cancel", "wake"] } else { &["schedule", "wake"] };
    let mut args = vec!["-n".to_string(), "pmset".to_string()];
    args.extend(verb.iter().map(|v| v.to_string()));
    args.push(pmset_date(at, device_zone));
    ("sudo", args)
}

pub trait WakeHost: Send + Sync {
    fn enabled(&self) -> bool;
    fn lead_minutes(&self) -> f64;
    fn next_due(&self, now: i64) -> Result<Option<i64>, Fail>;
    fn now_ms(&self) -> i64;
    fn device_zone(&self) -> String;
    fn is_macos(&self) -> bool {
        cfg!(target_os = "macos")
    }
    /// Runs with a time limit of 10 s: `(ok, output)`.
    fn run(&self, cmd: &str, args: &[String]) -> (bool, String);
    fn log(&self, _line: &str) {}
}

#[derive(Default)]
pub struct WakeScheduler {
    scheduled: Option<i64>,
    blocked: Option<String>,
    enabled: bool,
}

impl WakeScheduler {
    /// `currentWakeStatus()`.
    pub fn status(&self) -> Value {
        json!({ "enabled": self.enabled, "scheduledFor": self.scheduled.map(iso_time), "blockedReason": self.blocked })
    }

    pub fn tick(&mut self, host: &dyn WakeHost) {
        self.enabled = host.enabled();
        if !self.enabled {
            // Turning it off forgets a refusal, so turning it on again retries once.
            self.blocked = None;
            self.scheduled = None;
            return;
        }
        if !host.is_macos() {
            self.blocked = Some("Scheduled wake is available on macOS only.".into());
            return;
        }
        if self.blocked.is_some() {
            return;
        }
        let now = host.now_ms();
        let next = match host.next_due(now) {
            Ok(next) => next,
            Err(error) => {
                let why = format!("Scheduled wake failed: {error}");
                host.log(&format!("[power] {why}"));
                self.blocked = Some(why);
                return;
            }
        };
        let Some(target) = wake_instant_for(next, now, host.lead_minutes()).filter(|t| self.scheduled != Some(*t)) else { return };
        if let Some(previous) = self.scheduled.filter(|p| *p > now) {
            // The job moved: drop the wake set for it.
            let (cmd, args) = pmset_wake_command(previous, true, &host.device_zone());
            host.run(cmd, &args);
        }
        self.scheduled = None;
        let (cmd, args) = pmset_wake_command(target, false, &host.device_zone());
        let (ok, output) = host.run(cmd, &args);
        if ok {
            self.scheduled = Some(target);
            host.log(&format!("[power] wake scheduled for {}", iso_time(target)));
        } else {
            let output = if output.is_empty() { "refused".to_string() } else { output };
            let why = format!("pmset could not run without a password (sudo -n): {output}");
            host.log(&format!("[power] scheduled wake unavailable: {why}"));
            self.blocked = Some(why);
        }
    }
}
