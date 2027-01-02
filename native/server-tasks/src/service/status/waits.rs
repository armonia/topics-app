//! The end of a wait series, the card coming back by itself and the other
//! timed sweeps.

use topics_server_core::js;

use super::{reread, required};
use crate::api::*;
use crate::pure::board_parking::WAIT_SERIES_MAX_MS;
use crate::pure::board_base::{FORMER_UNRESOLVED_PROJECT_PARK_REASON, PARKED_WAITED_OUT, UNRESOLVED_PROJECT_PARK_REASON};
use crate::pure::js_text;
use crate::service::core::*;
use crate::service::{comments, mapping};

/// `UNOWNED_BACKLOG_MS` of `shared/created-by.ts`.
const UNOWNED_BACKLOG_MS: i64 = 10 * 60 * 1000;
/// `PARKED_IN_SERIES_SQL` of `server/lib/task-timer-reads.ts`.
const PARKED_IN_SERIES_SQL: &str = "SELECT id, project_id FROM tasks WHERE archived = 0 AND status IN ('todo', 'in_progress') \
     AND wait_since IS NOT NULL AND wait_since <= ? AND dispatch_deferred_until IS NOT NULL AND dispatch_deferred_until <= ? ORDER BY wait_since";
const MACHINE_WAITED_OUT_SQL: &str = "SELECT id, project_id, updated_at, auto_requeues FROM tasks WHERE archived = 0 AND status = 'backlog' \
     AND dispatch_state = ? AND wait_source = 'machine' AND auto_requeues < ?";
const UNRESOLVED_PROJECT_SQL: &str = "SELECT id, project_id FROM tasks WHERE archived = 0 AND status = 'backlog' AND dispatch_state = 'blocked' \
     AND dispatch_error IN (?, ?)";
/// `UNOWNED_BACKLOG_SQL` of the same module.
const UNOWNED_BACKLOG_SQL: &str = "SELECT id, project_id FROM tasks WHERE archived = 0 AND status = 'backlog' AND parent_task_id IS NULL \
     AND updated_at <= ? AND assigned_to IS NULL AND assigned_topic_id IS NULL AND blocked_by_task_id IS NULL AND dispatch_state IS NULL \
     AND created_by IS NOT NULL AND created_by <> 'human' AND (unowned_alerted_at IS NULL OR unowned_alerted_at < updated_at) ORDER BY updated_at";

/// `waitedOutNote` of `shared/person-copy.ts`.
fn waited_out_note(streak: i64, series_ms: i64, said: &str) -> String {
    let hours = (series_ms as f64 / 3_600_000.0).round() as i64;
    let minutes = (series_ms as f64 / 60_000.0).round() as i64;
    let long = if series_ms >= 3_600_000 {
        format!("da circa {hours} {}", if hours == 1 { "ora" } else { "ore" })
    } else if minutes >= 1 {
        format!("da {minutes} {}", if minutes == 1 { "minuto" } else { "minuti" })
    } else {
        "da meno di un minuto".to_string()
    };
    let waits = if streak == 1 { "attesa" } else { "attese" };
    let why = if said.is_empty() { ".".to_string() } else { format!(": {said}.") };
    format!(
        "Sono {streak} {waits} di fila per la stessa ragione, {long}{why} La condizione non sta arrivando da sola, quindi la decisione torna a te. \
         Rimetti il task in Todo per farlo riprovare, oppure sistema ciò che sta aspettando."
    )
}

pub(super) struct Park<'a> {
    pub task_id: &'a str,
    pub status: &'a str,
    pub streak: i64,
    pub series_ms: i64,
    pub key: &'a str,
    pub since: &'a str,
    pub said: &'a str,
    pub ts: &'a str,
    /// Only the turn that declared the wait has spent an attempt on it.
    pub refund_attempt: bool,
}

fn system_note(svc: &TaskService, task_id: &str, content: String, service: bool) {
    let args = AddCommentArgs {
        task_id: task_id.into(),
        author: "system".into(),
        content,
        kind: service.then(|| "service".to_string()),
        ..Default::default()
    };
    let _ = comments::add_comment(svc, &args);
}

pub(super) fn park_waited_out(svc: &TaskService, park: &Park) -> Result<Task> {
    let note = waited_out_note(park.streak, park.series_ms, park.said);
    system_note(svc, park.task_id, note.clone(), false);
    let refund = if park.refund_attempt { "dispatch_attempts = MAX(dispatch_attempts - 1, 0), " } else { "" };
    let key = (!park.key.is_empty()).then_some(park.key);
    run(
        svc.db,
        &format!(
            "UPDATE tasks SET assigned_topic_id = NULL, assigned_agent_id = NULL, {refund}status = 'backlog', dispatch_state = ?, dispatch_error = ?, \
             dispatch_deferred_until = NULL, wait_streak = ?, wait_reason = ?, wait_since = ?, updated_at = ? WHERE id = ?"
        ),
        &[&PARKED_WAITED_OUT, &note, &park.streak, &key, &park.since, &park.ts, &park.task_id],
    )?;
    if park.status != "backlog" {
        log_status(svc, park.task_id, park.status, "backlog", "dispatcher", None, None);
    }
    mark_reopened(svc, park.task_id, park.status, "backlog", "system", "dispatcher");
    reread(svc, park.task_id)
}

