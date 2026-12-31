//! `tasks/land.ts`: the decision on a review, the merge of two cards, the
//! landing state and the deploy of a card. `setDeliveryBranch` of
//! `tasks/delivery.ts` lives here too.


use topics_server_shared::services::red_bounce::{RED_BOUNCE_NOTE, SCHEDULED_BOUNCE_NOTE};
use super::core::*;
use super::{comments, deps, mapping};
use crate::api::*;
use crate::pure::board_base::is_agent_working;
use crate::pure::board_questions::DEPLOY_ACTION_LABEL;
use crate::pure::comment_author::recorded_actor;
use crate::pure::js_text;

/// `REMEMBER_REPLACED_BRANCH` (`tasks/delivery.ts`): `?1` is the new branch.
const REMEMBER_REPLACED_BRANCH: &str = "CASE WHEN delivery_branch IS NULL OR delivery_branch = COALESCE(?1, '') \
     OR instr(' ' || COALESCE(past_delivery_branches, '') || ' ', ' ' || delivery_branch || ' ') > 0 \
     THEN past_delivery_branches \
     ELSE TRIM(COALESCE(past_delivery_branches, '') || ' ' || delivery_branch) END";

/// A comment whose content says something, as the person typed it.
fn say(svc: &TaskService, args: &ReviewDecisionArgs) -> Result<()> {
    let Some(content) = args.comment.as_deref().filter(|c| !js_text::trim(c).is_empty()) else { return Ok(()) };
    comments::add_comment(
        svc,
        &AddCommentArgs {
            task_id: args.task_id.clone(),
            author: args.by.clone(),
            content: content.into(),
            origin: args.origin.clone(),
            ..Default::default()
        },
    )?;
    Ok(())
}

/// The card, when it exists and belongs to the board asking.
fn on_board(svc: &TaskService, task_id: &str, project_id: Option<&str>) -> Result<Row> {
    get_task_row(svc, task_id)?
        .filter(|row| project_id.filter(|p| !p.is_empty()).is_none_or(|p| text(row, "project_id").as_deref() == Some(p)))
        .ok_or_else(|| not_found(task_id))
}

