//! The `command` action (`command-spec.ts`, `command-action.ts`): the engine
//! decides when, the registry of processes runs it, SQLite stays true to what
//! really runs. A run lost without a code is started again once (R12).

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{params, Connection};

use crate::schedule::api::ScheduleError;
use crate::schedule::channel_job;
use crate::schedule::command_runner::{CommandReport, CommandRunner, Life, Round};
use crate::schedule::engine::{close_if_open, Closing, Executor, StartResult};
use crate::schedule::ports::{CommandSpec, ScheduleHost};
use crate::schedule::store::{self, all, run_row, Fail, Job, RunRow};
use crate::schedule::time::{iso, js_tail, js_trim, parse_date};

/// The time limit written on a job that names none (R13).
pub const DEFAULT_COMMAND_TIMEOUT_SEC: i64 = 3600;
const MAX_ARGV_ITEMS: usize = 256;
/// What is kept of each stream when a run closes.
pub const OUTPUT_TAIL_BYTES: usize = 64 * 1024;

fn env_name(name: &str) -> bool {
    name.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// What a `command` job may say, checked at the door and again when it launches.
pub fn normalize_command_action(input: &Value) -> Result<Value, ScheduleError> {
    let fail = |m: &str| Err(ScheduleError(m.into()));
    let argv = input["argv"].as_array().filter(|a| {
        !a.is_empty() && a.len() <= MAX_ARGV_ITEMS && a.iter().all(|i| i.as_str().is_some_and(|s| !s.contains('\0'))) && !js_trim(a[0].as_str().unwrap_or("")).is_empty()
    });
    let Some(argv) = argv else { return fail("A command needs an argv: a non-empty list of strings.") };
    let timeout = match input.get("timeoutSec") {
        None | Some(Value::Null) => json!(DEFAULT_COMMAND_TIMEOUT_SEC),
        Some(v) => v.clone(),
    };
    if !timeout.as_f64().is_some_and(|t| t.fract() == 0.0 && t >= 1.0) {
        return fail("timeoutSec must be a whole number of seconds above 0.");
    }
    let stdin = match input.get("stdin") {
        None | Some(Value::Null) => Value::Null,
        Some(v) if v.is_string() => v.clone(),
        Some(_) => return fail("stdin must be text."),
    };
    let cwd = match input.get("cwd") {
        None | Some(Value::Null) => Value::Null,
        // Rooted, as Node's `isAbsolute` reads it: on Windows `/srv` counts.
        Some(Value::String(cwd)) if std::path::Path::new(cwd).has_root() => json!(cwd),
        Some(_) => return fail("cwd must be an absolute path."),
    };
    // `Object.entries` of whatever was given.
    let entries: Vec<(String, Value)> = match input.get("env") {
        Some(Value::Object(map)) => map.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
        Some(Value::Array(a)) => a.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
        Some(Value::String(s)) => s.chars().enumerate().map(|(i, c)| (i.to_string(), json!(c.to_string()))).collect(),
        _ => Vec::new(),
    };
    let mut env = Map::new();
    for (name, text) in entries {
        if !env_name(&name) || !text.is_string() {
            return Err(ScheduleError(format!("Invalid environment variable {name}.")));
        }
        env.insert(name, text);
    }
    Ok(json!({ "kind": "command", "argv": argv, "stdin": stdin, "cwd": cwd, "env": env, "timeoutSec": timeout }))
}

pub type ProjectPath = Box<dyn Fn(&Connection, Option<&str>) -> Option<String> + Send + Sync>;

/// Why the job may not start this action in this directory, beyond the fixed
/// rules of the registry: the judgement of one nobody signed (PERMPOL-08).
pub type StartRefusal = Box<dyn Fn(&Connection, &Job, &Value, &str) -> Option<String> + Send + Sync>;

pub struct CommandAction {
    pub host: Arc<dyn ScheduleHost>,
    pub runner: Arc<CommandRunner>,
    /// The directory of a project, for a job that names none.
    pub project_path: ProjectPath,
    pub start_refusal: StartRefusal,
    /// A run closed: a job waiting on it can restart right away (R9).
    pub on_closed: Box<dyn Fn() + Send + Sync>,
}

/// How the registry reports the end of a process.
pub struct CommandEnd<'a> {
    pub process_id: &'a str,
    pub run_id: &'a str,
    pub exit_code: Option<i64>,
    pub stopped: bool,
    pub timed_out: bool,
}

