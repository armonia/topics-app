//! `tasks/worktree.ts`: the session, the worktree usage and the node run of a card.

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params_from_iter, types::Value as Sql};

use super::core::*;
use super::mapping::task_by_id;
use crate::api::*;

/// `bindTopic`: the card takes a session. A fresh one inherits the open steps
/// of the previous attempt and starts its retry budget again.
pub(crate) fn bind_topic(svc: &TaskService, task_id: &str, topic_id: &str, fresh_session: bool, own_chat: bool) -> Result<Task> {
    let row = get_task_row(svc, task_id)?.ok_or_else(|| not_found(task_id))?;
    let old = truthy_text(&row, "assigned_topic_id");
    if let Some(old) = old.filter(|old| fresh_session && old != topic_id) {
        inherit_steps(svc, task_id, topic_id, &old)?;
    }
    let attempts = if fresh_session { ", dispatch_attempts = 1" } else { "" };
    let ts = svc.ports.now();
    run(svc.db, &format!("UPDATE tasks SET assigned_topic_id = ?, chat_id = ?{attempts}, updated_at = ? WHERE id = ?"), &[&topic_id, &topic_id, &ts, &task_id])?;
    if own_chat {
        run(
            svc.db,
            "UPDATE tasks SET topic_id = ?1 WHERE id = ?2 AND NOT EXISTS (SELECT 1 FROM tasks WHERE topic_id = ?1 AND id <> ?2)",
            &[&topic_id, &task_id],
        )?;
    }
    crate::ports::WorktreePorts::mark_system_chat(svc.ports, svc.db, topic_id, "task");
    task_by_id(svc, task_id)
}

fn inherit_steps(svc: &TaskService, task_id: &str, topic_id: &str, old_topic_id: &str) -> Result<()> {
    let ts = svc.ports.now();
    let stale = || -> Result<Vec<Row>> {
        Ok(rows(
            svc.db,
            "WITH RECURSIVE subtree(id) AS (SELECT id FROM tasks WHERE id = ? UNION ALL \
             SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id) \
             SELECT t.id, t.text, t.status FROM tasks t WHERE t.id IN (SELECT id FROM subtree WHERE id != ?) \
             AND t.created_by_topic_id = ? AND t.archived = 0 ORDER BY t.kanban_order ASC",
            &[&task_id, &task_id, &old_topic_id],
        )?)
    };
    let done = |r: &Row| text(r, "status").as_deref() == Some("done");
    let mut archived = 0;
    for child in stale()?.iter().filter(|r| done(r)) {
        let id = text(child, "id").unwrap_or_default();
        // A step another open card waits on stays.
        if assert_no_live_dependents(svc, &id, &[], false).is_err() {
            continue;
        }
        archive_subtree(svc, &id, &ts)?;
        archived += 1;
    }
    let found = stale()?;
    let inherited: Vec<&Row> = found.iter().filter(|r| !done(r)).collect();
    for child in &inherited {
        let id = text(child, "id").unwrap_or_default();
        let status = text(child, "status").unwrap_or_default();
        run(
            svc.db,
            "UPDATE tasks SET status = 'todo', created_by_topic_id = ?, dispatch_state = NULL, \
             dispatch_error = NULL, dispatch_attempts = 0, dispatch_deferred_until = NULL, updated_at = ? WHERE id = ?",
            &[&topic_id, &ts, &id],
        )?;
        if status != "todo" {
            log_status(svc, &id, &status, "todo", "system", None, None);
        }
        if status == "review" {
            settle_review_approval(svc, &id, "expired", "system", &ts, None);
        }
    }
    if archived == 0 && inherited.is_empty() {
        return Ok(());
    }
    let mut lines = vec!["Sessione cambiata: l'agente che lavora su questa card è un altro.".to_string()];
    if archived > 0 {
        let what = if archived == 1 { "sottotask completato archiviato" } else { "sottotask completati archiviati" };
        lines.push(format!("{archived} {what}: segnavano lavoro del tentativo precedente, che non esiste piu'."));
    }
    if !inherited.is_empty() {
        let n = inherited.len();
        let what = if n == 1 { "sottotask incompleto ereditato" } else { "sottotask incompleti ereditati" };
        lines.push(format!("{n} {what} dal nuovo agente: rimessi in todo, sono il piano che il tentativo precedente lascia."));
        lines.push(inherited.iter().map(|c| format!("- {}", text(c, "text").unwrap_or_default())).collect::<Vec<_>>().join("\n"));
    }
    // Best effort: the note never blocks the bind.
    let _ = crate::service::comments::add_comment(
        svc,
        &AddCommentArgs { task_id: task_id.into(), author: "system".into(), content: lines.join("\n"), ..Default::default() },
    );
    Ok(())
}

/// `Math.max(0, Math.trunc(x || 0))`.
fn whole(args: &Value, key: &str) -> i64 {
    args[key].as_f64().filter(|n| n.is_finite()).map(|n| n.trunc().max(0.0) as i64).unwrap_or(0)
}

fn task_id_of(args: &Value) -> &str {
    args["taskId"].as_str().unwrap_or_default()
}

pub(crate) fn record_agent_usage(svc: &TaskService, args: &Value) -> Result<Task> {
    let task_id = task_id_of(args);
    get_task_row(svc, task_id)?.ok_or_else(|| not_found(task_id))?;
    run(
        svc.db,
        "UPDATE tasks SET agent_ms = agent_ms + ?, agent_tokens = agent_tokens + ?, agent_cache_read_tokens = agent_cache_read_tokens + ?, updated_at = ? WHERE id = ?",
        &[&whole(args, "addMs"), &whole(args, "addTokens"), &whole(args, "addCacheReadTokens"), &svc.ports.now(), &task_id],
    )?;
    task_by_id(svc, task_id)
}

