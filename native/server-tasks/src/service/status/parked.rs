//! A parent left waiting on steps nobody will work: the question and its answers.

use super::{release, reread, required, waits};
use crate::api::*;
use crate::pure::board_parking::{
    note_parked_children_resolved, ARCHIVE_PARKED_LABEL, PARKED_REQUEUE_NOTE_LIKE, PROMOTE_PARKED_LABEL, REQUEUE_PARKED_LABEL, TAKE_OVER_PARKED_LABEL,
};
use crate::pure::js_text;
use crate::service::core::*;
use crate::service::{comments, mapping};

/// `PARKED_CHILDREN_CANDIDATES_SQL` of `server/lib/task-timer-reads.ts`.
pub(super) const CANDIDATES_SQL: &str = "SELECT p.id, p.project_id FROM tasks p WHERE p.archived = 0 AND p.status IN ('backlog', 'todo') \
     AND NOT (p.status = 'todo' AND p.dispatch_attempts = 0) \
     AND NOT (p.status = 'backlog' AND p.dispatch_attempts = 0 AND p.in_progress_at IS NULL \
     AND (p.delivered_by IS NULL OR COALESCE(p.delivered_reason, '') = 'parked_children') \
     AND (p.dispatch_state IS NULL OR (p.dispatch_state = 'needs_input' AND COALESCE(p.delivered_reason, '') = 'parked_children'))) \
     AND COALESCE(p.dispatch_state, '') NOT IN ('queued', 'starting', 'working') AND COALESCE(p.dispatch_deferred_until, '') <= ? \
     AND EXISTS (SELECT 1 FROM tasks c WHERE c.parent_task_id = p.id AND c.archived = 0 AND c.status != 'done') ORDER BY p.updated_at";

/// `hasLiveTurn`: moving such a card would cut the turn under its feet.
pub(super) fn has_live_turn(row: &Row) -> bool {
    text(row, "status").as_deref() == Some("in_progress") || matches!(text(row, "dispatch_state").as_deref(), Some("working" | "starting"))
}

fn say(svc: &TaskService, task_id: &str, content: String, service: bool, options: Option<Vec<String>>) {
    let args = AddCommentArgs {
        task_id: task_id.into(),
        author: "system".into(),
        content,
        kind: service.then(|| "service".to_string()),
        question_options: options,
        ..Default::default()
    };
    // Best effort: the state carries the question anyway.
    let _ = comments::add_comment(svc, &args);
}