pub(crate) fn waited_out_if_capped(svc: &TaskService, task_id: &str) -> Result<Option<Task>> {
    let Some(row) = get_task_row(svc, task_id)? else { return Ok(None) };
    let status = text(&row, "status").unwrap_or_default();
    if int(&row, "archived") == Some(1) || (status != "todo" && status != "in_progress") {
        return Ok(None);
    }
    // An agent's wait is never judged by the caps.
    if text(&row, "wait_source").as_deref() != Some("machine") {
        return Ok(None);
    }
    let Some(since) = truthy_text(&row, "wait_since") else { return Ok(None) };
    let ts = svc.ports.now();
    let now_ms = ms_of(&ts).unwrap_or(0);
    let Some(since_ms) = ms_of(&since) else { return Ok(None) };
    let series_ms = now_ms - since_ms;
    // No window: a turn restarted since the last declaration. A window ahead: nothing to judge yet.
    let Some(wake_ms) = text(&row, "dispatch_deferred_until").and_then(|w| ms_of(&w)) else { return Ok(None) };
    if wake_ms > now_ms {
        return Ok(None);
    }
    let streak = int(&row, "wait_streak").filter(|s| *s != 0).unwrap_or(1);
    let cap_from = if streak >= 2 { since_ms } else { wake_ms };
    if now_ms - cap_from < WAIT_SERIES_MAX_MS {
        return Ok(None);
    }
    let reason = text(&row, "wait_reason").unwrap_or_default();
    let said = js_text::trim(&reason);
    let park = Park { task_id, status: &status, streak, series_ms, key: said, since: &since, said, ts: &ts, refund_attempt: false };
    Ok(Some(park_waited_out(svc, &park)?))
}

/// One answer per board; `eligible` is asked once for each.
pub(super) fn cached(answers: &mut std::collections::HashMap<String, bool>, project: &str, ask: &dyn Fn(&str) -> bool) -> bool {
    *answers.entry(project.to_string()).or_insert_with(|| ask(project))
}

fn id_and_board(row: &Row) -> (String, String) {
    (text(row, "id").unwrap_or_default(), text(row, "project_id").unwrap_or_default())
}

/// The timed sweeps that ask a question about the board of each card they move.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sweep {
    ParkedChildren,
    WaitedOut,
    MachineWaitedOut,
    UnresolvedProject,
}

/// The boards `sweep` has a card on right now: the only ones worth asking about.
pub(crate) fn sweep_boards(svc: &TaskService, sweep: Sweep) -> Result<Vec<String>> {
    let ts = svc.ports.now();
    let found = match sweep {
        Sweep::ParkedChildren => rows(svc.db, super::parked::CANDIDATES_SQL, &[&ts]),
        Sweep::WaitedOut => {
            let cutoff = js::iso_time(ms_of(&ts).unwrap_or(0) - WAIT_SERIES_MAX_MS);
            rows(svc.db, PARKED_IN_SERIES_SQL, &[&cutoff, &ts])
        }
        Sweep::MachineWaitedOut => rows(svc.db, MACHINE_WAITED_OUT_SQL, &[&PARKED_WAITED_OUT, &MACHINE_RETRY_CAP]),
        Sweep::UnresolvedProject => rows(svc.db, UNRESOLVED_PROJECT_SQL, &[&UNRESOLVED_PROJECT_PARK_REASON, &FORMER_UNRESOLVED_PROJECT_PARK_REASON]),
    }?;
    let boards: std::collections::BTreeSet<String> = found.iter().map(|row| id_and_board(row).1).collect();
    Ok(boards.into_iter().collect())
}

pub(crate) fn sweep_waited_out(svc: &TaskService, eligible: &dyn Fn(&str) -> bool, busy: &dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
    let ts = svc.ports.now();
    let cutoff = js::iso_time(ms_of(&ts).unwrap_or(0) - WAIT_SERIES_MAX_MS);
    let Ok(candidates) = rows(svc.db, PARKED_IN_SERIES_SQL, &[&cutoff, &ts]) else { return Ok(Vec::new()) };
    let mut parked = Vec::new();
    let mut answers = Default::default();
    for (id, project) in candidates.iter().map(id_and_board) {
        if busy(&id) || !cached(&mut answers, &project, eligible) {
            continue;
        }
        // A card may have moved underneath: the next pass picks it up.
        if let Ok(Some(task)) = waited_out_if_capped(svc, &id) {
            parked.push(task);
        }
    }
    Ok(parked)
}

