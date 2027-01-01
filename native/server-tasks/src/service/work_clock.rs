//! The clock of a card (`server/services/tasks/work-clock.ts`): how long its
//! agent worked, true while it works.
//!
//! One stretch is open at a time (`work_since`). It is booked into `agent_ms`
//! as it goes: `agent_ms + (now - work_since)` is right at any moment, and a
//! turn that dies loses at most a minute. Booking touches neither `updated_at`
//! nor the feed, unless the stretch is thrown away: then every window still
//! counts from its start, and the card is handed back to be sent.

use std::collections::HashMap;

use serde_json::{json, Value};
use topics_server_core::js;

use crate::api::{Result, Task, TaskService};
use crate::pure::task_countdown::{estimate_basis, HISTORY_CAP};
use crate::pure::work_measure::estimate_plan;
use crate::service::core::{id_param, int, ms_of, one, rows, run, text, truthy_text, Row};
use crate::service::mapping::task_by_id;

/// The open stretch is booked this often: what a crash can lose.
pub(crate) const WORK_BOOK_EVERY_MS: i64 = 60_000;
/// A stretch nobody booked for this long was not work: the machine slept, or the server was gone.
pub(crate) const WORK_GAP_MS: i64 = 5 * 60_000;

fn clock_row(svc: &TaskService, task_id: &str) -> Result<Option<Row>> {
    Ok(one(
        svc.db,
        "SELECT id, project_id, agent_ms, agent_tokens, work_since, work_held_at, \
         estimate_first_ms, estimate_revise_at_ms, estimate_revised_ms FROM tasks WHERE id = ?",
        &[&task_id],
    )?)
}

fn mark(svc: &TaskService, task_id: &str, at: &str, kind: &str, worked_ms: i64, reason: &str, estimate_ms: Option<i64>) -> Result<()> {
    run(
        svc.db,
        "INSERT INTO task_work_marks (task_id, at, kind, worked_ms, estimate_ms, reason) VALUES (?, ?, ?, ?, ?, ?)",
        &[&task_id, &at, &kind, &worked_ms, &estimate_ms, &reason],
    )?;
    Ok(())
}

struct Booked {
    worked: i64,
    /// The stretch was too old to count.
    dropped: bool,
}

/// Books the open stretch up to `at`; the clock then runs from `next` (`None` = stopped).
fn book(svc: &TaskService, row: &Row, at: &str, next: Option<&str>, went_on: bool) -> Result<Booked> {
    let id = text(row, "id").unwrap_or_default();
    let before = int(row, "agent_ms").unwrap_or(0);
    let stretch = truthy_text(row, "work_since").map_or(0, |since| (ms_of(at).unwrap_or(0) - ms_of(&since).unwrap_or(0)).max(0));
    let worked = before + if went_on || stretch <= WORK_GAP_MS { stretch } else { 0 };
    run(svc.db, "UPDATE tasks SET agent_ms = ?, work_since = ? WHERE id = ?", &[&worked, &next, &id])?;
    if let Some(due) = int(row, "estimate_revise_at_ms") {
        if before < due && worked >= due {
            mark(svc, &id, at, "revision", worked, "still-running", int(row, "estimate_revised_ms"))?;
        }
    }
    Ok(Booked { worked, dropped: worked - before < stretch })
}

/// The estimate a card leaves with, from the closed cards of its project as they
/// are now. Only at its first start: it is not made up afterwards.
fn write_estimate(svc: &TaskService, row: &Row, at: &str) -> Result<()> {
    if int(row, "estimate_first_ms").is_some() || int(row, "agent_ms").unwrap_or(0) > 0 || int(row, "agent_tokens").unwrap_or(0) > 0 {
        return Ok(());
    }
    let id = text(row, "id").unwrap_or_default();
    let done = rows(
        svc.db,
        "SELECT agent_ms AS agentMs FROM tasks \
         WHERE project_id = ? AND archived = 0 AND status = 'done' AND agent_ms > 0 \
         ORDER BY completed_at IS NULL, completed_at DESC, kanban_order ASC LIMIT ?",
        &[&text(row, "project_id"), &(HISTORY_CAP as i64)],
    )?;
    let samples: Vec<f64> = done.iter().filter_map(|r| r.get("agentMs").and_then(Value::as_f64)).collect();
    let Some(basis) = estimate_basis(&samples) else { return Ok(()) };
    let plan = estimate_plan(&basis);
    let whole = |ms: f64| ms as i64;
    run(
        svc.db,
        "UPDATE tasks SET estimate_first_ms = ?, estimate_revise_at_ms = ?, estimate_revised_ms = ? WHERE id = ? AND estimate_first_ms IS NULL",
        &[&whole(plan.first_ms), &plan.revise_at_ms.map(whole), &plan.revised_ms.map(whole), &id],
    )?;
    mark(svc, &id, at, "estimate", 0, &format!("closed-cards:{}", basis.history_ms.len()), Some(whole(plan.first_ms)))
}

fn in_one<T>(svc: &TaskService, change: impl FnOnce() -> Result<T>) -> Result<T> {
    // A savepoint, so it also nests inside a caller's transaction.
    svc.db.execute_batch("SAVEPOINT work_clock")?;
    let done = change();
    if done.is_err() {
        svc.db.execute_batch("ROLLBACK TO work_clock")?;
    }
    svc.db.execute_batch("RELEASE work_clock")?;
    done
}

