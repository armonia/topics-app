//! `server/services/tasks/work-clock.ts`: how long the agent of a card worked,
//! true while it works. The only writer of `work_since`, `work_held_at`, the
//! estimate columns and `task_work_marks`.
//!
//! One stretch is open at a time (`work_since`). It is booked into `agent_ms` as
//! it goes, so `agent_ms + (now - work_since)` is right at any moment. Booking
//! touches neither `updated_at` nor the feed: the sum does not change. Unless
//! the stretch is thrown away: then the card is handed back to be sent.

use serde_json::{json, Value};
use topics_server_core::js;

use crate::api::{Result, Task, TaskService};
use crate::pure::task_countdown::{estimate_basis, estimate_plan, HISTORY_CAP};
use crate::service::core::{int, ms_of, one, rows, run, text};
use crate::service::mapping::task_by_id;

/// The open stretch is booked this often: what a crash can lose.
const BOOK_EVERY_MS: i64 = 60_000;
/// A stretch nobody booked for this long was not work: the machine slept, or the
/// server was gone. A caller that KNOWS the run went on says so (`went_on`).
const GAP_MS: i64 = 5 * 60_000;

struct Clock {
    id: String,
    project_id: String,
    agent_ms: i64,
    agent_tokens: i64,
    since: Option<String>,
    held_at: Option<String>,
    first_ms: Option<i64>,
    revise_at_ms: Option<i64>,
    revised_ms: Option<i64>,
}

fn clock_row(svc: &TaskService, task_id: &str) -> Result<Option<Clock>> {
    let row = one(
        svc.db,
        "SELECT id, project_id, agent_ms, agent_tokens, work_since, work_held_at, \
         estimate_first_ms, estimate_revise_at_ms, estimate_revised_ms FROM tasks WHERE id = ?",
        &[&task_id],
    )?;
    Ok(row.map(|r| Clock {
        id: text(&r, "id").unwrap_or_default(),
        project_id: text(&r, "project_id").unwrap_or_default(),
        agent_ms: int(&r, "agent_ms").unwrap_or(0),
        agent_tokens: int(&r, "agent_tokens").unwrap_or(0),
        since: text(&r, "work_since").filter(|s| !s.is_empty()),
        held_at: text(&r, "work_held_at").filter(|s| !s.is_empty()),
        first_ms: int(&r, "estimate_first_ms"),
        revise_at_ms: int(&r, "estimate_revise_at_ms"),
        revised_ms: int(&r, "estimate_revised_ms"),
    }))
}

fn mark(svc: &TaskService, task_id: &str, at: &str, kind: &str, worked_ms: i64, reason: &str, estimate_ms: Option<i64>) -> Result<()> {
    run(
        svc.db,
        "INSERT INTO task_work_marks (task_id, at, kind, worked_ms, estimate_ms, reason) VALUES (?, ?, ?, ?, ?, ?)",
        &[&task_id, &at, &kind, &worked_ms, &estimate_ms, &reason],
    )?;
    Ok(())
}

/// Books the open stretch up to `at`; the clock then runs from `next` (`None` =
/// stopped). Returns the work done, and whether the stretch was thrown away.
fn book(svc: &TaskService, row: &Clock, at: &str, next: Option<&str>, went_on: bool) -> Result<(i64, bool)> {
    let before = row.agent_ms;
    let stretch = match (row.since.as_deref().and_then(ms_of), ms_of(at)) {
        (Some(since), Some(now)) => (now - since).max(0),
        _ => 0,
    };
    let worked = before + if went_on || stretch <= GAP_MS { stretch } else { 0 };
    run(svc.db, "UPDATE tasks SET agent_ms = ?, work_since = ? WHERE id = ?", &[&worked, &next, &row.id])?;
    if row.revise_at_ms.is_some_and(|due| before < due && worked >= due) {
        mark(svc, &row.id, at, "revision", worked, "still-running", row.revised_ms)?;
    }
    Ok((worked, worked - before < stretch))
}

/// The estimate a card leaves with, from the closed cards of its project as they
/// are now. Only at its first start: it is not made up afterwards.
fn write_estimate(svc: &TaskService, row: &Clock, at: &str) -> Result<()> {
    if row.first_ms.is_some() || row.agent_ms > 0 || row.agent_tokens > 0 {
        return Ok(());
    }
    let done: Vec<f64> = rows(
        svc.db,
        "SELECT agent_ms AS agentMs FROM tasks WHERE project_id = ? AND archived = 0 AND status = 'done' AND agent_ms > 0 \
         ORDER BY completed_at IS NULL, completed_at DESC, kanban_order ASC LIMIT ?",
        &[&row.project_id, &(HISTORY_CAP as i64)],
    )?
    .iter()
    .map(|r| int(r, "agentMs").unwrap_or(0) as f64)
    .collect();
    let Some(basis) = estimate_basis(&done) else { return Ok(()) };
    let plan = estimate_plan(&basis);
    let first = plan.first_ms as i64;
    run(
        svc.db,
        "UPDATE tasks SET estimate_first_ms = ?, estimate_revise_at_ms = ?, estimate_revised_ms = ? WHERE id = ? AND estimate_first_ms IS NULL",
        &[&first, &plan.revise_at_ms.map(|v| v as i64), &plan.revised_ms.map(|v| v as i64), &row.id],
    )?;
    mark(svc, &row.id, at, "estimate", 0, &format!("closed-cards:{}", basis.history_ms.len()), Some(first))
}