fn open_command_runs(db: &Connection) -> Result<Vec<RunRow>, Fail> {
    all(
        db,
        "SELECT r.* FROM scheduled_job_runs r JOIN scheduled_jobs j ON j.id = r.job_id WHERE r.status = 'running' AND r.status IN ('pending', 'starting', 'running') AND COALESCE(json_extract(r.action_json, '$.kind'), json_extract(j.action_json, '$.kind')) = 'command'",
        [],
        RunRow::read,
    )
}

impl CommandAction {
    fn close(&self, db: &Connection, run_id: &str, status: &str, reason: Option<&str>, exit_code: Option<i64>, process_id: &str) -> Result<bool, Fail> {
        let (stdout, stderr) = self.runner.tails(process_id);
        let extra = Closing { exit_code, stdout_tail: Some(js_tail(&stdout, OUTPUT_TAIL_BYTES)), stderr_tail: Some(js_tail(&stderr, OUTPUT_TAIL_BYTES)) };
        close_if_open(db, run_id, status, reason, extra, self.host.now_ms())
    }

    /// The end of a command, read once and closed once: the loser of a race changes no row.
    fn close_from_report(&self, db: &Connection, run_id: &str, process_id: &str, report: &CommandReport) -> Result<(), Fail> {
        let put_off = !report.timed_out && report.exit_code.is_some_and(|code| code != 0) && self.was_put_off(db, run_id, report)?;
        let status = if report.timed_out { "timeout" } else if put_off { "skipped" } else if report.exit_code == Some(0) { "ok" } else { "error" };
        let reason = if report.timed_out {
            Some("The command went over its time limit.".to_string())
        } else if put_off {
            Some("The channels service put this round off: no quota left, the round before still open, or another machine leads. Its own log says which.".into())
        } else {
            match report.exit_code {
                None => Some("The command ended without writing an exit code.".into()),
                Some(0) => None,
                Some(code) => Some(format!("Exit code {code}.")),
            }
        };
        if self.close(db, run_id, status, reason.as_deref(), report.exit_code, process_id)? {
            (self.on_closed)();
        }
        Ok(())
    }

    fn was_put_off(&self, db: &Connection, run_id: &str, report: &CommandReport) -> Result<bool, Fail> {
        let Some(run) = run_row(db, run_id)? else { return Ok(false) };
        let ran = run.action_json.as_deref().and_then(|text| serde_json::from_str(text).ok());
        let action: Option<Value> = match ran {
            Some(action) => Some(action),
            None => store::job(db, &run.job_id)?.map(|job| job.action),
        };
        Ok(action.is_some_and(|action| channel_job::put_off(&action, report.exit_code)))
    }

    /// R12: provably dead without a code. Started again once.
    fn interrupt(&self, db: &Connection, run: &RunRow, job: Option<&Job>) -> Result<(), Fail> {
        let process = run.process_ref.as_deref().unwrap_or("");
        if !self.close(db, &run.id, "interrupted", Some("The process was lost before it wrote an exit code."), None, process)? {
            return Ok(());
        }
        // The counter is the row itself: its key is unique, so the retry exists once.
        // A workflow is never started again from the top: the steps before the lost one already ran.
        if job.is_some_and(|j| j.kind() == "command" && !j.deleted && j.policy["repeatable"] != json!(false)) && !run.occurrence_key.contains("#r") {
            let scheduled = parse_date(&run.scheduled_for, "UTC").ok_or("Invalid time value")?;
            store::run(
                db,
                "INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?) ON CONFLICT(job_id, occurrence_key) DO NOTHING",
                params![self.host.new_id(), run.job_id, format!("{}#r1", run.occurrence_key), iso(scheduled)?, iso(self.host.now_ms())?],
            )?;
        }
        (self.on_closed)();
        Ok(())
    }

    fn apply_time_limit(&self, db: &Connection, run: &RunRow, job: Option<&Job>, instant: i64) -> Result<(), Fail> {
        let started = run.started_at.as_deref().and_then(|s| parse_date(s, "UTC"));
        // The action the run started with: for a workflow, the step in flight.
        let step: Option<Value> = run.action_json.as_deref().and_then(|text| serde_json::from_str(text).ok());
        let action = step.or_else(|| job.map(|j| j.action.clone())).filter(|a| a["kind"] == "command");
        let Some((started, action)) = started.zip(action) else { return Ok(()) };
        if action["timeoutSec"].as_f64().is_some_and(|t| (instant - started) as f64 <= t * 1000.0) {
            return Ok(());
        }
        let process = run.process_ref.as_deref().unwrap_or("");
        // `timeout` goes into SQLite first: whatever the stop does next, the run is judged.
        if self.close(db, &run.id, "timeout", Some("The command went over its time limit."), None, process)? {
            self.runner.stop(process);
            (self.on_closed)();
        }
        Ok(())
    }