/// `reason`: `next-turn` (the default), `answered` or `load`. `None` = nothing a board has to redraw.
pub(crate) fn start_work(svc: &TaskService, task_id: &str, reason: Option<&str>) -> Result<Option<Task>> {
    let Some(row) = clock_row(svc, task_id)? else { return Ok(None) };
    in_one(svc, || {
        let at = svc.ports.now();
        // Already running (a turn reattached after a restart): the same stretch goes on.
        if truthy_text(&row, "work_since").is_some() {
            return Ok(if book(svc, &row, &at, Some(&at), false)?.dropped { Some(task_by_id(svc, task_id)?) } else { None });
        }
        let worked = int(&row, "agent_ms").unwrap_or(0);
        write_estimate(svc, &row, &at)?;
        run(svc.db, "UPDATE tasks SET work_since = ?, work_held_at = NULL, work_hold_reason = NULL WHERE id = ?", &[&at, &task_id])?;
        if worked > 0 || truthy_text(&row, "work_held_at").is_some() {
            mark(svc, task_id, &at, "resume", worked, reason.unwrap_or("next-turn"), None)?;
        }
        Ok(Some(task_by_id(svc, task_id)?))
    })
}

/// Moves the open stretch into `agent_ms`, at most once a minute. `went_on`: the
/// run is elsewhere and says it kept working.
pub(crate) fn book_work(svc: &TaskService, task_id: &str, went_on: bool) -> Result<Option<Task>> {
    let Some(row) = clock_row(svc, task_id)? else { return Ok(None) };
    let Some(since) = truthy_text(&row, "work_since") else { return Ok(None) };
    let at = svc.ports.now();
    if ms_of(&at).unwrap_or(0) - ms_of(&since).unwrap_or(0) < WORK_BOOK_EVERY_MS {
        return Ok(None);
    }
    in_one(svc, || Ok(if book(svc, &row, &at, Some(&at), went_on)?.dropped { Some(task_by_id(svc, task_id)?) } else { None }))
}

/// The run is open but waits: the clock stops until `start_work`.
pub(crate) fn hold_work(svc: &TaskService, task_id: &str, reason: &str) -> Result<Option<Task>> {
    let Some(row) = clock_row(svc, task_id)? else { return Ok(None) };
    if truthy_text(&row, "work_since").is_none() {
        return Ok(None);
    }
    in_one(svc, || {
        let at = svc.ports.now();
        let worked = book(svc, &row, &at, None, false)?.worked;
        run(svc.db, "UPDATE tasks SET work_held_at = ?, work_hold_reason = ? WHERE id = ?", &[&at, &reason, &task_id])?;
        mark(svc, task_id, &at, "hold", worked, reason, None)?;
        Ok(Some(task_by_id(svc, task_id)?))
    })
}

/// The turn or the run is over. `last_alive_at` (ms): the last sign of life of a
/// run whose end is only seen now.
pub(crate) fn stop_work(svc: &TaskService, task_id: &str, last_alive_at: Option<i64>) -> Result<Option<Task>> {
    let Some(row) = clock_row(svc, task_id)? else { return Ok(None) };
    let since = truthy_text(&row, "work_since");
    if since.is_none() && truthy_text(&row, "work_held_at").is_none() {
        return Ok(None);
    }
    in_one(svc, || {
        let at = svc.ports.now();
        let ended = match (last_alive_at, &since) {
            (Some(alive), Some(since)) => js::iso_time(ms_of(&at).unwrap_or(0).min(alive.max(ms_of(since).unwrap_or(0)))),
            _ => at,
        };
        book(svc, &row, &ended, None, last_alive_at.is_some())?;
        run(svc.db, "UPDATE tasks SET work_held_at = NULL, work_hold_reason = NULL WHERE id = ?", &[&task_id])?;
        Ok(Some(task_by_id(svc, task_id)?))
    })
}

/// `{ bookedMs, since, held }`; `None` when it is neither running nor held.
pub(crate) fn work_clock_of(svc: &TaskService, task_id: &str) -> Result<Option<Value>> {
    let Some(row) = clock_row(svc, task_id)? else { return Ok(None) };
    let since = truthy_text(&row, "work_since");
    let held = truthy_text(&row, "work_held_at").is_some();
    if since.is_none() && !held {
        return Ok(None);
    }
    Ok(Some(json!({ "bookedMs": int(&row, "agent_ms").unwrap_or(0), "since": since, "held": held })))
}

/// Stops every clock no run owns. A card in progress left on a question keeps its wait.
pub(crate) fn stop_forgotten_work(svc: &TaskService, running: &dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
    let found = rows(
        svc.db,
        "SELECT id FROM tasks WHERE (work_since IS NOT NULL OR work_held_at IS NOT NULL) \
         AND NOT (status = 'in_progress' AND (node_run_open = 1 OR COALESCE(work_hold_reason, '') IN ('question', 'permission')))",
        &[],
    )?;
    let mut stopped = Vec::new();
    for id in found.iter().filter_map(|r| text(r, "id")).filter(|id| !running(id)) {
        stopped.extend(stop_work(svc, &id, None)?);
    }
    Ok(stopped)
}

/// Where each card's work was taken up again after its agent had stopped
/// (`workCutsFor`). A wait inside a turn is not a cut: the turn never ended.
pub(super) fn work_cuts_for(svc: &TaskService, ids: &[String]) -> Result<HashMap<String, Vec<i64>>> {
    let found = rows(
        svc.db,
        "SELECT task_id, worked_ms FROM task_work_marks \
          WHERE task_id IN (SELECT value FROM json_each(?)) AND kind = 'resume' AND reason = 'next-turn' ORDER BY id",
        &[&id_param(ids)],
    )?;
    let mut out: HashMap<String, Vec<i64>> = HashMap::new();
    for r in &found {
        out.entry(text(r, "task_id").unwrap_or_default()).or_default().push(int(r, "worked_ms").unwrap_or(0));
    }
    Ok(out)
}

#[cfg(test)]
#[path = "work_clock_tests.rs"]
mod tests;
