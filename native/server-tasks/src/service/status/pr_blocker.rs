//! A card waiting for a pull request (`server/services/tasks/pr-blocker.ts`).
//! While `blocked_by_pr` is set the card is blocked like any other; the
//! dispatcher reads the pull request and ends the wait here.

use super::{reread, sql_text};
use crate::api::*;
use crate::service::comments;
use crate::service::core::*;

/// `wait_source` of a wait window declared while the card names a pull request: it ends with the merge.
const WAIT_SOURCE_PR: &str = "pr";

fn wait_note(pr: i64) -> String {
    format!("Aspetta l'unione della PR #{pr}") // allow-italian: the note on the card
}

pub(crate) fn assert_pr_number(pr: i64) -> Result<i64> {
    if pr <= 0 {
        return Err(invalid(format!("blocked_by_pr must be a pull request number, received \"{pr}\"")));
    }
    Ok(pr)
}

/// A queued card shows why it does not move. Idempotent; a card that names no pull request is left alone.
pub(crate) fn paint_pr_wait(svc: &TaskService, task_id: &str) -> Result<bool> {
    let sql = "SELECT blocked_by_pr, status, dispatch_state, dispatch_error FROM tasks WHERE id = ?";
    let Some(row) = one(svc.db, sql, &[&task_id])? else { return Ok(false) };
    let Some(pr) = int(&row, "blocked_by_pr").filter(|pr| *pr > 0) else { return Ok(false) };
    let note = wait_note(pr);
    let painted = text(&row, "dispatch_state").as_deref() == Some("waiting") && text(&row, "dispatch_error").as_deref() == Some(note.as_str());
    if text(&row, "status").as_deref() != Some("todo") || painted {
        return Ok(false);
    }
    run(svc.db, "UPDATE tasks SET dispatch_state = 'waiting', dispatch_error = ? WHERE id = ?", &[&note, &task_id])?;
    Ok(true)
}

/// A window opened by `wait_for_condition` on a card that names a pull request belongs to that wait.
pub(crate) fn tie_wait_to_pr(svc: &TaskService, task_id: &str) -> Result<()> {
    run(svc.db, "UPDATE tasks SET wait_source = ? WHERE id = ? AND blocked_by_pr IS NOT NULL", &[&WAIT_SOURCE_PR, &task_id])?;
    Ok(())
}

/// The wait is over (merged, closed, or taken away). The card goes back to the queue, unless it also
/// sits in a wait window of its own (a time, a mail), which keeps running.
pub(crate) fn clear_pr_blocker(svc: &TaskService, task_id: &str, ts: &str) -> Result<()> {
    let free = format!("status = 'todo' AND dispatch_state = 'waiting' AND (wait_reason IS NULL OR wait_source = '{WAIT_SOURCE_PR}')");
    let sql = format!(
        "UPDATE tasks SET blocked_by_pr = NULL, \
         dispatch_state = CASE WHEN {free} THEN 'queued' ELSE dispatch_state END, \
         dispatch_error = CASE WHEN {free} THEN NULL ELSE dispatch_error END, \
         dispatch_deferred_until = CASE WHEN {free} THEN NULL ELSE dispatch_deferred_until END, \
         wait_reason = CASE WHEN {free} THEN NULL ELSE wait_reason END, \
         wait_since = CASE WHEN {free} THEN NULL ELSE wait_since END, \
         wait_streak = CASE WHEN {free} THEN 0 ELSE wait_streak END, \
         wait_source = CASE WHEN wait_source = '{WAIT_SOURCE_PR}' THEN NULL ELSE wait_source END, \
         updated_at = ? WHERE id = ?"
    );
    run(svc.db, &sql, &[&ts, &task_id])?;
    Ok(())
}

/// The open cards of a board that wait for a pull request: `(task id, number)`.
pub(crate) fn pr_waiters(svc: &TaskService, project_id: &str) -> Result<Vec<(String, i64)>> {
    let sql = "SELECT id, blocked_by_pr FROM tasks WHERE project_id = ? AND blocked_by_pr IS NOT NULL AND archived = 0 AND status != 'done'";
    Ok(rows(svc.db, sql, &[&project_id])?.iter().filter_map(|r| Some((text(r, "id")?, int(r, "blocked_by_pr")?))).collect())
}

pub(crate) fn show_pr_wait(svc: &TaskService, task_id: &str) -> Result<Option<Task>> {
    Ok(if paint_pr_wait(svc, task_id)? { Some(reread(svc, task_id)?) } else { None })
}

