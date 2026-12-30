//! The `agent` action (`agent-action.ts`): one turn of a chat per occurrence,
//! under the key `job:<jobId>:<occurrenceKey>`, so a second engine or a resend
//! lands as ONE row (R15). Transient faults retry after 5, 15 and 45 minutes.
//!
//! The engine only queues a [`Pump`]; the host runs each one off the database
//! lock with [`AgentAction::pump`] (Bun does the same with a promise chain).

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Mutex, MutexGuard};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use crate::schedule::api::{JobSchedule, ScheduleError};
use crate::schedule::chat_door::ChatDoor;
use crate::schedule::command::OUTPUT_TAIL_BYTES;
use crate::schedule::engine::{close_if_open, Closing, Executor, StartResult};
use crate::schedule::ports::TurnStream;
use crate::schedule::store::{self, all, one, Fail, Job, RunRow};
use crate::schedule::time::{js_len, js_tail, js_trim, parse_date};
use crate::schedule::workflow::{state_of, step_key};

const DRAIN_POLL_MS: u64 = 500;
const DRAIN_GRACE_MS: i64 = 20_000;
const RETRY_DELAYS_MS: [i64; 3] = [5 * 60_000, 15 * 60_000, 45 * 60_000];
const DEFAULT_TURN_LIMIT_MS: f64 = 3_600_000.0;
const PROMPT_MAX: usize = 20_000;

/// Put in front of every job's prompt. Read by the model.
pub const AGENT_JOB_RULES_BLOCK: &str = "This is an automated turn of a scheduled job. Nobody is watching this chat live: there is no one to answer a question in turn, and this turn's outcome is judged ONLY from the text you end with, never from a background task somebody would have to come back for.

- Done, with nothing more to say: end your reply with the line `NO_REPLY`.
- Not successful: the FIRST line of your reply is `AUTOMATION_FAILED`, followed by why.
- A question the job's owner has to answer: write it in plain words in your final text, you will not get an answer in this turn.
- Do not start background work you would expect a wake for (no open `run_in_background`, no open `wait_for_process`): finish within this turn.";

fn optional_name(value: Option<&Value>, field: &str) -> Result<Option<String>, ScheduleError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.is_empty() => Ok(None),
        Some(Value::String(s)) if !js_trim(s).is_empty() && js_len(s) <= 200 => Ok(Some(js_trim(s).to_string())),
        Some(_) => Err(ScheduleError(format!("{field} must be a non-empty string."))),
    }
}

/// What an `agent` job may say, checked at the API door (R15).
pub fn normalize_agent_action(input: &Value, known_agents: Option<&[String]>) -> Result<Value, ScheduleError> {
    let fail = |m: String| Err(ScheduleError(m));
    let prompt = input["prompt"].as_str().map(js_trim).unwrap_or("");
    if prompt.is_empty() {
        return fail("An agent job needs a prompt.".into());
    }
    if js_len(prompt) > PROMPT_MAX {
        return fail(format!("The prompt is too long (max {PROMPT_MAX} characters)."));
    }
    let chat_mode = match input.get("chatMode") {
        None | Some(Value::Null) => "fresh",
        Some(v) if v == "fresh" => "fresh",
        Some(v) if v == "keep" => "keep",
        Some(_) => return fail("chatMode must be fresh or keep.".into()),
    };
    let timeout = input.get("timeoutMs").filter(|v| !v.is_null());
    if timeout.is_some_and(|t| !t.as_f64().is_some_and(|t| t.is_finite() && t >= 60_000.0)) {
        return fail("timeoutMs must be at least one minute.".into());
    }
    let agent = optional_name(input.get("agentId"), "agentId")?;
    if let (Some(agent), Some(known)) = (&agent, known_agents) {
        if !known.contains(agent) {
            return fail(format!("Unknown agent \"{agent}\"."));
        }
    }
    let model = optional_name(input.get("model"), "model")?;
    let mut action = json!({ "kind": "agent", "prompt": prompt, "chatMode": chat_mode });
    if let Some(timeout) = timeout {
        action["timeoutMs"] = timeout.clone();
    }
    if let Some(agent) = agent {
        action["agentId"] = json!(agent);
    }
    if let Some(model) = model {
        action["model"] = json!(model);
    }
    Ok(action)
}

pub fn client_message_id(job_id: &str, occurrence_key: &str) -> String {
    format!("job:{job_id}:{occurrence_key}")
}

/// Every attempt is its own turn.
fn attempt_key(base: &str, attempt: usize) -> String {
    if attempt == 0 {
        base.to_string()
    } else {
        format!("{base}:retry{attempt}")
    }
}

