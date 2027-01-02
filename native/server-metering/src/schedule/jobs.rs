//! The door of scheduled jobs for the API (`jobs-service.ts`, `ownership.ts`).
//! It validates; the engine decides when to run.

use std::sync::Arc;

use sha2::{Digest, Sha256};
use serde_json::{json, Map, Value};
use topics_server_core::js::stringify;
use topics_server_core::rusqlite::{params, Connection};

use crate::schedule::agent::normalize_agent_action;
use crate::schedule::api::{JobSchedule, ScheduleError};
use crate::schedule::command::normalize_command_action;
use crate::schedule::cron::{first_occurrence, next_occurrence, validate_schedule, zone_used_by, ValidateOptions};
use crate::schedule::engine::{list_would_run, Engine};
use crate::schedule::ports::ScheduleHost;
use crate::schedule::store::{self, all, exists, job_row, one, parse_job, run_row, Fail, Job, JobRow, RunRow};
use crate::schedule::time::{iso, js_head, js_trim, parse_date};
use crate::schedule::workflow::{current_step, has_open_workflow_round, normalize_workflow_action, state_of};

/// A refusal with its HTTP status, or (500) something that threw.
#[derive(Debug, Clone, PartialEq)]
pub struct JobsError {
    pub message: String,
    pub status: u16,
}

impl JobsError {
    pub fn new(message: impl Into<String>, status: u16) -> Self {
        Self { message: message.into(), status }
    }
}

impl From<Fail> for JobsError {
    fn from(message: Fail) -> Self {
        JobsError::new(message, 500)
    }
}

impl From<ScheduleError> for JobsError {
    fn from(error: ScheduleError) -> Self {
        JobsError::new(error.0, 400)
    }
}

fn bad(message: impl Into<String>) -> JobsError {
    JobsError::new(message, 400)
}

fn refused(status: u16, message: impl Into<String>) -> JobsError {
    JobsError::new(message, status)
}

type Outcome<T> = Result<T, JobsError>;

/// What the service needs from the engine.
pub trait JobsEngine: Send + Sync {
    fn run_now(&self, db: &Connection, job_id: &str) -> Result<Option<RunRow>, Fail>;
    fn cancel_open_runs(&self, db: &Connection, job_id: &str, reason: &str) -> Result<usize, Fail>;
    fn answer_step(&self, _db: &Connection, _job_id: &str, _run_id: &str, _approve: bool, _step: usize) -> Result<bool, Fail> {
        Ok(false)
    }
}

impl JobsEngine for Engine {
    fn run_now(&self, db: &Connection, job_id: &str) -> Result<Option<RunRow>, Fail> {
        Engine::run_now(self, db, job_id)
    }
    fn cancel_open_runs(&self, db: &Connection, job_id: &str, reason: &str) -> Result<usize, Fail> {
        Engine::cancel_open_runs(self, db, job_id, reason)
    }
    fn answer_step(&self, db: &Connection, job_id: &str, run_id: &str, approve: bool, step: usize) -> Result<bool, Fail> {
        Engine::answer_step(self, db, job_id, run_id, approve, step)
    }
}

/// What other parts of the server hang on a change.
pub trait JobsHooks: Send + Sync {
    /// A job was made, changed, postponed, deleted or run by hand (BGVIS-11).
    fn changed(&self) {}
    /// A job an agent created was put in pause: the person is told.
    fn paused_by_agent(&self, _id: &str, _name: &str) {}
    /// A job was turned off or deleted (R20).
    fn turned_off(&self, _db: &Connection, _job: &Job) {}
    /// The directory of a project, `None` when it does not exist.
    fn project_path(&self, db: &Connection, project_id: &str) -> Option<String> {
        one(db, "SELECT path FROM projects WHERE id = ?", [project_id], |r| r.get(0)).ok().flatten()
    }
    /// `ask`: a job an agent creates is born paused. `auto`: only one with a delivery is (R26).
    fn agent_job_mode(&self) -> String {
        "ask".into()
    }
    /// The jobs switched on without the person reached `AGENT_JOBS_ON_LIMIT`,
    /// or one more is held by it.
    fn agent_limit_reached(&self, _limit: i64) {}
    /// The registry agents a job may name; `None` accepts any.
    fn known_agents(&self) -> Option<Vec<String>> {
        None
    }
}

pub struct NoHooks;
impl JobsHooks for NoHooks {}

mod caller;

pub use caller::{Caller, StartSubject, StartVerdict, Verdict};
use caller::{provenance_of, reaches_only_owner, started_by_agents};

/// How many jobs started without the person may be on at once (PERSON-SIG-16).
pub const AGENT_JOBS_ON_LIMIT: i64 = 20;
const PERSON_AUTHOR: &str = "user";