pub(crate) fn ask_parked_children(svc: &TaskService, task_id: &str, by: Option<&str>, even_if_live: bool) -> Result<Option<Task>> {
    let Some(row) = get_task_row(svc, task_id)? else { return Ok(None) };
    let status = text(&row, "status").unwrap_or_default();
    if int(&row, "archived") == Some(1) || status == "done" || status == "review" {
        return Ok(None);
    }
    // A parent in the queue is a promise of work, not a stall.
    if status == "todo" && (text(&row, "dispatch_state").as_deref() == Some("queued") || int(&row, "dispatch_attempts").unwrap_or(0) == 0) {
        return Ok(None);
    }
    // So is one with a date: it starts again by itself, steps included.
    if text(&row, "wake_at").is_some_and(|at| at > svc.ports.now()) {
        return Ok(None);
    }
    if !even_if_live && has_live_turn(&row) {
        return Ok(None);
    }
    if !has_active_children(svc, task_id)? || has_children_in_flight(svc, task_id)? {
        return Ok(None);
    }
    let parked = parked_children(svc, task_id)?;
    if parked.is_empty() {
        return Ok(None);
    }
    let ts = svc.ports.now();
    let list: Vec<String> = parked
        .iter()
        .map(|c| if js_text::len(&c.text) > 60 { format!("«{}…»", js_text::head(&c.text, 59)) } else { format!("«{}»", c.text) })
        .collect();
    let list = list.join(", ");
    // Requeued once already and back here: that button led in a circle.
    let again = one(svc.db, "SELECT COUNT(*) AS n FROM task_comments WHERE task_id = ? AND content LIKE ?", &[&task_id, &PARKED_REQUEUE_NOTE_LIKE])?
        .and_then(|r| int(&r, "n"))
        .unwrap_or(0)
        > 0;
    let n = parked.len();
    let with_work = parked.iter().filter(|c| c.own_work).count();
    let reading = if with_work > 0 {
        format!("{with_work} su {n} hanno lavoro proprio (sessione, tentativi o commenti): promuoverli a task li rende servibili dalla coda, archiviarli butterebbe cio' che restava da fare.")
    } else {
        format!("Nessuno dei {n} ha lavoro proprio: sono la decomposizione del titolo, e archiviarli non perde niente.")
    };
    let question = if again {
        format!(
            "Fermo di nuovo sugli stessi {n} sottotask ({list}), e rimetterli in coda l'ha gia' fatto: \
             non basta, perche' uno step lo muove solo l'agente di questa card dentro il proprio turno e quel turno non li ha toccati. {reading} \
             Li promuovo a task, archivio cio' che non serve piu', oppure la prendi in mano tu?"
        )
    } else {
        format!(
            "Fermo su {n} sottotask che non lavorerà nessuno ({list}): uno step lo muove solo l'agente di questa card \
             dentro il proprio turno, e con un sottotask aperto questo task non si può chiudere. {reading} \
             Li promuovo a task indipendenti, li rimetto in coda, o archivio ciò che non serve più?"
        )
    };
    let options = if again {
        [PROMOTE_PARKED_LABEL, ARCHIVE_PARKED_LABEL, TAKE_OVER_PARKED_LABEL]
    } else if with_work > 0 {
        [PROMOTE_PARKED_LABEL, REQUEUE_PARKED_LABEL, ARCHIVE_PARKED_LABEL]
    } else {
        [ARCHIVE_PARKED_LABEL, PROMOTE_PARKED_LABEL, REQUEUE_PARKED_LABEL]
    };
    // Before what speaks to the person: the last word of the thread is what gets answered.
    if !svc.ports.has_fresh_agent_comment(svc.db, task_id) {
        say(svc, task_id, "Consegna senza riassunto: il turno e' finito prima che l'agente commentasse.".into(), true, None);
    }
    say(svc, task_id, question.clone(), false, Some(options.map(String::from).to_vec()));
    run(
        svc.db,
        "UPDATE tasks SET status = 'review', dispatch_state = 'needs_input', dispatch_error = ?, \
         dispatch_deferred_until = NULL, wait_streak = 0, wait_reason = NULL, wait_since = NULL, review_at = ?, \
         delivered_by = 'system', delivered_reason = 'parked_children', updated_at = ? WHERE id = ?",
        &[&question, &ts, &ts, &task_id],
    )?;
    let signature = by.unwrap_or("dispatcher");
    log_status(svc, task_id, &status, "review", signature, None, None);
    mark_reopened(svc, task_id, &status, "review", "system", signature);
    write_system_delivery_ask(svc, task_id, Some(&question), None, Some("system"), &|ask| svc.ports.asks_sight_ok(ask))?;
    // An approval already pending is fine.
    let id = svc.ports.uuid();
    let _ = run(
        svc.db,
        "INSERT INTO approvals (id, task_id, requested_by, approval_type, from_status, to_status, status, created_at) VALUES (?, ?, 'dispatcher', 'review', ?, 'done', 'pending', ?)",
        &[&id, &task_id, &status, &ts],
    );
    Ok(Some(reread(svc, task_id)?))
}

pub(crate) fn sweep_parked_children(svc: &TaskService, by: Option<&str>, eligible: &dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
    let ts = svc.ports.now();
    let Ok(candidates) = rows(svc.db, CANDIDATES_SQL, &[&ts]) else { return Ok(Vec::new()) };
    let mut asked = Vec::new();
    let mut answers = Default::default();
    for row in &candidates {
        if !waits::cached(&mut answers, &text(row, "project_id").unwrap_or_default(), eligible) {
            continue;
        }
        // A card may have moved underneath: the next pass picks it up.
        if let Ok(Some(task)) = ask_parked_children(svc, &text(row, "id").unwrap_or_default(), Some(by.unwrap_or("dispatcher")), false) {
            asked.push(task);
        }
    }
    Ok(asked)
}

/// `taskId` and every card under it, what one archive takes down.
fn descendant_ids(svc: &TaskService, task_id: &str) -> Result<Vec<String>> {
    Ok(rows(
        svc.db,
        "WITH RECURSIVE subtree(id) AS (SELECT id FROM tasks WHERE id = ? UNION ALL \
         SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id) SELECT id FROM subtree",
        &[&task_id],
    )?
    .iter()
    .filter_map(|r| text(r, "id"))
    .collect())
}

/// Without a note of its own, an archive is checked as a note of nothing: the owner's words must be quoted.
pub(crate) fn resolve_parked_children(svc: &TaskService, task_id: &str, decision: &str, by: Option<&str>) -> Result<Option<ParkedResolution>> {
    resolve_parked_children_quoted(svc, task_id, decision, by, Some(""))
}