/// `reviewDecision`.
pub(crate) fn review_decision(svc: &TaskService, args: &ReviewDecisionArgs) -> Result<Task> {
    let (task_id, by) = (args.task_id.as_str(), args.by.as_str());
    let approve = match args.decision.as_str() {
        "approve" => true,
        "reject" => false,
        other => return Err(invalid(format!("unknown decision: {other}"))),
    };
    let row = on_board(svc, task_id, args.project_id.as_deref())?;
    if text(&row, "status").as_deref() != Some("review") {
        return Err(TaskError::new("invalid_transition", "task is not in review"));
    }
    if approve && has_active_children(svc, task_id)? {
        return Err(TaskError::new("open_subtasks", "task has open subtasks. Complete or archive them before approving it to done."));
    }
    let ts = svc.ports.now();
    let target = if approve { "done" } else { "in_progress" };

    // The bounce cap binds this door too. A refused send back leaves the card
    // in review with the question for the owner.
    let description = text(&row, "description").unwrap_or_default();
    if let Some(verdict) = svc.ports.cap_review_bounce(svc.db, task_id, &row.to_value(), target, &description, "human", by, args.comment.as_deref()) {
        if let Some(note) = verdict.note {
            let _ = comments::add_comment(
                svc,
                &AddCommentArgs { task_id: task_id.into(), author: "system".into(), kind: Some("service".into()), content: note, ..Default::default() },
            );
        }
        if verdict.refused {
            // The board's own «sent back» note is not written when nothing was
            // sent: the thread would say the opposite of the card.
            let announces = by == "system" && args.comment.as_deref().is_some_and(|c| c.starts_with(RED_BOUNCE_NOTE) || c.starts_with(SCHEDULED_BOUNCE_NOTE));
            if !announces {
                say(svc, args)?;
            }
            run(svc.db, "UPDATE tasks SET description = ?, updated_at = ? WHERE id = ?", &[&verdict.description, &ts, &task_id])?;
            return mapping::task_by_id(svc, task_id);
        }
        if let Some(capped) = verdict.description.filter(|d| *d != description) {
            let capped = Some(capped).filter(|d| !d.is_empty());
            run(svc.db, "UPDATE tasks SET description = ? WHERE id = ?", &[&capped, &task_id])?;
        }
    }

    settle_review_approval(svc, task_id, if approve { "approved" } else { "rejected" }, by, &ts, args.comment.as_deref());
    say(svc, args)?;

    if approve {
        run(
            svc.db,
            "UPDATE tasks SET status = ?, completed_at = ?, dispatch_state = NULL, done_actor = ?, \
             reopened_at = NULL, reopened_by = NULL, reopened_actor = NULL, \
             land_intent = NULL, land_intent_at = NULL, land_intent_commit = NULL, updated_at = ? WHERE id = ?",
            &[&target, &ts, &recorded_actor("human", Some(by)), &ts, &task_id],
        )?;
        svc.ports.card_closed(task_id);
    } else {
        let snapshot = DELIVERY_SNAPSHOT_COLUMNS.map(|c| format!("{c} = NULL")).join(", ");
        // The CASEs read the old row: SQLite evaluates SET before writing.
        let sql = format!(
            "UPDATE tasks SET status = ?, completed_at = NULL, dispatch_state = NULL, dispatch_attempts = 0, \
             prior_branch = CASE WHEN delivery_branch IS NULL THEN prior_branch \
             WHEN landing_state IN ('landed', 'superseded') THEN NULL ELSE delivery_branch END, \
             prior_commit = COALESCE(delivery_commit, prior_commit), \
             past_delivery_branches = CASE WHEN delivery_branch IS NULL THEN past_delivery_branches \
             ELSE TRIM(COALESCE(past_delivery_branches, '') || ' ' || delivery_branch) END, \
             prior_uncommitted_files = CASE WHEN delivery_uncommitted_files IS NULL THEN prior_uncommitted_files \
             ELSE NULLIF(delivery_uncommitted_files, 0) END, \
             {snapshot}, landing_state = NULL, landing_checked_at = NULL, landing_witnessed = 0, updated_at = ? WHERE id = ?"
        );
        run(svc.db, &sql, &[&target, &ts, &task_id])?;
        mark_reopened(svc, task_id, "review", target, recorded_actor("human", Some(by)), by);
        // A person's reject takes back the decision to land; the system's bounces keep it.
        if by != "system" {
            run(svc.db, "UPDATE tasks SET land_intent = NULL, land_intent_at = NULL, land_intent_commit = NULL WHERE id = ?", &[&task_id])?;
        }
    }
    // The decision ends the review round and its column.
    if !raw(&row, "stage").is_null() || !raw(&row, "human_ask").is_null() {
        run(svc.db, "UPDATE tasks SET stage = NULL, human_ask = NULL WHERE id = ?", &[&task_id])?;
    }
    log_status(svc, task_id, "review", target, by, None, args.origin.as_deref());
    svc.ports.mark_task_notifications_seen(svc.db, task_id);
    if approve {
        if let Some(parent) = truthy_text(&row, "parent_task_id") {
            child_left_flight(svc, &parent, by, &|id, by| svc.ask_parked_children(id, Some(by), false).map(|_| ()));
        }
        release_waits_on_blocker(svc, task_id, &ts)?;
    }
    mapping::task_by_id(svc, task_id)
}

/// A receipt of the machine on a thread: it wakes nobody. Best effort.
fn add_note(svc: &TaskService, task_id: &str, author: &str, content: &str) {
    let author = if author.is_empty() { "system" } else { author };
    let _ = run(
        svc.db,
        "INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, ?, ?, 'review-note', ?)",
        &[&svc.ports.uuid(), &task_id, &author, &content, &svc.ports.now()],
    );
}

/// What a merge moved from the absorbed card to the survivor.
struct Moved {
    children: usize,
    comments: usize,
    blockers: usize,
}