/// How long a turn the chat route turned away as busy waits before it is sent
/// again (`BUSY_RETRY_MS` of `lib/unref-sleep.ts`).
const BUSY_RETRY_MS: i64 = 30_000;

#[derive(Default, Clone, Copy)]
struct Attempt {
    attempt: usize,
    retry_at: i64,
    turn_started_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct Pump {
    pub session_key: String,
    pub run_id: String,
    pub job_id: String,
}

/// The database of the server: a short access at a time.
pub trait Store: Send + Sync {
    fn with(&self, work: &mut dyn FnMut(&Connection) -> Result<(), Fail>) -> Result<(), Fail>;
}

fn read<T>(store: &dyn Store, mut work: impl FnMut(&Connection) -> Result<T, Fail>) -> Result<T, Fail> {
    let mut out = None;
    store.with(&mut |db| {
        out = Some(work(db)?);
        Ok(())
    })?;
    out.ok_or_else(|| "database not reached".to_string())
}

pub struct AgentAction {
    pub door: ChatDoor,
    pub on_closed: Box<dyn Fn() + Send + Sync>,
    /// The provider a job's chat answers with, to pick which brakes apply.
    pub provider: Box<dyn Fn() -> String + Send + Sync>,
    pub project_paused: Box<dyn Fn(&Job) -> bool + Send + Sync>,
    attempts: Mutex<HashMap<String, Attempt>>,
    queue: Mutex<VecDeque<Pump>>,
    /// One send per chat at a time.
    busy: Mutex<HashSet<String>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// `providerHoldKey` of `shared/provider-hold.ts`.
fn hold_key(provider: &str) -> Option<&'static str> {
    match provider {
        "codex" => Some("codex"),
        "topics" | "claude-code" | "claude-code-team" | "jcode" => Some("claude"),
        _ => None,
    }
}

enum Sent {
    Sent,
    Busy,
    Failed,
    Limit,
}

fn limit_of(job: &Job) -> f64 {
    job.action["timeoutMs"].as_f64().unwrap_or(DEFAULT_TURN_LIMIT_MS)
}

fn over_limit_reason(limit: f64) -> String {
    format!("The turn ran past its limit of {} minutes and was stopped.", (limit / 60_000.0 + 0.5).floor())
}

impl AgentAction {
    pub fn new(door: ChatDoor) -> Self {
        Self {
            door,
            on_closed: Box::new(|| {}),
            provider: Box::new(|| "claude-code".into()),
            project_paused: Box::new(|_| false),
            attempts: Default::default(),
            queue: Default::default(),
            busy: Default::default(),
        }
    }

    /// The pumps the engine queued since the last call.
    pub fn take_pumps(&self) -> Vec<Pump> {
        lock(&self.queue).drain(..).collect()
    }

    /// The chat of a job's last agent run, whatever that run's status.
    fn last_chat(db: &Connection, job_id: &str) -> Result<Option<String>, Fail> {
        one(db, "SELECT process_ref FROM scheduled_job_runs WHERE job_id = ? AND process_ref IS NOT NULL ORDER BY created_at DESC LIMIT 1", [job_id], |r| r.get(0))
    }

    /// R20: a job turned off or deleted archives its last chat.
    pub fn turned_off(&self, db: &Connection, job: &Job) -> Result<(), Fail> {
        if job.kind() == "agent" {
            if let Some(session) = Self::last_chat(db, &job.id)? {
                self.door.runtime.archive_chat(&session);
            }
        }
        Ok(())
    }

    fn close_run(&self, store: &dyn Store, run_id: &str, status: &str, reason: &str) -> Result<(), Fail> {
        let now = self.door.host.now_ms();
        if read(store, |db| close_if_open(db, run_id, status, Some(reason), Closing::default(), now))? {
            (self.on_closed)();
        }
        lock(&self.attempts).remove(run_id);
        Ok(())
    }

    /// R19: waits and sends again, never past the job's next round; the error is written only when the delays run out.
    fn retry_or_close(&self, store: &dyn Store, run_id: &str, job: &Job, why: &str) -> Result<(), Fail> {
        let state = lock(&self.attempts).get(run_id).copied().unwrap_or_default();
        let retry_at = RETRY_DELAYS_MS.get(state.attempt).map(|d| self.door.host.now_ms() + d);
        match retry_at {
            Some(retry_at) if job.next_run_at.is_none_or(|next| retry_at < next) => {
                lock(&self.attempts).insert(run_id.into(), Attempt { attempt: state.attempt + 1, retry_at, turn_started_at: None });
                Ok(())
            }
            _ => self.close_run(store, run_id, "error", why),
        }
    }