pub(crate) fn raise_agent_usage(svc: &TaskService, args: &Value) -> Result<Task> {
    let task_id = task_id_of(args);
    get_task_row(svc, task_id)?.ok_or_else(|| not_found(task_id))?;
    if !args["costCents"].is_null() || !args["unpricedCostTokens"].is_null() {
        let cents = whole(args, "costCents");
        let unpriced = whole(args, "unpricedCostTokens");
        let number = |sql: &str, key: &str| -> Result<i64> { Ok(one(svc.db, sql, &[&task_id])?.and_then(|r| int(&r, key)).unwrap_or(0).max(0)) };
        let before = number("SELECT COALESCE(agent_cost_cents, 0) AS c FROM tasks WHERE id = ?", "c")?;
        run(svc.db, "UPDATE tasks SET agent_cost_cents = MAX(COALESCE(agent_cost_cents, 0), ?) WHERE id = ?", &[&cents, &task_id])?;
        let delta = (cents - before).max(0);
        let seen = if unpriced > 0 { number("SELECT COALESCE(SUM(unpriced_cost_tokens), 0) AS u FROM agent_spend WHERE task_id = ?", "u")? } else { 0 };
        let delta_unpriced = (unpriced - seen).max(0);
        if delta > 0 || delta_unpriced > 0 {
            run(svc.db, "INSERT INTO agent_spend (task_id, at, cents, unpriced_cost_tokens) VALUES (?, ?, ?, ?)", &[&task_id, &svc.ports.now(), &delta, &delta_unpriced])?;
        }
    }
    run(
        svc.db,
        "UPDATE tasks SET agent_tokens = MAX(COALESCE(agent_tokens, 0), ?), agent_cache_read_tokens = MAX(COALESCE(agent_cache_read_tokens, 0), ?), updated_at = ? WHERE id = ?",
        &[&whole(args, "tokens"), &whole(args, "cacheReadTokens"), &svc.ports.now(), &task_id],
    )?;
    task_by_id(svc, task_id)
}

fn node_column(svc: &TaskService, task_id: &str, column: &str) -> Result<Option<String>> {
    let row = one(svc.db, &format!("SELECT {column} AS v FROM tasks WHERE id = ?"), &[&task_id])?;
    Ok(row.and_then(|r| text(&r, "v")))
}

pub(crate) fn node_run_of(svc: &TaskService, task_id: &str) -> Result<Option<String>> {
    node_column(svc, task_id, "node_run_id")
}

pub(crate) fn node_run_briefed_at(svc: &TaskService, task_id: &str) -> Result<Option<String>> {
    node_column(svc, task_id, "node_run_briefed_at")
}

pub(crate) fn set_node_run(svc: &TaskService, task_id: &str, run_id: Option<&str>, briefed_at: Option<&str>) -> Result<()> {
    let open = run_id.is_some_and(|r| !r.is_empty());
    let briefed = briefed_at.filter(|_| open);
    run(svc.db, "UPDATE tasks SET node_run_id = ?, node_run_open = ?, node_run_briefed_at = ? WHERE id = ?", &[&run_id, &(open as i64), &briefed, &task_id])?;
    Ok(())
}

pub(crate) fn node_run_is_open(svc: &TaskService, task_id: &str) -> Result<bool> {
    Ok(one(svc.db, "SELECT node_run_open FROM tasks WHERE id = ?", &[&task_id])?.is_some_and(|r| int(&r, "node_run_open") == Some(1)))
}

pub(crate) fn close_node_run(svc: &TaskService, task_id: &str) -> Result<()> {
    run(svc.db, "UPDATE tasks SET node_run_open = 0 WHERE id = ?", &[&task_id])?;
    Ok(())
}

pub(crate) fn retired_node_runs(svc: &TaskService) -> Result<Vec<Value>> {
    let found = rows(
        svc.db,
        "SELECT id, node_run_id, machine_id, delegated_start_capability_id FROM tasks \
         WHERE node_run_id IS NOT NULL AND (status = 'done' OR COALESCE(archived, 0) = 1)",
        &[],
    )?;
    Ok(found
        .iter()
        .map(|r| {
            json!({ "taskId": raw(r, "id"), "runId": raw(r, "node_run_id"), "machineId": raw(r, "machine_id"), "capabilityId": raw(r, "delegated_start_capability_id") })
        })
        .collect())
}

/// `setModel`. A new model forgets the effort chosen for the old one.
pub(crate) fn set_model(svc: &TaskService, task_id: &str, model: Option<&str>, effort: Patch<&str>) -> Result<Task> {
    let row = get_task_row(svc, task_id)?.ok_or_else(|| not_found(task_id))?;
    let model = model.filter(|m| !m.is_empty());
    let value = |v: Option<&str>| v.map_or(Sql::Null, |s| Sql::Text(s.into()));
    let mut sets = vec!["model = ?", "updated_at = ?"];
    let mut params = vec![value(model), Sql::Text(svc.ports.now())];
    match effort {
        Some(effort) => {
            if let Some(effort) = effort.filter(|e| !VALID_EFFORT.contains(e) || *e == "auto") {
                return Err(invalid(format!("invalid task model effort: {effort}")));
            }
            sets.insert(1, "model_effort = ?");
            params.insert(1, value(effort));
        }
        None if model != text(&row, "model").as_deref() => sets.insert(1, "model_effort = NULL"),
        None => {}
    }
    params.push(Sql::Text(task_id.into()));
    svc.db.execute(&format!("UPDATE tasks SET {} WHERE id = ?", sets.join(", ")), params_from_iter(params))?;
    task_by_id(svc, task_id)
}
