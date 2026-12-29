//! The `workflow` action (`server/schedule/workflow.ts`): steps one after the
//! other, each an agent turn or a command, and a step may stop for the person's
//! ok before it starts.
//!
//! One occurrence is still ONE run. `workflow_json` holds the run's own copy of
//! the steps; `action_json` holds the step in flight, so the command and agent
//! actions launch, watch and close it as they do their own runs. While no step
//! is in flight `action_json` is the workflow itself and neither looks at it.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_core::js::stringify;
use topics_server_core::rusqlite::{params, Connection};

use crate::schedule::agent::normalize_agent_action;
use crate::schedule::api::ScheduleError;
use crate::schedule::command::normalize_command_action;
use crate::schedule::engine::{Executor, StartResult};
use crate::schedule::ports::ScheduleHost;
use crate::schedule::store::{self, all, one, run_row, Fail, Job, RunRow};
use crate::schedule::time::{iso, js_head, js_tail, js_trim};

pub const WORKFLOW_MAX_STEPS: usize = 12;
pub const WORKFLOW_NOTE_MAX: usize = 500;
const TITLE_MAX: usize = 120;
const IDLE: &str = r#"{"kind":"workflow"}"#;

pub fn normalize_workflow_action(input: &Value, known_agents: Option<&[String]>) -> Result<Value, ScheduleError> {
    let fail = |m: &str| Err(ScheduleError(m.into()));
    let Some(raw) = input["steps"].as_array().filter(|a| !a.is_empty()) else { return fail("A workflow needs at least one step.") };
    if raw.len() > WORKFLOW_MAX_STEPS {
        return Err(ScheduleError(format!("A workflow has at most {WORKFLOW_MAX_STEPS} steps.")));
    }
    let mut steps = Vec::with_capacity(raw.len());
    for step in raw {
        let title = step["title"].as_str().map(js_trim).unwrap_or("");
        if title.is_empty() {
            return fail("Every step needs a title.");
        }
        let action = match step["action"]["kind"].as_str() {
            Some("command") => normalize_command_action(&step["action"])?,
            // A step is one turn: it never keeps a chat across rounds.
            Some("agent") => {
                let mut action = normalize_agent_action(&step["action"], known_agents)?;
                action["chatMode"] = json!("fresh");
                action
            }
            _ => return fail("A step runs an agent or a command."),
        };
        steps.push(json!({ "title": js_head(title, TITLE_MAX), "ask": step["ask"] == true, "action": action }));
    }
    Ok(json!({ "kind": "workflow", "steps": steps }))
}

pub fn state_of(text: Option<&str>) -> Option<Value> {
    text.filter(|t| !t.is_empty()).and_then(|t| serde_json::from_str(t).ok())
}

fn at_of(state: &Value) -> usize {
    state["at"].as_u64().unwrap_or(0) as usize
}

fn steps_of(state: &Value) -> usize {
    state["steps"].as_array().map_or(0, Vec::len)
}

/// The step the run is at.
pub fn current_step(state: &Value) -> Option<&Value> {
    state["steps"].get(at_of(state))
}

/// The occurrence key of the step in flight: two agent steps of one run are two turns.
pub fn step_key(occurrence_key: &str, at: usize) -> String {
    format!("{occurrence_key}#s{at}")
}

/// Whether a workflow job has a round open: running a step, or stopped on the person's ok.
pub fn has_open_workflow_round(db: &Connection, job_id: &str) -> Result<bool, Fail> {
    let found = one(db, "SELECT 1 FROM scheduled_job_runs WHERE job_id = ? AND status IN ('pending','starting','running') AND workflow_json IS NOT NULL LIMIT 1", [job_id], |r| r.get::<_, i64>(0))?;
    Ok(found.is_some())
}