pub(crate) fn sweep_machine_waited_out(svc: &TaskService, eligible: &dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
    let ts = svc.ports.now();
    let now_ms = ms_of(&ts).unwrap_or(0);
    let Ok(found) = rows(svc.db, MACHINE_WAITED_OUT_SQL, &[&PARKED_WAITED_OUT, &MACHINE_RETRY_CAP]) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for row in &found {
        let (id, project) = id_and_board(row);
        let n = int(row, "auto_requeues").unwrap_or(0);
        let delay = MACHINE_RETRY_BASE_MS.saturating_mul(1 << n.clamp(0, 32));
        if text(row, "updated_at").and_then(|u| ms_of(&u)).is_some_and(|updated| now_ms - updated < delay) {
            continue;
        }
        if !eligible(&project) {
            continue;
        }
        let changed = run(
            svc.db,
            "UPDATE tasks SET status = 'todo', dispatch_state = NULL, dispatch_error = NULL, dispatch_attempts = 0, \
             dispatch_deferred_until = NULL, wait_streak = 0, wait_reason = NULL, wait_since = NULL, \
             auto_requeues = auto_requeues + 1, updated_at = ? WHERE id = ? AND status = 'backlog' AND dispatch_state = ? AND wait_source = 'machine'",
            &[&ts, &id, &PARKED_WAITED_OUT],
        )?;
        if changed == 0 {
            continue;
        }
        log_status(svc, &id, "backlog", "todo", "dispatcher", None, None);
        let content = format!(
            "Rimessa in coda da sola (giro {} di {MACHINE_RETRY_CAP}): era ferma per una condizione della macchina, che può essere tornata.",
            n + 1
        );
        system_note(svc, &id, content, true);
        if let Some(row) = get_task_row(svc, &id)? {
            out.push(mapping::row_to_task(svc, &row)?);
        }
    }
    Ok(out)
}

pub(crate) fn sweep_unresolved_project_parked(svc: &TaskService, resolvable: &dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
    let ts = svc.ports.now();
    let Ok(found) = rows(svc.db, UNRESOLVED_PROJECT_SQL, &[&UNRESOLVED_PROJECT_PARK_REASON, &FORMER_UNRESOLVED_PROJECT_PARK_REASON]) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    let mut answers = Default::default();
    for (id, project) in found.iter().map(id_and_board) {
        if !cached(&mut answers, &project, resolvable) {
            continue;
        }
        let changed = run(
            svc.db,
            "UPDATE tasks SET status = 'todo', dispatch_state = NULL, dispatch_error = NULL, dispatch_attempts = 0, updated_at = ? \
             WHERE id = ? AND status = 'backlog' AND dispatch_state = 'blocked' AND dispatch_error IN (?, ?)",
            &[&ts, &id, &UNRESOLVED_PROJECT_PARK_REASON, &FORMER_UNRESOLVED_PROJECT_PARK_REASON],
        )?;
        if changed == 0 {
            continue;
        }
        log_status(svc, &id, "backlog", "todo", "dispatcher", None, None);
        system_note(svc, &id, "Rimessa in coda da sola: la cartella del progetto si trova di nuovo.".into(), true);
        if let Some(row) = get_task_row(svc, &id)? {
            out.push(mapping::row_to_task(svc, &row)?);
        }
    }
    Ok(out)
}

pub(crate) fn sweep_unowned_backlog(svc: &TaskService) -> Result<Vec<Task>> {
    let ts = svc.ports.now();
    let cutoff = js::iso_time(ms_of(&ts).unwrap_or(0) - UNOWNED_BACKLOG_MS);
    let Ok(candidates) = rows(svc.db, UNOWNED_BACKLOG_SQL, &[&cutoff]) else { return Ok(Vec::new()) };
    let mut alerted = Vec::new();
    for (id, _) in candidates.iter().map(id_and_board) {
        // The stamp re-checks the moving parts in the same statement; it is not a touch.
        let changed = run(
            svc.db,
            "UPDATE tasks SET unowned_alerted_at = ? WHERE id = ? AND status = 'backlog' AND assigned_to IS NULL AND assigned_topic_id IS NULL \
             AND (unowned_alerted_at IS NULL OR unowned_alerted_at < updated_at)",
            &[&ts, &id],
        )?;
        if changed == 0 {
            continue;
        }
        if get_task_row(svc, &id)?.is_some() {
            alerted.push(mapping::row_to_task(svc, &required(svc, &id)?)?);
        }
    }
    Ok(alerted)
}