    /// The stream has to be read to its end or the turn never closes.
    fn drain(&self, store: &dyn Store, session: &str, mut stream: Box<dyn TurnStream>, deadline: f64) -> Result<Sent, Fail> {
        let mut free_since: Option<i64> = None;
        loop {
            if self.door.host.now_ms() as f64 >= deadline {
                self.door.runtime.abort(session);
                return Ok(Sent::Limit);
            }
            if stream.read(DRAIN_POLL_MS) {
                return Ok(Sent::Sent);
            }
            if read(store, |db| self.door.turn_open(db, session))? {
                free_since = None;
                continue;
            }
            let since = *free_since.get_or_insert_with(|| self.door.host.now_ms());
            if self.door.host.now_ms() - since >= DRAIN_GRACE_MS {
                return Ok(Sent::Sent);
            }
        }
    }

    fn send_turn(&self, store: &dyn Store, session: &str, key: &str, job: &Job, run_id: &str, deadline: f64) -> Result<Sent, Fail> {
        let prompt = job.action["prompt"].as_str().unwrap_or("");
        let mut body = json!({
            "sessionKey": session,
            "messages": [{ "role": "user", "content": format!("{AGENT_JOB_RULES_BLOCK}\n\n{prompt}") }],
            "clientMessageId": key,
        });
        if let Some(model) = job.action["model"].as_str().filter(|m| !m.is_empty()) {
            body["model"] = json!(model);
        }
        body["scheduledJob"] = json!({ "jobId": job.id, "runId": run_id });
        let reply = match self.door.runtime.post(&body, &json!({ "party": { "kind": "automation", "id": job.id, "name": job.name } })) {
            Ok(reply) => reply,
            Err(error) => {
                self.door.host.warn(&format!("[schedule:agent] send failed: {error}"));
                return Ok(Sent::Failed);
            }
        };
        if reply.status == 409 {
            return Ok(match reply.code.as_deref() {
                // Already stored under this key: the turn exists, read on.
                Some("duplicate_message") => Sent::Sent,
                Some("stream_in_flight") => Sent::Busy,
                _ => Sent::Failed,
            });
        }
        if !(200..300).contains(&reply.status) {
            return Ok(Sent::Failed);
        }
        match reply.stream {
            Some(stream) => self.drain(store, session, stream, deadline),
            None => Ok(Sent::Sent),
        }
    }

    /// `AUTOMATION_FAILED` on the first line closes in error, everything else `ok` (R17).
    fn finalize(&self, store: &dyn Store, run_id: &str, job: &Job, session: &str, text: &str) -> Result<(), Fail> {
        let trimmed = js_trim(text);
        let failed = trimmed.starts_with("AUTOMATION_FAILED");
        let first_line = trimmed.split('\n').next().unwrap_or("");
        let now = self.door.host.now_ms();
        let closed = read(store, |db| {
            let extra = Closing { stdout_tail: Some(js_tail(text, OUTPUT_TAIL_BYTES)), ..Default::default() };
            close_if_open(db, run_id, if failed { "error" } else { "ok" }, failed.then_some(first_line), extra, now)
        })?;
        if !closed {
            return Ok(());
        }
        lock(&self.attempts).remove(run_id);
        (self.on_closed)();
        // R20: an `at` job that succeeded with no open question needs no chat.
        if !failed && matches!(job.schedule, JobSchedule::At { .. }) && !read(store, |db| Ok(self.door.runtime.has_open_question(db, session)))? {
            self.door.runtime.archive_chat(session);
        }
        Ok(())
    }