const NAME_MAX: usize = 120;
const DEFAULT_HISTORY_LIMIT: f64 = 50.0;
const MAX_HISTORY_LIMIT: f64 = 500.0;
pub const HANDOVER_ACTORS: [&str; 2] = ["user", "cutover"];
pub const AGENT_CREATOR_PREFIX: &str = "agent:";
/// Off by the person's own hand, or brought over paused: nobody is waiting on those.
const OWN_CREATORS: [&str; 2] = ["user", "importer"];

fn valid_job_id(id: &str) -> bool {
    let ok = |c: char| c.is_ascii_alphanumeric();
    id.len() <= 80 && id.chars().next().is_some_and(ok) && id.chars().all(|c| ok(c) || "._:-".contains(c))
}

/// `String(value)`.
fn text_of(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::Bool(b) => b.to_string(),
        Value::Array(items) => items.iter().map(|v| if v.is_null() { String::new() } else { text_of(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn is_nullish(value: Option<&Value>) -> bool {
    value.is_none_or(Value::is_null)
}

fn policy_of(value: Option<&Value>) -> Outcome<Value> {
    if is_nullish(value) {
        return Ok(json!({}));
    }
    let Some(input) = value.and_then(Value::as_object) else { return Err(bad("policy must be an object.")) };
    let mut policy = Map::new();
    if let Some(window) = input.get("windowMs") {
        if !window.as_f64().is_some_and(|w| w.is_finite() && w >= 0.0) {
            return Err(bad("policy.windowMs must be a number of milliseconds."));
        }
        policy.insert("windowMs".into(), window.clone());
    }
    if let Some(repeatable) = input.get("repeatable") {
        if !repeatable.is_boolean() {
            return Err(bad("policy.repeatable must be true or false."));
        }
        policy.insert("repeatable".into(), repeatable.clone());
    }
    Ok(Value::Object(policy))
}

fn parse_name(value: Option<&Value>) -> Outcome<String> {
    let name = value.and_then(Value::as_str).map(js_trim).unwrap_or("");
    if name.is_empty() {
        return Err(bad("A job needs a name."));
    }
    Ok(js_head(name, NAME_MAX).to_string())
}

fn project_of(value: Option<&Value>) -> Outcome<Option<String>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.is_empty() => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(bad("projectId must be text.")),
    }
}

fn shadow_of(value: Option<&Value>, fallback: bool) -> Outcome<bool> {
    match value {
        None => Ok(fallback),
        Some(value) => value.as_bool().ok_or_else(|| bad("shadow must be true or false.")),
    }
}

fn deliver_of(value: Option<&Value>) -> Outcome<Option<String>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(value @ Value::Object(_)) => Ok(Some(stringify(value))),
        Some(_) => Err(bad("deliver must be an object.")),
    }
}

fn schedule_text(schedule: &JobSchedule) -> String {
    stringify(&serde_json::to_value(schedule).unwrap_or(Value::Null))
}

fn delivery_of(db: &Connection, run_id: &str) -> Result<Value, Fail> {
    let row = one(db, "SELECT state, detail FROM deliveries WHERE key = ?", [run_id], |r| {
        Ok(json!({ "state": r.get::<_, String>(0)?, "detail": r.get::<_, Option<String>>(1)? }))
    })?;
    Ok(row.unwrap_or(Value::Null))
}

pub fn run_view(db: &Connection, row: &RunRow) -> Result<Value, Fail> {
    let scheduled_for = parse_date(&row.scheduled_for, "UTC").ok_or("Invalid time value")?;
    let mut view = json!({
        "id": row.id, "jobId": row.job_id, "occurrenceKey": row.occurrence_key, "scheduledFor": iso(scheduled_for)?, "status": row.status,
        "cause": row.cause, "reason": row.reason, "missedCount": row.missed_count, "processRef": row.process_ref,
        "startedAt": row.started_at, "finishedAt": row.finished_at, "exitCode": row.exit_code, "stdout": row.stdout_tail, "stderr": row.stderr_tail,
        "delivery": delivery_of(db, &row.id)?,
    });
    if let Some(state) = state_of(row.workflow_json.as_deref()) {
        let steps = state["steps"].as_array().into_iter().flatten();
        view["steps"] = steps.map(|s| json!({ "title": s["title"], "ask": s["ask"], "state": s["state"], "note": s["note"] })).collect();
    }
    Ok(view)
}