/// `merge`: nothing is deleted; the absorbed card is archived and its thread,
/// its steps and whoever waited for it pass to the survivor.
pub(crate) fn merge(svc: &TaskService, task_id: &str, into_task_id: &str, by: &str, project_id: Option<&str>) -> Result<MergeOutcome> {
    let loser = on_board(svc, task_id, project_id)?;
    let winner = on_board(svc, into_task_id, project_id)?;
    let refused = |message: &str| Err(TaskError::new("invalid_transition", message));
    if task_id == into_task_id {
        return Err(invalid("una card non si fonde con se stessa")); // allow-italian
    }
    if truthy(&loser, "archived") || truthy(&winner, "archived") {
        return refused("una card archiviata non si fonde"); // allow-italian
    }
    if raw(&loser, "project_id") != raw(&winner, "project_id") {
        return refused("le due card stanno su board diverse"); // allow-italian
    }
    // A live agent works a worktree bound to this card.
    if truthy(&loser, "assigned_topic_id") || is_agent_working(text(&loser, "dispatch_state").as_deref()) {
        return refused("la card ha un agente vivo: falla arrivare in review, o parcheggiala, prima di fonderla"); // allow-italian
    }
    // The survivor inside the branch that goes away would be its own parent.
    let inside = one(
        svc.db,
        "WITH RECURSIVE subtree(id) AS (SELECT id FROM tasks WHERE id = ? UNION ALL \
         SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id) \
         SELECT COUNT(*) AS c FROM subtree WHERE id = ?",
        &[&task_id, &into_task_id],
    )?;
    if inside.and_then(|r| int(&r, "c")).unwrap_or(0) > 0 {
        return refused("la superstite e' un sottotask della card da fondere: fondi al contrario"); // allow-italian
    }

    // The survivor and whoever is in its own waiting chain are not repointed:
    // that would close a ring nobody leaves.
    let mut kept = vec![into_task_id.to_string()];
    let mut queue = deps::blocker_ids(svc, into_task_id)?;
    while let Some(id) = queue.pop() {
        if !kept.contains(&id) {
            queue.extend(deps::blocker_ids(svc, &id)?);
            kept.push(id);
        }
    }
    let kept = id_param(kept.iter().map(String::as_str));

    let ts = svc.ports.now();
    let change = || -> Result<Moved> {
        let children = run(svc.db, "UPDATE tasks SET parent_task_id = ?, updated_at = ? WHERE parent_task_id = ?", &[&into_task_id, &ts, &task_id])?;
        // Comments keep their `created_at`: the thread stays in order.
        let comments = run(svc.db, "UPDATE task_comments SET task_id = ? WHERE task_id = ?", &[&into_task_id, &task_id])?;
        let blockers = run(
            svc.db,
            "UPDATE tasks SET blocked_by_task_id = ?, updated_at = ? \
             WHERE blocked_by_task_id = ? AND archived = 0 AND id NOT IN (SELECT value FROM json_each(?))",
            &[&into_task_id, &ts, &task_id, &kept],
        )?;
        let extra = run(
            svc.db,
            "UPDATE OR IGNORE task_blockers SET blocker_id = ? WHERE blocker_id = ? AND task_id NOT IN (SELECT value FROM json_each(?))",
            &[&into_task_id, &task_id, &kept],
        )?;
        run(svc.db, "DELETE FROM task_blockers WHERE blocker_id = ? AND (task_id = ? OR task_id NOT IN (SELECT value FROM json_each(?)))", &[&task_id, &into_task_id, &kept])?;
        let blockers = blockers + extra;
        // The survivor waited for the card it absorbs: nothing is left to wait for.
        run(svc.db, "UPDATE tasks SET blocked_by_task_id = NULL, updated_at = ? WHERE id = ? AND blocked_by_task_id = ?", &[&ts, &into_task_id, &task_id])?;
        // After the children left: the cascade would archive them.
        archive_subtree(svc, task_id, &ts)?;
        settle_review_approval(svc, task_id, "expired", "system", &ts, None);
        run(svc.db, "UPDATE tasks SET updated_at = ? WHERE id = ?", &[&ts, &into_task_id])?;
        Ok(Moved { children, comments, blockers })
    };
    // A savepoint, so it also nests inside a caller's transaction.
    svc.db.execute_batch("SAVEPOINT task_merge")?;
    let moved = change();
    if moved.is_err() {
        svc.db.execute_batch("ROLLBACK TO task_merge")?;
    }
    svc.db.execute_batch("RELEASE task_merge")?;
    let moved = moved?;

    let short = |id: &str| js_text::head(id, 8);
    let also = match moved.blockers {
        0 => String::new(),
        1 => " Anche 1 card che aspettava quella ora aspetta questa.".to_string(), // allow-italian
        n => format!(" Anche {n} card che aspettavano quella ora aspettano questa."), // allow-italian
    };
    let title = |row: &Row| text(row, "text").unwrap_or_default();
    add_note(
        svc,
        into_task_id,
        by,
        &format!("Assorbita la card {}, «{}». Commenti e sottotask sono qui.{also}", short(task_id), title(&loser)), // allow-italian
    );
    // `mergedIntoNote` (`shared/card-merge-note.ts`): the card tools read it back.
    add_note(svc, task_id, by, &format!("Fusa nella card {}, «{}».", short(into_task_id), title(&winner))); // allow-italian

    let survivor = mapping::with_subtask_counts(svc, vec![mapping::task_by_id(svc, into_task_id)?])?
        .pop()
        .ok_or_else(|| not_found(into_task_id))?;
    Ok(MergeOutcome {
        survivor,
        merged: mapping::task_by_id(svc, task_id)?,
        moved_comments: moved.comments as i64,
        moved_children: moved.children as i64,
        moved_blockers: moved.blockers as i64,
    })
}