    fn step(&self, store: &dyn Store, pump: &Pump) -> Result<(), Fail> {
        let session = pump.session_key.as_str();
        let mut found = read(store, |db| Ok((store::job(db, &pump.job_id)?, store::run_row(db, &pump.run_id)?)))?;
        // A retry sends what the round started with, not what the job says now.
        if let (Some(job), Some(run)) = (found.0.as_mut(), found.1.as_ref()) {
            if let Some(action) = run.action_json.as_deref().and_then(|text| serde_json::from_str(text).ok()) {
                job.action = action;
            }
        }
        let (Some(job), Some(run)) = found else { return Ok(()) };
        if job.kind() != "agent" {
            return Ok(());
        }
        let now = self.door.host.now_ms();
        let mut state = *lock(&self.attempts).entry(run.id.clone()).or_default();
        if state.retry_at > now {
            return Ok(());
        }
        let occurrence = match state_of(run.workflow_json.as_deref()) {
            Some(flow) => step_key(&run.occurrence_key, flow["at"].as_u64().unwrap_or(0) as usize),
            None => run.occurrence_key.clone(),
        };
        let key = attempt_key(&client_message_id(&job.id, &occurrence), state.attempt);
        let limit = limit_of(&job);
        let started = run.started_at.as_deref().and_then(|s| parse_date(s, "UTC"));
        let started_at = *state.turn_started_at.get_or_insert(started.unwrap_or(now));
        lock(&self.attempts).insert(run.id.clone(), state);
        let already = read(store, |db| self.door.sent(db, session, &key))?;
        if already && (now - started_at) as f64 >= limit && read(store, |db| self.door.turn_open(db, session))? {
            self.door.runtime.abort(session);
            return self.close_run(store, &run.id, "timeout", &over_limit_reason(limit));
        }
        if !already {
            // The machine ceiling first: the job's time limit counts from when its turn may start.
            if !self.door.runtime.take_place(session) {
                return Ok(());
            }
            state.turn_started_at = Some(now);
            lock(&self.attempts).insert(run.id.clone(), state);
            match self.send_turn(store, session, &key, &job, &run.id, now as f64 + limit)? {
                // Not a fault: a later round tries again, no sooner than the busy wait.
                Sent::Busy => {
                    state.retry_at = self.door.host.now_ms() + BUSY_RETRY_MS;
                    lock(&self.attempts).insert(run.id.clone(), state);
                    return Ok(());
                }
                Sent::Failed => return self.retry_or_close(store, &run.id, &job, "The turn could not be sent."),
                Sent::Limit => return self.close_run(store, &run.id, "timeout", &over_limit_reason(limit)),
                Sent::Sent => {}
            }
        }
        if read(store, |db| self.door.turn_open(db, session))? {
            return Ok(());
        }
        match read(store, |db| self.door.final_text(db, session, &key))? {
            None => Ok(()),
            Some(Some(text)) => self.finalize(store, &run.id, &job, session, &text),
            Some(None) => {
                let why = "The turn ended without a recorded outcome.";
                // Only an outage's cut is transient.
                if read(store, |db| self.door.was_cut(db, session, &key))? {
                    self.retry_or_close(store, &run.id, &job, why)
                } else {
                    self.close_run(store, &run.id, "error", why)
                }
            }
        }
    }

    /// Runs one queued step; a pump for a chat already being pumped is dropped
    /// (the next sweep queues it again).
    pub fn pump(&self, store: &dyn Store, pump: &Pump) {
        if !lock(&self.busy).insert(pump.session_key.clone()) {
            return;
        }
        if let Err(error) = self.step(store, pump) {
            self.door.host.warn(&format!("[schedule:agent] pump failed: {error}"));
        }
        lock(&self.busy).remove(&pump.session_key);
    }
}

impl Executor for AgentAction {
    fn held(&self, job: &Job, _now: i64) -> Option<String> {
        if (self.project_paused)(job) {
            return Some("The job's project is paused.".into());
        }
        let key = hold_key(&(self.provider)())?;
        let window = self.door.runtime.brake_window(key)?;
        Some(format!("The {key} budget is held back ({window})."))
    }

    fn start(&self, db: &Connection, job: &Job, run: &RunRow, _now: i64) -> Result<StartResult, Fail> {
        let kept = if job.action["chatMode"] == "keep" { Self::last_chat(db, &job.id)? } else { None };
        // A kept chat may be looser than the judgement a rewrite got: that turn opens one of its own.
        let session = match kept.filter(|session| !self.door.runtime.too_loose(db, &job.id, session)) {
            Some(session) => session,
            None => {
                let session = self.door.runtime.create_chat(&job.name, job.project_id.as_deref(), job.action["agentId"].as_str().filter(|a| !a.is_empty()))?;
                self.door.runtime.pin_chat(db, &job.id, &session)?;
                session
            }
        };
        lock(&self.queue).push_back(Pump { session_key: session.clone(), run_id: run.id.clone(), job_id: job.id.clone() });
        Ok(StartResult { ok: false, task_id: None, process_ref: Some(session) })
    }

    fn sweep(&self, db: &Connection, _now: i64) -> Result<(), Fail> {
        let open = all(db, "SELECT r.* FROM scheduled_job_runs r JOIN scheduled_jobs j ON j.id = r.job_id WHERE r.status = 'running' AND r.status IN ('pending', 'starting', 'running') AND COALESCE(json_extract(r.action_json, '$.kind'), json_extract(j.action_json, '$.kind')) = 'agent'", [], RunRow::read)?;
        let mut queue = lock(&self.queue);
        for run in open {
            if let Some(session) = run.process_ref.filter(|s| !s.is_empty()) {
                if !queue.iter().any(|p| p.run_id == run.id) {
                    queue.push_back(Pump { session_key: session, run_id: run.id, job_id: run.job_id });
                }
            }
        }
        Ok(())
    }
}