/// The pull request is over. `merged`, `missing` or `closed`, the last one with the
/// pull request that collected it, when its maintainers named one.
pub(crate) fn end_pr_wait(svc: &TaskService, task_id: &str, outcome: &str, successor: Option<i64>) -> Result<Option<Task>> {
    let Some(row) = get_task_row(svc, task_id)? else { return Ok(None) };
    let Some(pr) = int(&row, "blocked_by_pr").filter(|pr| *pr > 0) else { return Ok(None) };
    let ts = svc.ports.now();
    let say = |content: String, kind: Option<&str>, options: Option<Vec<String>>| {
        // Best effort: the state carries the fact anyway.
        let _ = comments::add_comment(svc, &AddCommentArgs {
            task_id: task_id.into(),
            author: "system".into(),
            content,
            kind: kind.map(str::to_string),
            question_options: options,
            ..Default::default()
        });
    };
    if let Some(next) = successor.filter(|next| outcome == "closed" && *next != pr) {
        run(svc.db, "UPDATE tasks SET blocked_by_pr = ?, updated_at = ? WHERE id = ?", &[&next, &ts, &task_id])?;
        paint_pr_wait(svc, task_id)?;
        say(format!("La PR #{pr} è stata raccolta nella #{next}: ora la card aspetta quella."), Some("service"), None); // allow-italian: board comment
        return Ok(Some(reread(svc, task_id)?));
    }
    clear_pr_blocker(svc, task_id, &ts)?;
    if outcome == "merged" {
        say(format!("La PR #{pr} è unita: l'attesa è finita."), Some("service"), None); // allow-italian: board comment
        return Ok(Some(reread(svc, task_id)?));
    }
    let fact = if outcome == "closed" {
        format!("La PR #{pr} è stata chiusa senza unione") // allow-italian: board comment
    } else {
        format!("La PR #{pr} non esiste in questo repository") // allow-italian: board comment
    };
    // Only a queued card has to be stopped: a running turn reads the thread, a review is already with a person.
    if text(&row, "status").as_deref() != Some("todo") {
        say(format!("{fact}: la card non la aspetta più."), Some("service"), None); // allow-italian: board comment
        return Ok(Some(reread(svc, task_id)?));
    }
    let question = format!("{fact}, e questa card la aspettava. Parte lo stesso, o la chiudi?"); // allow-italian: question to the person
    say(question.clone(), None, Some(vec!["Parti lo stesso".into(), "Non serve più: chiudila".into()])); // allow-italian: answer buttons
    run(
        svc.db,
        "UPDATE tasks SET status = 'review', dispatch_state = 'needs_input', dispatch_error = ?, dispatch_deferred_until = NULL, \
         wait_streak = 0, wait_reason = NULL, wait_since = NULL, review_at = ?, delivered_by = 'system', delivered_reason = 'pr_closed', updated_at = ? WHERE id = ?",
        &[&sql_text(Some(question.clone())), &ts, &ts, &task_id],
    )?;
    log_status(svc, task_id, "todo", "review", "dispatcher", None, None);
    mark_reopened(svc, task_id, "todo", "review", "system", "dispatcher");
    write_system_delivery_ask(svc, task_id, Some(&question), None, Some("system"), &|ask| svc.ports.asks_sight_ok(ask))?;
    // An approval already pending is fine.
    let id = svc.ports.uuid();
    let _ = run(
        svc.db,
        "INSERT INTO approvals (id, task_id, requested_by, approval_type, from_status, to_status, status, created_at) VALUES (?, ?, 'dispatcher', 'review', 'todo', 'done', 'pending', ?)",
        &[&id, &task_id, &ts],
    );
    Ok(Some(reread(svc, task_id)?))
}

impl TaskService<'_> {
    pub fn pr_waiters(&self, project_id: &str) -> Result<Vec<(String, i64)>> {
        pr_waiters(self, project_id)
    }
    pub fn show_pr_wait(&self, task_id: &str) -> Result<Option<Task>> {
        show_pr_wait(self, task_id)
    }
    pub fn end_pr_wait(&self, task_id: &str, outcome: &str, successor: Option<i64>) -> Result<Option<Task>> {
        end_pr_wait(self, task_id, outcome, successor)
    }
}

/// The patch side of the wait, after the card is written. Taking it away goes through its own
/// door: it also frees the chip and the window.
pub(crate) fn settle_pr_wait(svc: &TaskService, task_id: &str, patch: Patch<i64>) -> Result<()> {
    if patch == Some(None) {
        clear_pr_blocker(svc, task_id, &svc.ports.now())?;
    }
    paint_pr_wait(svc, task_id)?;
    Ok(())
}