/// `setDeliveryBranch`: only the address of the branch, kept before the folder
/// that names it goes away.
pub(crate) fn set_delivery_branch(svc: &TaskService, task_id: &str, branch: &str) -> Result<()> {
    let sql = format!("UPDATE tasks SET past_delivery_branches = {REMEMBER_REPLACED_BRANCH}, delivery_branch = ?1 WHERE id = ?2");
    run(svc.db, &sql, &[&branch, &task_id])?;
    Ok(())
}

/// `recordLandingState`. `witnessed` is only ever raised here: an absent one is
/// not a "no".
pub(crate) fn keep_remote_branch(svc: &TaskService, task_id: &str, keep: bool) -> Result<()> {
    run(svc.db, "UPDATE tasks SET keep_remote_branch = ? WHERE id = ?", &[&i64::from(keep), &task_id])?;
    Ok(())
}

pub(crate) fn record_landing_state(svc: &TaskService, task_id: &str, state: &str, checked_at: &str, witnessed: bool) -> Result<()> {
    // Read before the update: the mark is written once.
    let before = match state {
        "landed" => get_task_row(svc, task_id)?.and_then(|r| text(&r, "landing_state")),
        _ => None,
    };
    let seen = if witnessed { ", landing_witnessed = 1" } else { "" };
    let sql = format!("UPDATE tasks SET landing_state = ?, landing_checked_at = ?{seen} WHERE id = ?");
    run(svc.db, &sql, &[&state, &checked_at, &task_id])?;
    if state == "landed" && before.as_deref() != Some("landed") {
        // `recordPathEvent`: the measure never breaks the land it watches.
        let mark = run(
            svc.db,
            "INSERT INTO activity_log (id, timestamp, category, level, title, entity_type, entity_id) \
             VALUES (?, ?, 'landing-path', 'info', 'landed', 'task', ?)",
            &[&svc.ports.uuid(), &svc.ports.now(), &task_id],
        );
        if let Err(error) = mark {
            eprintln!("[landing-path] mark not written: {error}");
        }
    }
    Ok(())
}

/// `proposeDeploy`: the card keeps the command; it never starts by itself.
pub(crate) fn propose_deploy(svc: &TaskService, task_id: &str, command: &str) -> Result<Option<Task>> {
    let Some(row) = get_task_row(svc, task_id)? else { return Ok(None) };
    let command = js_text::trim(command);
    if command.is_empty() {
        return mapping::row_to_task(svc, &row).map(Some);
    }
    run(
        svc.db,
        "UPDATE tasks SET deploy_state = 'proposed', deploy_command_at_propose = ?, updated_at = ? WHERE id = ?",
        &[&command, &svc.ports.now(), &task_id],
    )?;
    // The proposal stands whether or not the comment does.
    let _ = comments::add_comment(
        svc,
        &AddCommentArgs {
            task_id: task_id.into(),
            author: "system".into(),
            content: format!(
                "Board configurata per il deploy: `{command}`. Non parte da solo: conferma con il bottone qui sotto per lanciarlo nel checkout main." // allow-italian
            ),
            question_options: Some(vec![DEPLOY_ACTION_LABEL.to_string()]),
            ..Default::default()
        },
    );
    mapping::task_by_id(svc, task_id).map(Some)
}

/// `beginDeploy`: claims the run once; `None` when nothing is proposed.
pub(crate) fn begin_deploy(svc: &TaskService, task_id: &str) -> Result<Option<String>> {
    let Some(row) = get_task_row(svc, task_id)? else { return Ok(None) };
    let stored = text(&row, "deploy_command_at_propose").unwrap_or_default();
    let command = js_text::trim(&stored);
    if command.is_empty() {
        return Ok(None);
    }
    let claimed = run(
        svc.db,
        "UPDATE tasks SET deploy_state = 'running', updated_at = ? WHERE id = ? AND deploy_state = 'proposed'",
        &[&svc.ports.now(), &task_id],
    )?;
    Ok((claimed == 1).then(|| command.to_string()))
}

/// `finishDeploy`.
pub(crate) fn finish_deploy(svc: &TaskService, task_id: &str, ok: bool, detail: &str) -> Result<Task> {
    get_task_row(svc, task_id)?.ok_or_else(|| not_found(task_id))?;
    let state = if ok { "deployed" } else { "failed" };
    run(svc.db, "UPDATE tasks SET deploy_state = ?, updated_at = ? WHERE id = ?", &[&state, &svc.ports.now(), &task_id])?;
    let said = if ok { "Deploy eseguito." } else { "Deploy fallito." }; // allow-italian
    let _ = comments::add_comment(
        svc,
        &AddCommentArgs { task_id: task_id.into(), author: "system".into(), content: format!("{said}\n\n{detail}"), ..Default::default() },
    );
    mapping::task_by_id(svc, task_id)
}

#[cfg(test)]
mod tests;