/// `archive_note` is the note of the request (KANBAN-OWNER-ARCHIVE-01); `None` skips the check (exempt).
pub(crate) fn resolve_parked_children_quoted(
    svc: &TaskService,
    task_id: &str,
    decision: &str,
    by: Option<&str>,
    archive_note: Option<&str>,
) -> Result<Option<ParkedResolution>> {
    let row = required(svc, task_id)?;
    // The question lives in review and dies when the card leaves it.
    if text(&row, "status").as_deref() != Some("review") {
        return Ok(None);
    }
    let parked = parked_children(svc, task_id)?;
    if parked.is_empty() {
        return Ok(None);
    }
    let signature = by.filter(|b| !b.is_empty()).unwrap_or("system");
    let ts = svc.ports.now();
    let mut children = Vec::new();
    let archive = decision != "requeue" && decision != "promote";
    // One decision archives the whole batch: validate all of it before any write.
    let mut batch = Vec::new();
    if archive {
        for child in &parked {
            batch.extend(descendant_ids(svc, &child.id)?);
        }
        for child in &parked {
            assert_no_live_dependents(svc, &child.id, &batch, false)?;
        }
        // Every parked child is checked before the first write: a request of the owner needs their words quoted.
        if let Some(note) = archive_note {
            for child in &parked {
                crate::service::owner_request::check_archive_owner_quote(svc.db, &child.id, true, note)?;
            }
        }
    }
    for child in &parked {
        if archive {
            children.push(svc.archive(&child.id, None, &batch)?);
            continue;
        }
        let parent = if decision == "promote" { "parent_task_id = NULL, " } else { "" };
        run(
            svc.db,
            &format!(
                "UPDATE tasks SET {parent}status = 'todo', dispatch_state = NULL, dispatch_error = NULL, \
                 dispatch_attempts = 0, dispatch_deferred_until = NULL, updated_at = ? WHERE id = ?"
            ),
            &[&ts, &child.id],
        )?;
        if child.status != "todo" {
            log_status(svc, &child.id, &child.status, "todo", signature, None, None);
        }
        if decision == "promote" {
            let title = text(&row, "text").unwrap_or_default();
            say(svc, &child.id, format!("Promosso a task indipendente: era un sottotask di «{title}», rimasto senza turno."), true, None);
        }
        if let Some(found) = get_task_row(svc, &child.id)? {
            children.push(mapping::row_to_task(svc, &found)?);
        }
    }
    let note = note_parked_children_resolved(decision, parked.len() as i64);
    // A new mandate, given by a person: the retry budget starts over.
    run(
        svc.db,
        "UPDATE tasks SET dispatch_attempts = 0, dispatch_deferred_until = NULL, wait_streak = 0, wait_reason = NULL, wait_since = NULL, updated_at = ? WHERE id = ?",
        &[&ts, &task_id],
    )?;
    let task = release(svc, &serde_json::json!({ "taskId": task_id, "requeue": true, "reason": note, "by": signature }))?;
    settle_review_approval(svc, task_id, "expired", signature, &ts, None);
    Ok(Some(ParkedResolution { task, children }))
}

#[cfg(test)]
mod tests {
    use crate::fake::FakePorts;
    use crate::service::write::tests::database;
    use crate::TaskService;

    const NOW: &str = "2027-01-01T10:00:00.000Z";

    /// A card worked once, then stopped with one open step; `wake_at` is the date it starts again.
    fn asked(wake_at: &str) -> usize {
        let db = database();
        db.execute_batch(&format!(
            "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'p', 'p', '/w/p', '{NOW}', '{NOW}');
             INSERT INTO tasks (id, project_id, text, status, dispatch_attempts, in_progress_at, wake_at, created_at, updated_at) VALUES
               ('parent', 'p', 'parent', 'backlog', 1, '{NOW}', {wake_at}, '{NOW}', '{NOW}'), ('step', 'p', 'step', 'todo', 0, NULL, NULL, '{NOW}', '{NOW}');
             UPDATE tasks SET parent_task_id = 'parent' WHERE id = 'step';"
        ))
        .unwrap();
        TaskService::new(&db, &FakePorts::at(NOW)).sweep_parked_children(None, &|_| true).unwrap().len()
    }

    /// @covers KANBAN-19
    #[test]
    fn a_stopped_card_asks_about_its_steps_unless_it_has_a_date() {
        assert_eq!(asked("NULL"), 1);
        assert_eq!(asked("'2027-01-01T22:15:00.000Z'"), 0);
        // A date already gone promises nothing.
        assert_eq!(asked("'2027-01-01T09:00:00.000Z'"), 1);
    }
}