    /// The registry reported the end of a process: close its run.
    pub fn ended(&self, db: &Connection, end: &CommandEnd) -> Result<(), Fail> {
        let Some(run) = run_row(db, end.run_id)? else { return Ok(()) };
        // A Stop of Topics: the reason was written before it, so this finds the row closed.
        if end.stopped && !end.timed_out {
            if self.close(db, &run.id, "cancelled", Some("Stopped."), None, end.process_id)? {
                (self.on_closed)();
            }
            return Ok(());
        }
        // Dead with no code and no Stop of ours: interrupted, not an error (R12).
        if end.exit_code.is_none() && !end.timed_out {
            let run = RunRow { process_ref: Some(end.process_id.into()), ..run };
            let job = store::job(db, &run.job_id)?;
            return self.interrupt(db, &run, job.as_ref());
        }
        self.close_from_report(db, &run.id, end.process_id, &CommandReport { exit_code: end.exit_code, timed_out: end.timed_out })
    }
}

impl Executor for CommandAction {
    fn start(&self, db: &Connection, job: &Job, run: &RunRow, _now: i64) -> Result<StartResult, Fail> {
        let action = normalize_command_action(&job.action).map_err(|e| e.0)?;
        let cwd = action["cwd"].as_str().map(str::to_string).or_else(|| (self.project_path)(db, job.project_id.as_deref()));
        let cwd = cwd.filter(|c| !c.is_empty()).ok_or("The command has no directory: name one or give the job a project.")?;
        if let Some(refusal) = (self.start_refusal)(db, job, &action, &cwd) {
            return Err(refusal);
        }
        let text = |v: &Value| v.as_str().map(str::to_string);
        let spec = CommandSpec {
            job_id: job.id.clone(),
            run_id: run.id.clone(),
            argv: action["argv"].as_array().map(|a| a.iter().filter_map(text).collect()).unwrap_or_default(),
            cwd,
            stdin: text(&action["stdin"]),
            env: action["env"].as_object().map(|m| m.iter().filter_map(|(k, v)| Some((k.clone(), text(v)?))).collect()).unwrap_or_default(),
            timeout_sec: action["timeoutSec"].as_f64().unwrap_or(DEFAULT_COMMAND_TIMEOUT_SEC as f64),
        };
        let process_id = self.runner.start(&spec)?;
        Ok(StartResult { ok: false, task_id: None, process_ref: Some(process_id) })
    }

    fn stop(&self, _db: &Connection, _job: &Job, run: &RunRow) -> Result<(), Fail> {
        if let Some(process) = run.process_ref.as_deref().filter(|p| !p.is_empty()) {
            self.runner.stop(process);
        }
        Ok(())
    }

    fn sweep(&self, db: &Connection, instant: i64) -> Result<(), Fail> {
        let mut round = Round::default();
        for run in open_command_runs(db)? {
            let Some(process) = run.process_ref.clone().filter(|p| !p.is_empty()) else { continue };
            if let Some(report) = self.runner.report(&process) {
                self.close_from_report(db, &run.id, &process, &report)?;
                continue;
            }
            if self.runner.life(&process, &mut round) == Life::Dead {
                // The code may have been written between the first read and the probe.
                match self.runner.report(&process) {
                    Some(late) => self.close_from_report(db, &run.id, &process, &late)?,
                    None => self.interrupt(db, &run, store::job(db, &run.job_id)?.as_ref())?,
                }
                continue;
            }
            // Alive, or the probe did not answer: left running, never started a second time.
            self.apply_time_limit(db, &run, store::job(db, &run.job_id)?.as_ref(), instant)?;
        }
        // A group of a scheduled job that no open run owns must not go on.
        let owned: HashSet<String> = open_command_runs(db)?.into_iter().filter_map(|r| r.process_ref).collect();
        for (process, _) in self.runner.job_groups(&mut round) {
            if !owned.contains(&process) {
                self.runner.stop(&process);
            }
        }
        Ok(())
    }
}