/// A step of a run ended. `true`: the run goes on and stays open; `false`: it is
/// the run's own end, which the caller writes.
pub fn advance_workflow(db: &Connection, run_id: &str, status: &str, output: Option<&str>) -> Result<bool, Fail> {
    let Some(run) = run_row(db, run_id)?.filter(|r| ["pending", "starting", "running"].contains(&r.status.as_str())) else { return Ok(false) };
    let Some(mut state) = state_of(run.workflow_json.as_deref()) else { return Ok(false) };
    let at = at_of(&state);
    if at >= steps_of(&state) {
        return Ok(false);
    }
    let running = state["steps"][at]["state"] == "running";
    if running {
        state["steps"][at]["state"] = json!(if status == "ok" { "done" } else { "failed" });
        let note = output.map(js_trim).filter(|o| !o.is_empty()).map(|o| js_tail(o, WORKFLOW_NOTE_MAX));
        state["steps"][at]["note"] = json!(note);
    }
    let goes_on = running && status == "ok" && at + 1 < steps_of(&state);
    if goes_on {
        state["at"] = json!(at + 1);
    }
    let action = if goes_on { IDLE.to_string() } else { stringify(&state["steps"][at]["action"]) };
    store::run(
        db,
        "UPDATE scheduled_job_runs SET workflow_json = ?, action_json = ?, process_ref = CASE WHEN ? THEN NULL ELSE process_ref END WHERE id = ?",
        params![stringify(&state), action, goes_on, run_id],
    )?;
    Ok(goes_on)
}

pub struct WorkflowAction {
    pub host: Arc<dyn ScheduleHost>,
    pub command: Arc<dyn Executor>,
    pub agent: Option<Arc<dyn Executor>>,
}

impl WorkflowAction {
    fn inner(&self, kind: &str) -> Option<&Arc<dyn Executor>> {
        match kind {
            "command" => Some(&self.command),
            "agent" => self.agent.as_ref(),
            _ => None,
        }
    }

    fn save(db: &Connection, run_id: &str, state: &Value) -> Result<(), Fail> {
        store::run(db, "UPDATE scheduled_job_runs SET workflow_json = ? WHERE id = ?", params![stringify(state), run_id])?;
        Ok(())
    }

    /// Starts the step the run is at, or stops it there for the person.
    fn launch(&self, db: &Connection, job: &Job, run: &RunRow, mut state: Value, now: i64) -> Result<Option<String>, Fail> {
        let at = at_of(&state);
        let step = state["steps"][at].clone();
        if step["ask"] == true && step["approved"] != true {
            state["steps"][at]["state"] = json!("asking");
            store::run(db, "UPDATE scheduled_job_runs SET workflow_json = ?, action_json = ?, process_ref = NULL WHERE id = ?", params![stringify(&state), IDLE, run.id])?;
            return Ok(None);
        }
        let kind = step["action"]["kind"].as_str().unwrap_or("");
        let executor = self.inner(kind).ok_or_else(|| format!("No executor for a {kind} step."))?;
        state["steps"][at]["state"] = json!("running");
        let action = stringify(&step["action"]);
        // `started_at` is the step's: the command's time limit and the turn's cap count from it.
        let started = iso(now)?;
        store::run(
            db,
            "UPDATE scheduled_job_runs SET workflow_json = ?, action_json = ?, process_ref = NULL, started_at = ? WHERE id = ?",
            params![stringify(&state), action, started, run.id],
        )?;
        let step_job = Job { action: step["action"].clone(), ..job.clone() };
        let step_run = RunRow { action_json: Some(action), occurrence_key: step_key(&run.occurrence_key, at), started_at: Some(started), ..run.clone() };
        let result = executor.start(db, &step_job, &step_run, now)?;
        store::run(db, "UPDATE scheduled_job_runs SET process_ref = ? WHERE id = ?", params![result.process_ref, run.id])?;
        Ok(result.process_ref)
    }

    /// A step that could not start ends the run, with why.
    fn fail(&self, db: &Connection, run_id: &str, reason: &str) -> Result<(), Fail> {
        if let Some(mut state) = run_row(db, run_id)?.and_then(|r| state_of(r.workflow_json.as_deref())) {
            let at = at_of(&state);
            if at < steps_of(&state) {
                state["steps"][at]["state"] = json!("failed");
                Self::save(db, run_id, &state)?;
            }
        }
        store::run(
            db,
            "UPDATE scheduled_job_runs SET status = 'error', finished_at = ?, reason = ? WHERE id = ? AND status IN ('starting','running')",
            params![iso(self.host.now_ms())?, reason, run_id],
        )?;
        Ok(())
    }