/// Read from the open runs, not the newest one: a later occurrence skipped as overlapping must not hide the wait.
fn asks_of(db: &Connection, job_id: &str) -> Result<Value, Fail> {
    let rows: Vec<(String, Option<String>)> = all(
        db,
        "SELECT id, workflow_json FROM scheduled_job_runs INDEXED BY scheduled_job_runs_open WHERE job_id = ? AND status IN ('pending','starting','running')",
        [job_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    for (run_id, text) in rows {
        let Some(state) = state_of(text.as_deref()) else { continue };
        if let Some(step) = current_step(&state).filter(|s| s["state"] == "asking") {
            return Ok(json!({ "runId": run_id, "step": state["at"], "title": step["title"] }));
        }
    }
    Ok(Value::Null)
}

/// Names what the job says now: who switches it on sends it back, so the signature covers it.
fn content_digest(row: &JobRow) -> String {
    let said = stringify(&json!([row.name, row.action_json, row.schedule_json, row.project_id, row.deliver_json]));
    Sha256::digest(said.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

pub fn job_view(db: &Connection, row: &JobRow, now: i64) -> Result<Value, Fail> {
    let job = parse_job(row)?;
    let last = one(db, "SELECT * FROM scheduled_job_runs WHERE job_id = ? AND status != 'missed' ORDER BY created_at DESC, rowid DESC LIMIT 1", [&row.id], RunRow::read)?;
    // Born off under a creator that is not the person: it waits for them.
    let spent = job.schedule.is_spent_one_time(now);
    let born_off = !job.enabled && last.is_none() && row.next_run_at.is_none() && !OWN_CREATORS.contains(&row.created_by.as_str()) && !spent;
    let deliver: Value = match row.deliver_json.as_deref().filter(|d| !d.is_empty()) {
        Some(text) => serde_json::from_str(text).map_err(|e| format!("JSON Parse error: {e}"))?,
        None => Value::Null,
    };
    let last = last.map(|run| run_view(db, &run)).transpose()?;
    Ok(json!({
        "id": job.id, "name": job.name, "projectId": job.project_id, "schedule": job.schedule_value, "action": job.action,
        "deliver": deliver, "policy": job.policy, "enabled": job.enabled, "shadow": job.shadow,
        "nextRunAt": row.next_run_at, "createdBy": row.created_by, "createdAt": row.created_at, "updatedAt": row.updated_at,
        "contentDigest": content_digest(row),
        "waitsForSwitchOn": !job.shadow && !spent && (row.awaiting_owner == 1 || born_off),
        "lastRun": last,
        "asks": asks_of(db, &row.id)?,
    }))
}

/// The last day of a job, as the list draws it: one cell per outcome every
/// quarter of an hour, so a job of every minute does not send 1440 of them.
fn day_of(db: &Connection, job_id: &str, now: i64) -> Result<Value, Fail> {
    let since = iso(now - 86_400_000)?;
    let runs = all(
        db,
        "SELECT status, coalesce(started_at, created_at) AS at FROM scheduled_job_runs WHERE job_id = ? AND created_at >= ? AND status NOT IN ('pending', 'starting', 'running') ORDER BY created_at DESC LIMIT 1440",
        params![job_id, since],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
    )?;
    let mut slots: Vec<(&str, i64, i64, u32)> = Vec::new();
    for (status, at) in runs {
        let Some(at) = parse_date(&at, "UTC") else { continue };
        let outcome = match status.as_str() {
            "ok" => "ok",
            "skipped" | "would_run" => "skipped",
            _ => "error",
        };
        let quarter = at.div_euclid(900_000);
        match slots.iter_mut().find(|s| s.0 == outcome && s.1 == quarter) {
            Some(slot) => slot.3 += 1,
            None => slots.push((outcome, quarter, at, 1)),
        }
    }
    let cells = slots.into_iter().map(|(outcome, _, at, n)| {
        let mut cell = json!({ "at": at, "outcome": outcome });
        if n > 1 {
            cell["n"] = json!(n);
        }
        cell
    });
    Ok(Value::Array(cells.collect()))
}

fn live(db: &Connection, id: &str) -> Outcome<JobRow> {
    job_row(db, id)?.filter(|row| row.deleted_at.as_deref().is_none_or(str::is_empty)).ok_or_else(|| refused(404, "Job not found."))
}

/// The history: real runs, then what a shadow job would have run.
pub fn runs(db: &Connection, id: &str, limit: Option<f64>) -> Outcome<Value> {
    let asked = limit.unwrap_or(DEFAULT_HISTORY_LIMIT).floor();
    let asked = if asked == 0.0 || asked.is_nan() { DEFAULT_HISTORY_LIMIT } else { asked };
    let bounded = asked.clamp(1.0, MAX_HISTORY_LIMIT) as i64;
    if job_row(db, id)?.is_none() {
        return Err(refused(404, "Job not found."));
    }
    let rows = all(db, "SELECT * FROM scheduled_job_runs WHERE job_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?", params![id, bounded], RunRow::read)?;
    let mut out = rows.iter().map(|row| run_view(db, row)).collect::<Result<Vec<_>, _>>()?;
    out.extend(list_would_run(db, id, bounded)?);
    out.truncate(bounded as usize);
    Ok(Value::Array(out))
}

pub fn get(db: &Connection, id: &str, now: i64) -> Outcome<Value> {
    Ok(job_view(db, &live(db, id)?, now)?)
}

pub struct JobsService {
    pub host: Arc<dyn ScheduleHost>,
    pub hooks: Arc<dyn JobsHooks>,
    pub engine: Arc<dyn JobsEngine>,
}

impl JobsService {
    fn parse_schedule(&self, value: Option<&Value>, only_future: bool) -> Outcome<JobSchedule> {
        let local = || self.host.device_zone();
        let options = ValidateOptions { now: self.host.now_ms(), reject_past: only_future, require_zone: false, local: &local };
        Ok(validate_schedule(value.unwrap_or(&Value::Null), &options)?)
    }

    fn parse_action(&self, value: Option<&Value>) -> Outcome<Value> {
        let value = value.unwrap_or(&Value::Null);
        match value["kind"].as_str() {
            Some("agent") => Ok(normalize_agent_action(value, self.hooks.known_agents().as_deref())?),
            Some("command") => Ok(normalize_command_action(value)?),
            Some("workflow") => Ok(normalize_workflow_action(value, self.hooks.known_agents().as_deref())?),
            _ => Err(bad("A job runs an agent, a command or a workflow.")),
        }
    }

    fn check_where(&self, db: &Connection, project_id: Option<&str>, action: &Value) -> Outcome<()> {
        if project_id.is_some_and(|p| self.hooks.project_path(db, p).is_none_or(|path| path.is_empty())) {
            return Err(bad("Unknown project."));
        }
        let commands: Vec<&Value> = match action["kind"].as_str() {
            Some("workflow") => action["steps"].as_array().into_iter().flatten().map(|s| &s["action"]).collect(),
            _ => vec![action],
        };
        if project_id.is_none() && commands.iter().any(|a| a["kind"] == "command" && a["cwd"].as_str().is_none_or(str::is_empty)) {
            return Err(bad("A command needs a directory (cwd) or a project."));
        }
        Ok(())
    }

    pub fn list(&self, db: &Connection, project_id: Option<&str>) -> Outcome<Value> {
        let rows = match project_id.filter(|p| !p.is_empty()) {
            Some(project) => all(db, "SELECT * FROM scheduled_jobs WHERE deleted_at IS NULL AND project_id = ? ORDER BY created_at, id", [project], JobRow::read)?,
            None => all(db, "SELECT * FROM scheduled_jobs WHERE deleted_at IS NULL ORDER BY created_at, id", [], JobRow::read)?,
        };
        let now = self.host.now_ms();
        let listed = rows.iter().map(|row| {
            let mut view = job_view(db, row, now)?;
            view["day"] = day_of(db, &row.id, now)?;
            Ok(view)
        });
        Ok(Value::Array(listed.collect::<Result<Vec<_>, Fail>>()?))
    }

    pub fn get(&self, db: &Connection, id: &str) -> Outcome<Value> {
        get(db, id, self.host.now_ms())
    }

    fn view_of(&self, db: &Connection, id: &str) -> Outcome<Value> {
        let row = job_row(db, id)?.ok_or_else(|| refused(404, "Job not found."))?;
        Ok(job_view(db, &row, self.host.now_ms())?)
    }

    /// With an id and an initial state given, so an importer brings jobs over as they were (R31).
    pub fn create(&self, db: &Connection, input: &Map<String, Value>) -> Outcome<Value> {
        self.create_as(db, input, &Caller::default())
    }

    pub fn create_as(&self, db: &Connection, input: &Map<String, Value>, caller: &Caller) -> Outcome<Value> {
        let name = parse_name(input.get("name"))?;
        let asked = match input.get("enabled") {
            None => true,
            Some(value) => value.as_bool().ok_or_else(|| bad("enabled must be true or false."))?,
        };
        let mut enabled = asked;
        let declared = input.get("createdBy").and_then(Value::as_str).map(js_trim).filter(|c| !c.is_empty()).map(|by| js_head(by, 80).to_string());
        let created_by = caller.author.clone().or(declared).unwrap_or_else(|| PERSON_AUTHOR.into());
        // The state the caller ASKED for decides about the past.
        let schedule = self.parse_schedule(input.get("schedule"), asked)?;
        let action = self.parse_action(input.get("action"))?;
        let project_id = project_of(input.get("projectId"))?;
        self.check_where(db, project_id.as_deref(), &action)?;
        // R26: with `ask`, a job asked on by an agent is born in pause and waits for the person.
        // The missing signature decides too, not only the name. PERMPOL-08: with `auto`, only
        // what was judged starts without the person, and only towards the owner.
        let by_agent = !caller.signed || created_by.starts_with(AGENT_CREATOR_PREFIX);
        let judged = caller.allows(&action, project_id.as_deref());
        let deliver_asked = input.get("deliver").cloned().unwrap_or(Value::Null);
        let waits = enabled
            && ((by_agent && (self.hooks.agent_job_mode() == "ask" || action["kind"] == "workflow" || (!caller.signed && judged.is_none())))
                || (!caller.signed && !reaches_only_owner(&deliver_asked)));
        let over_limit = enabled && !waits && !caller.signed && started_by_agents(db, "")? >= AGENT_JOBS_ON_LIMIT;
        let paused_by_agent = waits || over_limit;
        if paused_by_agent {
            enabled = false;
        }
        let unsigned_start = (!caller.signed).then(|| caller.record_for(&action, project_id.as_deref()).unwrap_or(UNJUDGED_START).to_string());
        let switched_off_by = (!asked).then(|| caller.author_of());
        let id = match input.get("id") {
            None => self.host.new_id(),
            Some(Value::String(id)) if valid_job_id(id) => {
                if let Some(existing) = job_row(db, id)? {
                    // A deleted trial job does not keep its id.
                    if existing.deleted_at.as_deref().is_some_and(|d| !d.is_empty()) && existing.shadow == 1 {
                        store::run(db, "DELETE FROM scheduled_jobs WHERE id = ?", [id])?;
                    } else {
                        return Err(refused(409, "A job with this id already exists."));
                    }
                }
                id.clone()
            }
            Some(_) => return Err(bad("The id is not valid.")),
        };
        let at = self.host.now_ms();
        let local = || self.host.device_zone();
        let next = if enabled { first_occurrence(&schedule, at, &local)? } else { None };
        let deliver = deliver_of(input.get("deliver"))?;
        let shadow = shadow_of(input.get("shadow"), false)?;
        let policy = policy_of(input.get("policy"))?;
        let deliver_since = deliver.as_ref().map(|_| iso(at)).transpose()?;
        let zone = next.and_then(|_| zone_used_by(&schedule, &local));
        store::run(
            db,
            "INSERT INTO scheduled_jobs (id, name, project_id, schedule_json, action_json, deliver_json, deliver_since, policy_json, enabled, awaiting_owner, next_run_at, next_run_zone, created_by, created_at, updated_at, shadow, unsigned_start, switched_off_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                id, name, project_id, schedule_text(&schedule), stringify(&action), deliver, deliver_since, stringify(&policy),
                i64::from(enabled), i64::from(paused_by_agent), next.map(iso).transpose()?, zone, created_by, iso(at)?, iso(at)?, i64::from(shadow), unsigned_start, switched_off_by
            ],
        )?;
        // Held by the limit: one notice for all of them, not a row each.
        if waits {
            self.hooks.paused_by_agent(&id, &name);
        }
        if over_limit || (enabled && !caller.signed && started_by_agents(db, "")? >= AGENT_JOBS_ON_LIMIT) {
            self.hooks.agent_limit_reached(AGENT_JOBS_ON_LIMIT);
        }
        let view = self.view_of(db, &id)?;
        self.hooks.changed();
        Ok(view)
    }

    /// Never turns a recurring job into a one-time one, nor changes the kind of its action.
    pub fn update(&self, db: &Connection, id: &str, input: &Map<String, Value>) -> Outcome<Value> {
        self.update_as(db, id, input, &Caller::default())
    }

    pub fn update_as(&self, db: &Connection, id: &str, input: &Map<String, Value>, caller: &Caller) -> Outcome<Value> {
        let row = live(db, id)?;
        let current = parse_job(&row)?;
        let name = match input.get("name") {
            None => current.name.clone(),
            some => parse_name(some)?,
        };
        let schedule = match input.get("schedule") {
            None => current.schedule.clone(),
            some => self.parse_schedule(some, false)?,
        };
        if matches!(schedule, JobSchedule::At { .. }) != current.is_at() {
            return Err(bad("A job cannot change between recurring and one-time."));
        }
        let action = match input.get("action") {
            None => current.action.clone(),
            some => self.parse_action(some)?,
        };
        if action["kind"] != current.action["kind"] {
            return Err(bad("A job cannot change the kind of its action."));
        }
        let agent_of = |a: &Value| a["agentId"].as_str().unwrap_or("").to_string();
        if action["kind"] == "agent" && action["chatMode"] == "keep" && agent_of(&action) != agent_of(&current.action) {
            return Err(bad("A job that keeps its chat cannot change agent: create a new job, or switch it to a fresh chat first."));
        }
        let project_id = match input.get("projectId") {
            None => current.project_id.clone(),
            some => project_of(some)?,
        };
        self.check_where(db, project_id.as_deref(), &action)?;
        // What this request starts, or rewrites, without the signature: judged
        // (PERMPOL-08), or it waits for the person.
        let started = if caller.signed { None } else { self.start_subject(db, input, Some(id))? };
        let judged = started.as_ref().and_then(|s| caller.allows(&s.action, s.project_id.as_deref()));
        let shadow = shadow_of(input.get("shadow"), current.shadow)?;
        // A switch-on, or the end of a trial, adds one to the jobs started without the person.
        let joins = !caller.signed
            && input.get("enabled").map_or(current.enabled, |v| *v == Value::Bool(true))
            && (!current.enabled || (current.shadow && !shadow));
        let over_limit = joins && started_by_agents(db, id)? >= AGENT_JOBS_ON_LIMIT;
        let revoke = caller.revoke || (started.is_some() && judged.is_none()) || over_limit;
        let action_changed = action != current.action || project_id != current.project_id;
        let (was_unsigned, was_off_by) = provenance_of(db, id)?;
        let unjudged = || if action_changed { Some(UNJUDGED_START.to_string()) } else { was_unsigned.clone() };
        let unsigned_start = if caller.signed {
            if action_changed || self.switches_on(db, id, input)? { None } else { was_unsigned.clone() }
        } else {
            match judged.filter(|_| !revoke) {
                Some(verdict) => Some(verdict.record.clone()),
                None => started.as_ref().and_then(|s| caller.record_for(&s.action, s.project_id.as_deref())).map(str::to_string).or_else(unjudged),
            }
        };
        let enabled = match input.get("enabled") {
            _ if revoke => false,
            None => current.enabled,
            Some(value) => value.as_bool().ok_or_else(|| bad("enabled must be true or false."))?,
        };
        let policy = match input.get("policy") {
            None => current.policy.clone(),
            some => policy_of(some)?,
        };
        let at = self.host.now_ms();
        let local = || self.host.device_zone();
        let stored_before = stringify(&current.schedule_value);
        let stored_schedule = if input.contains_key("schedule") { schedule_text(&schedule) } else { stored_before.clone() };
        let schedule_changed = stored_schedule != stored_before;
        let re_enabled = enabled && !current.enabled;
        // A one-time job turned on (or moved) while its instant is gone would never run.
        if enabled && matches!(schedule, JobSchedule::At { .. }) && (schedule_changed || re_enabled) {
            self.parse_schedule(Some(&serde_json::to_value(&schedule).unwrap_or(Value::Null)), true)?;
        }
        let mut next = row.next_run_at.clone();
        let mut next_zone = row.next_run_zone.clone();
        if enabled && (schedule_changed || re_enabled || next.as_deref().is_none_or(str::is_empty)) {
            next = first_occurrence(&schedule, at, &local)?.map(iso).transpose()?;
            next_zone = next.as_ref().and_then(|_| zone_used_by(&schedule, &local));
        }
        if revoke {
            (next, next_zone) = (None, None);
        }
        let deliver = match input.get("deliver") {
            None => row.deliver_json.clone(),
            some => deliver_of(some)?,
        };
        // Only runs that finish after the delivery was added or changed are sent.
        let deliver_since = match &deliver {
            Some(d) if !d.is_empty() && deliver == row.deliver_json => row.deliver_since.clone(),
            Some(d) if !d.is_empty() => Some(iso(at)?),
            _ => None,
        };
        let awaiting_owner = if revoke { 1 } else if enabled { 0 } else { row.awaiting_owner };
        // Who switched it off, kept until it is on again. A rewrite or a pause by
        // an agent does not take the person's.
        let author = caller.author_of();
        let asked_off = input.get("enabled") == Some(&Value::Bool(false));
        let switched_off_by = match enabled {
            true => None,
            false if asked_off && (author == PERSON_AUTHOR || current.enabled) => Some(author),
            false => was_off_by,
        };
        // Leaving shadow is a declared handover: a named actor and a reason.
        let handover = current.shadow && !shadow;
        let (mut actor, mut reason) = (String::new(), String::new());
        if handover {
            actor = input.get("handoverBy").map_or("user".into(), text_of);
            if !HANDOVER_ACTORS.contains(&actor.as_str()) {
                return Err(refused(403, format!("Only {} can take a job out of shadow mode.", HANDOVER_ACTORS.join(" or "))));
            }
            reason = input.get("handoverReason").and_then(Value::as_str).map(|r| js_head(js_trim(r), 500).to_string()).unwrap_or_default();
            if reason.is_empty() {
                return Err(refused(409, "Taking a job out of shadow mode needs a handoverReason."));
            }
        }
        store::run(
            db,
            "UPDATE scheduled_jobs SET name=?, project_id=?, schedule_json=?, action_json=?, deliver_json=?, deliver_since=?, policy_json=?, enabled=?, awaiting_owner=?, next_run_at=?, next_run_zone=?, updated_at=?, shadow=?, unsigned_start=?, switched_off_by=? WHERE id=?",
            params![
                name, project_id, stored_schedule, stringify(&action), deliver, deliver_since, stringify(&policy),
                i64::from(enabled), awaiting_owner, next, next_zone, iso(at)?, i64::from(shadow), unsigned_start, switched_off_by, id
            ],
        )?;
        if handover {
            store::run(db, "INSERT INTO scheduled_job_handovers (job_id, at, actor, reason) VALUES (?, ?, ?, ?)", params![id, iso(at)?, actor, reason])?;
        }
        if current.enabled && !enabled {
            self.hooks.turned_off(db, &current);
        }
        // A round already going, or waiting to be tried again, belongs to what
        // the job was before this rewrite.
        if !caller.signed && (action_changed || deliver != row.deliver_json) {
            self.engine.cancel_open_runs(db, id, "The job was rewritten without the person's signature.")?;
        }
        if revoke && !over_limit {
            self.hooks.paused_by_agent(id, &name);
        }
        if over_limit || (joins && enabled && started_by_agents(db, "")? >= AGENT_JOBS_ON_LIMIT) {
            self.hooks.agent_limit_reached(AGENT_JOBS_ON_LIMIT);
        }
        let view = self.view_of(db, id)?;
        self.hooks.changed();
        Ok(view)
    }

    /// Jobs the person did not sign and has not switched off, on or waiting for
    /// them: the ones a new judgement may move.
    pub fn open_to_rejudgement(&self, db: &Connection) -> Outcome<Vec<Job>> {
        let sql = "SELECT * FROM scheduled_jobs WHERE deleted_at IS NULL AND shadow = 0 AND unsigned_start IS NOT NULL AND (enabled = 1 OR awaiting_owner = 1)";
        let mut jobs = Vec::new();
        for row in all(db, sql, [], JobRow::read)? {
            if !self.switched_off_by_person(db, &row.id)? {
                jobs.push(parse_job(&row)?);
            }
        }
        Ok(jobs)
    }

    /// The content of a job changed by itself, with no request: the new judgement
    /// lets it start, or it waits for the person.
    pub fn apply_rejudgement(&self, db: &Connection, id: &str, verdict: StartVerdict) -> Outcome<()> {
        let current = parse_job(&live(db, id)?)?;
        let record = verdict.record.clone();
        let allowed = verdict.verdict == Verdict::Allow;
        if allowed && !current.enabled {
            let caller = Caller { signed: false, author: None, start: Some(verdict), revoke: false };
            let on = Map::from_iter([("enabled".to_string(), Value::Bool(true))]);
            // A one-time job whose instant is gone cannot be switched on; the limit may keep one off.
            if self.update_as(db, id, &on, &caller).is_ok_and(|view| view["enabled"] == true) {
                return Ok(());
            }
        } else if !allowed {
            store::run(db, "UPDATE scheduled_jobs SET enabled = 0, awaiting_owner = 1, next_run_at = NULL, next_run_zone = NULL WHERE id = ?", [id])?;
            if current.enabled {
                self.hooks.paused_by_agent(id, &current.name);
            }
        }
        store::run(db, "UPDATE scheduled_jobs SET unsigned_start = ? WHERE id = ?", params![record, id])?;
        self.hooks.changed();
        Ok(())
    }

    /// Deleting stops the run in flight and keeps the history.
    pub fn remove(&self, db: &Connection, id: &str) -> Outcome<()> {
        let current = parse_job(&live(db, id)?)?;
        let at = iso(self.host.now_ms())?;
        store::run(db, "UPDATE scheduled_jobs SET enabled = 0, deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL", params![at, at, id])?;
        self.engine.cancel_open_runs(db, id, "The job was deleted.")?;
        self.hooks.turned_off(db, &current);
        self.hooks.changed();
        Ok(())
    }

    pub fn run_now(&self, db: &Connection, id: &str) -> Outcome<Value> {
        self.run_now_as(db, id, &Caller::default())
    }

    pub fn run_now_as(&self, db: &Connection, id: &str, caller: &Caller) -> Outcome<Value> {
        if live(db, id)?.awaiting_owner != 0 {
            return Err(refused(409, "This job was created without the person's signature and waits for the owner to turn it on."));
        }
        if live(db, id)?.shadow != 0 {
            return Err(refused(409, "This job is in shadow mode: it only records what it would run."));
        }
        // A second round beside a stopped one would run again the steps already done (AUTO-02).
        if has_open_workflow_round(db, id)? {
            return Err(refused(409, "A round of this workflow is still open: answer it or wait for it to end."));
        }
        // Running a job that is off starts it for one run: the person's own, or
        // judged like a switch-on (PERMPOL-08).
        let on = Map::from_iter([("enabled".to_string(), Value::Bool(true))]);
        if let Some(started) = self.start_subject(db, &on, Some(id))? {
            let judged = caller.allows(&started.action, started.project_id.as_deref());
            if !caller.signed && judged.is_none() {
                return Err(refused(403, "This job is off and the permission policy does not let it run without the person."));
            }
            store::run(db, "UPDATE scheduled_jobs SET unsigned_start = ? WHERE id = ?", params![judged.map(|v| v.record.clone()), id])?;
        }
        let run = self.engine.run_now(db, id)?.ok_or_else(|| refused(409, "The run could not be created."))?;
        let row = run_row(db, &run.id)?.ok_or_else(|| refused(409, "The run could not be created."))?;
        let view = run_view(db, &row)?;
        self.hooks.changed();
        Ok(view)
    }

    /// Yes or «not now» to the step a workflow run is stopped on.
    pub fn answer_step(&self, db: &Connection, id: &str, run_id: &str, approve: bool, step: usize) -> Outcome<Value> {
        live(db, id)?;
        if !self.engine.answer_step(db, id, run_id, approve, step)? {
            return Err(refused(409, "That step is not waiting any more. Reload the job and look again."));
        }
        let view = self.view_of(db, id)?;
        self.hooks.changed();
        Ok(view)
    }

    /// The instant a postponed occurrence moves to, or why it cannot.
    fn postponed_to(&self, db: &Connection, id: &str, input: &Map<String, Value>) -> Outcome<(Job, i64)> {
        let row = live(db, id)?;
        let job = parse_job(&row)?;
        let next_run = job.next_run_at.filter(|_| job.enabled);
        let Some(next_run) = next_run else { return Err(refused(409, "Only a job that is waiting for its next occurrence can be postponed.")) };
        let at = self.host.now_ms();
        let minutes = input.get("minutes").and_then(Value::as_f64).filter(|m| m.is_finite() && *m > 0.0);
        let until = match (minutes, input.get("until").and_then(Value::as_str).and_then(|u| parse_date(u, &self.host.device_zone()))) {
            (Some(minutes), _) => (next_run as f64 + minutes * 60_000.0) as i64,
            (None, Some(until)) => until,
            (None, None) => return Err(bad("Say `minutes` or `until`.")),
        };
        if until <= at {
            return Err(bad("The new time is in the past."));
        }
        if until <= next_run {
            return Err(bad("A postponed occurrence moves later, not earlier."));
        }
        let local = || self.host.device_zone();
        if !job.is_at() && next_occurrence(&job.schedule, next_run, &local)?.is_some_and(|following| until > following) {
            return Err(bad("An occurrence cannot be postponed past the one after it."));
        }
        Ok((job, until))
    }

    /// What postponing changes in the schedule: the instant of a one-time job,
    /// which is a change of the job; `None` for a recurring one.
    pub fn postponement(&self, db: &Connection, id: &str, input: &Map<String, Value>) -> Outcome<Option<Map<String, Value>>> {
        let (job, until) = self.postponed_to(db, id, input)?;
        if !job.is_at() {
            return Ok(None);
        }
        let schedule = serde_json::to_value(JobSchedule::At { at: iso(until)? }).unwrap_or(Value::Null);
        Ok(Some(Map::from_iter([("schedule".to_string(), schedule)])))
    }

    /// Moves the NEXT occurrence only, never past the one after it.
    pub fn postpone(&self, db: &Connection, id: &str, input: &Map<String, Value>) -> Outcome<Value> {
        let (job, until) = self.postponed_to(db, id, input)?;
        let at = self.host.now_ms();
        let local = || self.host.device_zone();
        let (schedule, text) = match &job.schedule {
            JobSchedule::At { .. } => {
                let moved = JobSchedule::At { at: iso(until)? };
                let text = schedule_text(&moved);
                (moved, text)
            }
            other => (other.clone(), stringify(&job.schedule_value)),
        };
        store::run(
            db,
            "UPDATE scheduled_jobs SET next_run_at = ?, next_run_zone = ?, schedule_json = ?, updated_at = ? WHERE id = ?",
            params![iso(until)?, zone_used_by(&schedule, &local), text, iso(at)?, id],
        )?;
        let view = self.view_of(db, id)?;
        self.hooks.changed();
        Ok(view)
    }
}

/// A job with this id lives in Topics: not deleted and not on trial (R33).
pub fn owned_by_topics(db: &Connection, id: &str) -> Result<bool, Fail> {
    exists(db, "SELECT 1 FROM scheduled_jobs WHERE id = ? AND deleted_at IS NULL AND shadow = 0", [id])
}

/// The Topics copy is switched on for real: only then does an old route refuse a second engine (AUTO-06).
pub fn running_in_topics(db: &Connection, id: &str) -> Result<bool, Fail> {
    exists(db, "SELECT 1 FROM scheduled_jobs WHERE id = ? AND deleted_at IS NULL AND shadow = 0 AND enabled = 1", [id])
}

pub fn owned_by_topics_message(id: &str) -> String {
    format!("Job {id} runs in Topics: manage it at /api/scheduled-jobs/{}.", encode_uri_component(id))
}

fn encode_uri_component(text: &str) -> String {
    text.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { char::from(b).to_string() } else { format!("%{b:02X}") }).collect()
}

/// Nobody judged it: neither server starts it as approved.
const UNJUDGED_START: &str = "{}";