/// All or nothing, inside whatever transaction the caller holds.
fn in_one<T>(svc: &TaskService, work: impl FnOnce() -> Result<T>) -> Result<T> {
    svc.db.execute_batch("SAVEPOINT work_clock")?;
    let done = work();
    svc.db.execute_batch(if done.is_ok() { "RELEASE work_clock" } else { "ROLLBACK TO work_clock; RELEASE work_clock" })?;
    done
}

pub(crate) fn start_work(svc: &TaskService, task_id: &str, reason: &str) -> Result<Option<Task>> {
    let Some(row) = clock_row(svc, task_id)? else { return Ok(None) };
    in_one(svc, || {
        let at = svc.ports.now();
        // Already running (a turn reattached after a restart): the same stretch goes on.
        if row.since.is_some() {
            let (_, dropped) = book(svc, &row, &at, Some(&at), false)?;
            return if dropped { task_by_id(svc, task_id).map(Some) } else { Ok(None) };
        }
        write_estimate(svc, &row, &at)?;
        run(svc.db, "UPDATE tasks SET work_since = ?, work_held_at = NULL, work_hold_reason = NULL WHERE id = ?", &[&at, &task_id])?;
        if row.agent_ms > 0 || row.held_at.is_some() {
            mark(svc, task_id, &at, "resume", row.agent_ms, reason, None)?;
        }
        task_by_id(svc, task_id).map(Some)
    })
}

pub(crate) fn book_work(svc: &TaskService, task_id: &str, went_on: bool) -> Result<Option<Task>> {
    let Some(row) = clock_row(svc, task_id)? else { return Ok(None) };
    let Some(since) = row.since.as_deref() else { return Ok(None) };
    let at = svc.ports.now();
    if ms_of(&at).zip(ms_of(since)).is_some_and(|(now, since)| now - since < BOOK_EVERY_MS) {
        return Ok(None);
    }
    in_one(svc, || {
        let (_, dropped) = book(svc, &row, &at, Some(&at), went_on)?;
        if dropped { task_by_id(svc, task_id).map(Some) } else { Ok(None) }
    })
}

pub(crate) fn hold_work(svc: &TaskService, task_id: &str, reason: &str) -> Result<Option<Task>> {
    let Some(row) = clock_row(svc, task_id)?.filter(|r| r.since.is_some()) else { return Ok(None) };
    in_one(svc, || {
        let at = svc.ports.now();
        let (worked, _) = book(svc, &row, &at, None, false)?;
        run(svc.db, "UPDATE tasks SET work_held_at = ?, work_hold_reason = ? WHERE id = ?", &[&at, &reason, &task_id])?;
        mark(svc, task_id, &at, "hold", worked, reason, None)?;
        task_by_id(svc, task_id).map(Some)
    })
}

pub(crate) fn stop_work(svc: &TaskService, task_id: &str, last_alive_at: Option<i64>) -> Result<Option<Task>> {
    // A base from before the clock has nothing to stop.
    if !crate::service::core::has_column(svc.db, "tasks", "work_since") {
        return Ok(None);
    }
    let Some(row) = clock_row(svc, task_id)?.filter(|r| r.since.is_some() || r.held_at.is_some()) else { return Ok(None) };
    in_one(svc, || {
        let at = svc.ports.now();
        // The end is only seen now, but the run says when it last moved: nothing after that was work.
        let ended = match (last_alive_at, row.since.as_deref().and_then(ms_of), ms_of(&at)) {
            (Some(alive), Some(since), Some(now)) => js::iso_time(alive.max(since).min(now)),
            _ => at.clone(),
        };
        book(svc, &row, &ended, None, last_alive_at.is_some())?;
        run(svc.db, "UPDATE tasks SET work_held_at = NULL, work_hold_reason = NULL WHERE id = ?", &[&row.id])?;
        task_by_id(svc, task_id).map(Some)
    })
}

pub(crate) fn work_clock_of(svc: &TaskService, task_id: &str) -> Result<Option<Value>> {
    Ok(clock_row(svc, task_id)?
        .filter(|r| r.since.is_some() || r.held_at.is_some())
        .map(|r| json!({ "bookedMs": r.agent_ms, "since": r.since, "sinceMs": r.since.as_deref().and_then(ms_of), "held": r.held_at.is_some() })))
}

/// After a restart, or a run that ended by a road that did not say so. A card in
/// progress left on a question keeps its wait: it counts nothing, and whoever
/// takes the turn up again has to know of it.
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