    fn open(db: &Connection, run_id: &str) -> Result<Option<(Job, RunRow, Value)>, Fail> {
        let Some(run) = run_row(db, run_id)?.filter(|r| r.status == "running") else { return Ok(None) };
        let Some(state) = state_of(run.workflow_json.as_deref()) else { return Ok(None) };
        Ok(store::job(db, &run.job_id)?.map(|job| (job, run, state)))
    }

    fn go(&self, db: &Connection, run_id: &str, now: i64) -> Result<(), Fail> {
        let Some((job, run, state)) = Self::open(db, run_id)? else { return Ok(()) };
        match self.launch(db, &job, &run, state, now) {
            Ok(_) => Ok(()),
            Err(error) => self.fail(db, run_id, &error),
        }
    }
}

impl Executor for WorkflowAction {
    fn held(&self, job: &Job, now: i64) -> Option<String> {
        let step = job.action["steps"].as_array()?.iter().find(|s| s["action"]["kind"] == "agent")?;
        let step_job = Job { action: step["action"].clone(), ..job.clone() };
        self.agent.as_ref()?.held(&step_job, now)
    }

    fn start(&self, db: &Connection, job: &Job, run: &RunRow, now: i64) -> Result<StartResult, Fail> {
        let steps: Vec<Value> = job.action["steps"].as_array().into_iter().flatten().map(|step| {
            let mut step = step.clone();
            step["state"] = json!("todo");
            step["note"] = Value::Null;
            step
        }).collect();
        let state = json!({ "at": 0, "steps": steps });
        Self::save(db, &run.id, &state)?;
        let process_ref = self.launch(db, job, run, state, now)?;
        Ok(StartResult { ok: false, task_id: None, process_ref })
    }

    fn stop(&self, db: &Connection, job: &Job, run: &RunRow) -> Result<(), Fail> {
        let Some(action) = state_of(run.action_json.as_deref()) else { return Ok(()) };
        let Some(executor) = action["kind"].as_str().and_then(|kind| self.inner(kind)) else { return Ok(()) };
        executor.stop(db, &Job { action, ..job.clone() }, run)
    }

    fn sweep(&self, db: &Connection, now: i64) -> Result<(), Fail> {
        let rows = all(db, "SELECT * FROM scheduled_job_runs WHERE status = 'running' AND status IN ('pending', 'starting', 'running') AND workflow_json IS NOT NULL", [], RunRow::read)?;
        for row in rows {
            if state_of(row.workflow_json.as_deref()).is_some_and(|state| current_step(&state).is_some_and(|s| s["state"] == "todo")) {
                self.go(db, &row.id, now)?;
            }
        }
        Ok(())
    }

    /// The person's ok, or «not now», to the step a run is stopped on. `step` is
    /// the one they were shown: a run that moved on since is refused.
    fn answer(&self, db: &Connection, job_id: &str, run_id: &str, approve: bool, step: usize, now: i64) -> Result<bool, Fail> {
        let Some((_, run, mut state)) = Self::open(db, run_id)? else { return Ok(false) };
        let waiting = current_step(&state).is_some_and(|s| s["state"] == "asking");
        if run.job_id != job_id || !waiting || (approve && at_of(&state) != step) {
            return Ok(false);
        }
        if !approve {
            let changed = store::run(
                db,
                "UPDATE scheduled_job_runs SET status = 'cancelled', finished_at = ?, reason = 'You said no to this step.' WHERE id = ? AND status = 'running'",
                params![iso(now)?, run_id],
            )?;
            return Ok(changed == 1);
        }
        state["steps"][step]["approved"] = json!(true);
        state["steps"][step]["state"] = json!("todo");
        Self::save(db, run_id, &state)?;
        self.go(db, run_id, now)?;
        Ok(true)
    }
}
