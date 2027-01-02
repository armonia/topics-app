//! The reads of the board service (`tasks.ts`, and the read-only methods of
//! `tasks/status.ts`).

use serde_json::{json, Value};
use topics_server_core::rusqlite::ToSql;

use super::core::*;
use super::family;
use super::mapping::{row_to_comment, row_to_task, rows_to_tasks, task_by_id, with_subtask_counts};
use crate::api::*;
use crate::pure::board::TASK_STATUSES;
use crate::pure::board_feed::PROJECT_LIST_OMITTED_TASK_FIELDS;
use crate::pure::js_text;
use crate::pure::task_countdown::HISTORY_CAP;
use crate::pure::task_labels::is_task_label;
use topics_server_shared::server::message_route::CommentSenders;
use crate::pure::task_similarity::{find_neighbours, normalize_task_text, NeighbourOptions, SimilarTask};

/// The description head a list row carries instead of the whole text.
const PREVIEW_SQL_CHARS: usize = 800;
/// Columns nobody reads off a card of the board feed.
const COLUMNS_WITH_NO_READER: [&str; 5] = ["interrupted_by", "interrupted_notified_at", "nudge_claimed_at", "nudge_fingerprint", "nudge_repeats"];

fn cards(svc: &TaskService, found: &[Row]) -> Result<Vec<Task>> {
    with_subtask_counts(svc, rows_to_tasks(svc, found)?)
}

/// A card as the write paths read it, when `id` names one.
fn card_of(svc: &TaskService, found: Option<Row>) -> Result<Option<Task>> {
    match found.and_then(|r| text(&r, "id")) {
        Some(id) => task_by_id(svc, &id).map(Some),
        None => Ok(None),
    }
}

fn counted(svc: &TaskService, row: &Row) -> Result<Option<Task>> {
    Ok(with_subtask_counts(svc, vec![row_to_task(svc, row)?])?.into_iter().next())
}

pub(crate) fn card(svc: &TaskService, task_id: &str) -> Result<Option<Task>> {
    get_task_row(svc, task_id)?.map_or(Ok(None), |row| counted(svc, &row))
}

pub(crate) fn get(svc: &TaskService, task_id: &str, project_id: Option<&str>) -> Result<Option<TaskDetail>> {
    let Some(row) = get_task_row(svc, task_id)? else { return Ok(None) };
    if project_id.is_some_and(|p| !p.is_empty() && text(&row, "project_id").as_deref() != Some(p)) {
        return Ok(None);
    }
    let Some(task) = counted(svc, &row)? else { return Ok(None) };
    let comments = rows(svc.db, "SELECT * FROM task_comments WHERE task_id = ? ORDER BY created_at ASC", &[&task_id])?;
    let mut senders = CommentSenders::default();
    let comments = comments
        .iter()
        .map(|r| {
            let comment = row_to_comment(svc, r);
            let sender = senders.of(svc.db, Some(&comment.author));
            TaskComment { sender, ..comment }
        })
        .collect();
    let children = rows(svc.db, "SELECT * FROM tasks WHERE parent_task_id = ? AND archived = 0 ORDER BY kanban_order ASC", &[&task_id])?;
    Ok(Some(TaskDetail { task, comments, children: cards(svc, &children)? }))
}

pub(crate) fn cards_by_ids(svc: &TaskService, ids: &[String]) -> Result<Vec<Task>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let found = rows(svc.db, "SELECT * FROM tasks WHERE id IN (SELECT value FROM json_each(?))", &[&id_param(ids)])?;
    cards(svc, &found)
}

pub(crate) fn framing_mark(svc: &TaskService, task_id: &str) -> Result<Option<Value>> {
    let Some(row) = one(svc.db, "SELECT text, priority_auto FROM tasks WHERE id = ?", &[&task_id])? else { return Ok(None) };
    let count = |sql: &str| -> Result<i64> { Ok(one(svc.db, sql, &[&task_id])?.and_then(|r| int(&r, "n")).unwrap_or(0)) };
    let words = count(
        "SELECT COUNT(*) AS n FROM task_comments WHERE task_id = ? AND author != 'system' AND kind NOT IN ('status', 'review-note', 'service', 'delivery')",
    )?;
    let kids = count("SELECT COUNT(*) AS n FROM tasks WHERE parent_task_id = ? AND archived = 0")?;
    let auto = row.get("priority_auto").is_none_or(Value::is_null) || truthy(&row, "priority_auto");
    Ok(Some(json!({ "text": raw(&row, "text"), "priorityAuto": auto, "marks": words + kids })))
}

/// The WHERE of a list: clauses and their parameters, in order.
#[derive(Default, Clone)]
struct Filter {
    clauses: Vec<String>,
    params: Vec<Value>,
    boards: Option<Vec<String>>,
}

fn marks(n: usize) -> String {
    vec!["?"; n].join(", ")
}

fn list_filter(svc: &TaskService, input: &ListTasksInput, project_id: Option<&str>, children: bool, json_family: bool) -> Result<Option<Filter>> {
    let archived = input.archived == Some(true);
    let mut f = Filter { clauses: vec![if archived { "archived = 1" } else { "archived = 0" }.into()], ..Default::default() };
    if input.scope == "project" {
        let Some(project) = project_id.filter(|p| !p.is_empty()) else { return Err(invalid("scope=project requires projectId")) };
        let boards = if children { family::merged_board_ids(&family::load(svc.db), project) } else { vec![project.to_string()] };
        if json_family {
            f.clauses.push("project_id IN (SELECT value FROM json_each(?))".into());
            f.params.push(id_param(&boards).into());
        } else if boards.len() > 1 {
            f.clauses.push(format!("project_id IN ({})", marks(boards.len())));
            f.params.extend(boards.iter().map(|b| Value::from(b.as_str())));
        } else {
            f.clauses.push("project_id = ?".into());
            f.params.push(project.into());
        }
        f.boards = Some(boards);
    }
    if let Some(status) = &input.status {
        if !TASK_STATUSES.contains(&status.as_str()) {
            return Err(invalid(format!("invalid status \"{status}\"")));
        }
        f.clauses.push("status = ?".into());
        f.params.push(status.as_str().into());
    }
    if let Some(chip) = &input.dispatch_state {
        f.clauses.push("dispatch_state = ?".into());
        f.params.push(chip.as_str().into());
    }
    if let Some(ids) = &input.ids {
        if ids.is_empty() {
            return Ok(None);
        }
        f.clauses.push("id IN (SELECT value FROM json_each(?))".into());
        f.params.push(id_param(ids).into());
    }
    if input.roots_only == Some(true) {
        f.clauses.push(
            if archived {
                "(parent_task_id IS NULL OR parent_task_id IN (SELECT id FROM tasks WHERE archived = 0))"
            } else if input.include_orphan_subtasks == Some(true) {
                "(parent_task_id IS NULL OR (status != 'done' AND NOT EXISTS (\
                 SELECT 1 FROM tasks p WHERE p.id = tasks.parent_task_id AND p.archived = 0 AND p.status != 'done')))"
            } else {
                "parent_task_id IS NULL"
            }
            .into(),
        );
    }
    let labels: Vec<&String> = input.labels.iter().flatten().filter(|l| is_task_label(l)).collect();
    if !labels.is_empty() {
        f.clauses.push(format!(
            "id IN (SELECT task_id FROM task_labels WHERE label IN ({}) GROUP BY task_id HAVING COUNT(DISTINCT label) = ?)",
            marks(labels.len())
        ));
        f.params.extend(labels.iter().map(|l| Value::from(l.as_str())));
        f.params.push(labels.len().into());
    }
    Ok(Some(f))
}

fn own_filter(svc: &TaskService, input: &ListTasksInput, json_family: bool) -> Result<Option<Filter>> {
    list_filter(svc, input, input.project_id.as_deref(), input.include_child_boards == Some(true), json_family)
}

/// The done cards with the newest spent time per board, for the estimate.
fn history_cut(svc: &TaskService, input: &ListTasksInput, boards: Option<&[String]>, done_where: &str, done_params: &[Value]) -> Result<(String, Vec<Value>)> {
    const ORDER: &str = "ORDER BY completed_at IS NULL, completed_at DESC, kanban_order ASC";
    let Some(boards) = boards else {
        let clause = format!(
            "id IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id {ORDER}) AS nth \
             FROM tasks WHERE {done_where} AND agent_ms > 0) WHERE nth <= ?)"
        );
        let mut params = done_params.to_vec();
        params.push(HISTORY_CAP.into());
        return Ok((clause, params));
    };
    let mut parts = Vec::new();
    let mut params = Vec::new();
    for board in boards {
        let one = list_filter(svc, input, Some(board), false, false)?.unwrap_or_default();
        let mut clauses = one.clauses;
        clauses.extend(["status = 'done'".to_string(), "agent_ms > 0".to_string()]);
        parts.push(format!("SELECT id FROM (SELECT id FROM tasks WHERE {} {ORDER} LIMIT ?)", clauses.join(" AND ")));
        params.extend(one.params);
        params.push(HISTORY_CAP.into());
    }
    Ok((format!("id IN ({})", parts.join(" UNION ALL ")), params))
}

/// `WHERE`, its parameters and the order; `None` when nothing can match.
fn list_query(svc: &TaskService, input: &ListTasksInput) -> Result<Option<(String, Vec<Value>, &'static str)>> {
    let Some(mut f) = own_filter(svc, input, false)? else { return Ok(None) };
    let done_limit = input.done_limit.filter(|n| *n >= 0);
    if let Some(limit) = done_limit {
        if input.keep_read_done != Some(true) {
            let mut plain = vec![if input.archived == Some(true) { "archived = 1" } else { "archived = 0" }, "status = 'done'"];
            let mut plain_params = Vec::new();
            if input.scope == "project" {
                if let Some(project) = input.project_id.as_deref().filter(|p| !p.is_empty()) {
                    plain.push("project_id = ?");
                    plain_params.push(Value::from(project));
                }
            }
            f.clauses.push(format!(
                "(status != 'done' OR id IN (SELECT id FROM tasks WHERE {} ORDER BY COALESCE(completed_at, updated_at) DESC LIMIT ?))",
                plain.join(" AND ")
            ));
            f.params.extend(plain_params);
            f.params.push(limit.into());
        } else {
            let done = own_filter(svc, input, true)?.unwrap_or_default();
            let open = own_filter(svc, input, false)?.unwrap_or_default();
            let done_where = done.clauses.iter().map(String::as_str).chain(["status = 'done'"]).collect::<Vec<_>>().join(" AND ");
            let (history, history_params) = history_cut(svc, input, done.boards.as_deref(), &done_where, &done.params)?;
            let steps_where =
                open.clauses.iter().map(String::as_str).chain(["status != 'done'", "parent_task_id IS NOT NULL"]).collect::<Vec<_>>().join(" AND ");
            f.clauses.push(format!(
                "(status != 'done' OR id IN (SELECT id FROM tasks WHERE {done_where} ORDER BY COALESCE(completed_at, updated_at) DESC LIMIT ?) \
                 OR (landing_state = 'unlanded' AND delivery_commit IS NOT NULL AND delivery_commit != '') \
                 OR id IN (SELECT parent_task_id FROM tasks WHERE {steps_where}) OR {history})"
            ));
            f.params.extend(done.params);
            f.params.push(limit.into());
            f.params.extend(open.params);
            f.params.extend(history_params);
        }
    }
    let order = if input.scope == "all" { "updated_at DESC" } else { "kanban_order ASC" };
    Ok(Some((format!("WHERE {}", f.clauses.join(" AND ")), f.params, order)))
}

/// Every column but the fat ones, asked to the database so a new migration
/// shows up by itself.
fn list_columns(svc: &TaskService, with_description: bool) -> String {
    let waits = if svc.ports.owner_names().is_empty() {
        "NULL AS description_waits"
    } else {
        "CASE WHEN description LIKE '%aspetta:%' THEN description END AS description_waits"
    };
    let preview = format!("substr(description, 1, {PREVIEW_SQL_CHARS}) AS description_preview, {waits}");
    let names: Vec<String> = columns(svc.db, "tasks")
        .into_iter()
        .filter(|n| n != "checks_json" && (with_description || n != "description") && !COLUMNS_WITH_NO_READER.contains(&n.as_str()))
        .collect();
    if names.is_empty() {
        format!("*, {preview}")
    } else {
        format!("{}, {preview}", names.join(", "))
    }
}

/// A JSON parameter as SQLite takes it from Bun.
fn bound(value: &Value) -> Box<dyn ToSql> {
    match value {
        Value::String(s) => Box::new(s.clone()),
        Value::Number(n) => match n.as_i64() {
            Some(i) => Box::new(i),
            None => Box::new(n.as_f64()),
        },
        Value::Bool(b) => Box::new(*b),
        _ => Box::new(Option::<String>::None),
    }
}

fn filtered(svc: &TaskService, sql: &str, params: &[Value]) -> Result<Vec<Row>> {
    let owned: Vec<Box<dyn ToSql>> = params.iter().map(bound).collect();
    let refs: Vec<&dyn ToSql> = owned.iter().map(|p| p.as_ref()).collect();
    Ok(rows(svc.db, sql, &refs)?)
}

pub(crate) fn list(svc: &TaskService, input: &ListTasksInput) -> Result<Vec<Task>> {
    let Some((clause, params, order)) = list_query(svc, input)? else { return Ok(Vec::new()) };
    let columns = list_columns(svc, input.with_description == Some(true));
    let found = filtered(svc, &format!("SELECT {columns} FROM tasks {clause} ORDER BY {order}"), &params)?;
    cards(svc, &found)
}

/// The cards of a board as `JSON.stringify` writes them, without the fields its
/// list does not carry. As text: the objects of a long board cost more to build
/// and drop than the queries behind them.
pub(crate) fn project_list_json(svc: &TaskService, input: &ListTasksInput) -> Result<String> {
    super::list_json::cards_json(&list(svc, input)?, &PROJECT_LIST_OMITTED_TASK_FIELDS)
}

pub(crate) fn count_done(svc: &TaskService, input: &ListTasksInput) -> Result<i64> {
    let input = ListTasksInput { done_limit: None, ..input.clone() };
    let Some(f) = own_filter(svc, &input, false)? else { return Ok(0) };
    let clause = f.clauses.iter().map(String::as_str).chain(["status = 'done'"]).collect::<Vec<_>>().join(" AND ");
    let found = filtered(svc, &format!("SELECT COUNT(*) AS n FROM tasks WHERE {clause}"), &f.params)?;
    Ok(found.first().and_then(|r| int(r, "n")).unwrap_or(0))
}

pub(crate) fn find_duplicates(
    svc: &TaskService,
    project_id: &str,
    text_: &str,
    exclude_task_id: Option<&str>,
    limit: Option<usize>,
    roots_only: bool,
) -> Result<Vec<Value>> {
    let body = js_text::trim(text_);
    if body.is_empty() || project_id.is_empty() {
        return Ok(Vec::new());
    }
    let roots = if roots_only { "AND parent_task_id IS NULL" } else { "" };
    let sql = format!("SELECT id, text, created_at FROM tasks WHERE project_id = ? AND archived = 0 AND id != ? {roots}");
    let found = rows(svc.db, &sql, &[&project_id, &exclude_task_id.unwrap_or("")])?;
    let candidates: Vec<SimilarTask> = found
        .iter()
        .map(|r| SimilarTask {
            id: text(r, "id").unwrap_or_default(),
            text: text(r, "text").unwrap_or_default(),
            description: None,
            created_at: text(r, "created_at"),
        })
        .collect();
    let options = NeighbourOptions { limit, ..Default::default() };
    Ok(find_neighbours(body, &candidates, &options)
        .iter()
        .map(|n| {
            json!({
                "task": { "id": n.task.id, "text": n.task.text, "createdAt": n.task.created_at },
                "score": n.score,
                "duplicate": n.duplicate,
            })
        })
        .collect())
}

pub(crate) fn find_open_twin(
    svc: &TaskService,
    project_id: &str,
    text_: Option<&str>,
    idempotency_key: Option<&str>,
    fingerprint: Option<&str>,
    roots_only: bool,
) -> Result<Option<Task>> {
    let body = js_text::trim(text_.unwrap_or(""));
    let cause = js_text::trim(fingerprint.unwrap_or(""));
    let key = idempotency_key.filter(|k| !k.is_empty());
    if project_id.is_empty() || (body.is_empty() && key.is_none() && cause.is_empty()) {
        return Ok(None);
    }
    let open = "project_id = ? AND archived = 0 AND status != 'done'";
    let roots = if roots_only { " AND parent_task_id IS NULL" } else { "" };
    if !cause.is_empty() {
        let sql = format!("SELECT id FROM tasks WHERE {open}{roots} AND fingerprint = ? ORDER BY created_at ASC LIMIT 1");
        if let Some(hit) = one(svc.db, &sql, &[&project_id, &cause])? {
            return card_of(svc, Some(hit));
        }
    }
    if let Some(key) = key {
        let sql = format!("SELECT id FROM tasks WHERE {open}{roots} AND claude_task_id = ?");
        if let Some(hit) = one(svc.db, &sql, &[&project_id, &key])? {
            return card_of(svc, Some(hit));
        }
    }
    let wanted = if body.is_empty() { String::new() } else { normalize_task_text(body) };
    if wanted.is_empty() {
        return Ok(None);
    }
    let sql = format!("SELECT id, text FROM tasks WHERE {open}{roots} ORDER BY created_at ASC");
    let hit = rows(svc.db, &sql, &[&project_id])?.into_iter().find(|r| normalize_task_text(&text(r, "text").unwrap_or_default()) == wanted);
    card_of(svc, hit)
}

pub(crate) fn find_closed_twin(svc: &TaskService, project_id: &str, fingerprint: &str, since_ms: i64, roots_only: bool) -> Result<Option<Task>> {
    let cause = js_text::trim(fingerprint);
    if project_id.is_empty() || cause.is_empty() {
        return Ok(None);
    }
    let since = topics_server_core::js::iso_time(since_ms);
    let roots = if roots_only { " AND parent_task_id IS NULL" } else { "" };
    let sql = format!(
        "SELECT id FROM tasks WHERE project_id = ? AND archived = 0 AND status = 'done' AND (done_actor IS NULL OR done_actor <> 'human') \
         AND fingerprint = ? AND completed_at >= ?{roots} ORDER BY completed_at DESC LIMIT 1"
    );
    let hit = one(svc.db, &sql, &[&project_id, &cause, &since])?;
    card_of(svc, hit)
}

pub(crate) fn is_archived(svc: &TaskService, task_id: &str) -> Result<bool> {
    Ok(one(svc.db, "SELECT archived FROM tasks WHERE id = ?", &[&task_id])?.is_some_and(|r| truthy(&r, "archived")))
}

pub(crate) fn bound_root_of(svc: &TaskService, task_id: &str) -> Result<Option<Task>> {
    let hit = one(
        svc.db,
        "WITH RECURSIVE chain(id, parent, topic, depth) AS (SELECT id, parent_task_id, assigned_topic_id, 0 FROM tasks WHERE id = ? \
         UNION ALL SELECT t.id, t.parent_task_id, t.assigned_topic_id, c.depth + 1 FROM tasks t JOIN chain c ON t.id = c.parent) \
         SELECT id FROM chain WHERE topic IS NOT NULL ORDER BY depth ASC LIMIT 1",
        &[&task_id],
    )?;
    card_of(svc, hit)
}

pub(crate) fn task_by_id_prefix(svc: &TaskService, id8: &str) -> Result<Option<Value>> {
    let prefix = js_text::trim(id8);
    // A hex slice of a uuid: no LIKE metacharacter to escape.
    if prefix.is_empty() || prefix.len() > 32 || !prefix.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(None);
    }
    let hit = one(svc.db, "SELECT id, text FROM tasks WHERE id LIKE ? || '%' ORDER BY archived ASC, updated_at DESC LIMIT 1", &[&prefix])?;
    Ok(hit.map(|r| json!({ "id": raw(&r, "id"), "text": text(&r, "text").unwrap_or_default() })))
}

pub(crate) fn get_board_settings(svc: &TaskService, project_id: &str) -> Result<Value> {
    let own = board_settings_row(svc.db, project_id)?;
    // A project merged into a parent with no row of its own takes the parent's
    // display settings only (the language of its cards).
    let inherited_language = match &own {
        Some(_) => None,
        None => match family::inherited_settings_board_id(&family::load(svc.db), project_id) {
            Some(parent) => board_settings_row(svc.db, &parent)?.and_then(|r| text(&r, "language")),
            None => None,
        },
    };
    let global = board_settings_row(svc.db, GLOBAL_SETTINGS_KEY)?;
    let empty = Row::new();
    let r = own.as_ref().unwrap_or(&empty);
    let g = global.as_ref().unwrap_or(&empty);
    let or = |column: &str, fallback: Value| r.get(column).filter(|v| !v.is_null()).cloned().unwrap_or(fallback);
    let flag = |column: &str| truthy(r, column);
    let flag_or = |column: &str, without_row: bool| if own.is_some() { truthy(r, column) } else { without_row };
    let order = truthy_text(r, "dispatch_fallback_order").or_else(|| truthy_text(g, "dispatch_fallback_order")).unwrap_or_default();
    let order: Vec<&str> = order.split(',').map(js_text::trim).filter(|s| !s.is_empty()).collect();
    let fan_out = real(r, "dispatch_fanout").unwrap_or(1.0).max(1.0);
    Ok(json!({
        "projectId": project_id,
        "autoDispatch": read_global_dispatch(svc.db),
        "dispatchEffort": or("dispatch_effort", json!("medium")),
        "dispatchUseWorktree": flag_or("dispatch_use_worktree", true),
        "dispatchAutoMerge": flag("dispatch_auto_merge"),
        "delegateSightOk": flag("delegate_sight_ok"),
        "deployCommand": or("deploy_command", json!("")),
        "dispatchTimeoutMin": or("dispatch_timeout_min", json!(20)),
        "dispatchIdleMin": or("dispatch_idle_min", json!(5)),
        "dispatchMcp": or("dispatch_mcp", json!("bridge-only")),
        "dispatchModel": truthy_text(r, "dispatch_model").or_else(|| truthy_text(g, "dispatch_model")).unwrap_or_else(|| "auto".into()),
        "dispatchTopicsRouting": r.get("dispatch_topics_routing").filter(|v| !v.is_null()).map(|_| flag("dispatch_topics_routing")),
        "dispatchMachineId": raw(r, "dispatch_machine_id"),
        "dispatchOverflow": r.get("dispatch_overflow").is_none_or(Value::is_null) || flag("dispatch_overflow"),
        "dispatchStayLocal": flag("dispatch_stay_local"),
        "dispatchPlacement": if text(r, "dispatch_placement").as_deref() == Some("mac_first") { "mac_first" } else { "cloud_first" },
        "dispatchFallbackOrder": if order.is_empty() { Value::Null } else { json!(order) },
        "dispatchClientBoard": flag("dispatch_client_board"),
        "backlogTriage": flag("backlog_triage"),
        "language": text(r, "language").or(inherited_language).unwrap_or_else(|| "inherit".into()),
        "dispatchFanOut": fan_out,
        "dispatchRetryCap": or("dispatch_retry_cap", json!(2)),
        "dispatchRetryBackoffS": or("dispatch_retry_backoff_s", json!(60)),
        "requireApprovalForDone": flag("require_approval_for_done"),
        "requireReviewBeforeDone": flag("require_review_before_done"),
        "reviewChecks": svc.ports.parse_review_checks(text(r, "review_checks").as_deref()),
        "kickoffRules": or("kickoff_rules", json!("")),
        "dispatchPaused": flag("dispatch_paused"),
        "nightMode": flag("night_mode"),
        "nightModeUntil": or("night_mode_until", json!("")),
        "nightModeStartedAt": raw(r, "night_mode_started_at"),
    }))
}

pub(crate) fn board_project_for_topic(svc: &TaskService, topic_id: &str) -> Result<Option<String>> {
    if topic_id.is_empty() {
        return Ok(None);
    }
    let found = one(svc.db, "SELECT project_id FROM tasks WHERE assigned_topic_id = ? ORDER BY archived ASC, updated_at DESC LIMIT 1", &[&topic_id])?;
    Ok(found.and_then(|r| text(&r, "project_id")))
}

pub(crate) fn task_for_topic(svc: &TaskService, topic_id: &str) -> Result<Option<Value>> {
    if topic_id.is_empty() {
        return Ok(None);
    }
    let found = one(
        svc.db,
        "SELECT id, project_id, text, delivery_branch, delivery_commit, delivery_files_changed, \
         (SELECT branch FROM task_attempts WHERE task_id = tasks.id AND topic_id = ?1 AND branch IS NOT NULL ORDER BY idx DESC LIMIT 1) AS attempt_branch \
         FROM tasks WHERE assigned_topic_id = ?1 ORDER BY archived ASC, updated_at DESC LIMIT 1",
        &[&topic_id],
    )?;
    Ok(found.map(|r| {
        json!({
            "id": raw(&r, "id"),
            "projectId": raw(&r, "project_id"),
            "text": text(&r, "text").unwrap_or_default(),
            "deliveryBranch": raw(&r, "delivery_branch"),
            "deliveryCommit": raw(&r, "delivery_commit"),
            "deliveryFiles": raw(&r, "delivery_files_changed"),
            "attemptBranch": raw(&r, "attempt_branch"),
        })
    }))
}

pub(crate) fn task_id_of_topic(svc: &TaskService, topic_id: &str) -> Result<Option<String>> {
    if topic_id.is_empty() {
        return Ok(None);
    }
    let bound = one(svc.db, "SELECT id FROM tasks WHERE assigned_topic_id = ? ORDER BY updated_at DESC LIMIT 1", &[&topic_id])?;
    if let Some(id) = bound.and_then(|r| truthy_text(&r, "id")) {
        return Ok(Some(id));
    }
    let attempt = one(svc.db, "SELECT task_id FROM task_attempts WHERE topic_id = ? ORDER BY created_at DESC LIMIT 1", &[&topic_id]);
    Ok(attempt.ok().flatten().and_then(|r| text(&r, "task_id")))
}

fn ids_of(svc: &TaskService, sql: &str, column: &str) -> Result<Vec<String>> {
    Ok(rows(svc.db, sql, &[])?.iter().filter_map(|r| text(r, column)).collect())
}

pub(crate) fn boards_with_queued_todos(svc: &TaskService) -> Result<Vec<String>> {
    ids_of(svc, "SELECT DISTINCT project_id FROM tasks WHERE archived = 0 AND status = 'todo' AND parent_task_id IS NULL", "project_id")
}

pub(crate) fn memory_waiter_ids(svc: &TaskService) -> Result<Vec<String>> {
    ids_of(
        svc,
        "SELECT id FROM tasks WHERE dispatch_error = 'waiting-memory' AND dispatch_state = 'queued' \
         AND parent_task_id IS NULL AND +archived = 0 AND +status = 'todo'",
        "id",
    )
}

pub(crate) fn queue_cards(svc: &TaskService, ids: &[String]) -> Result<Vec<Value>> {
    Ok(svc.ports.queue_cards(svc.db, ids))
}

pub(crate) fn list_blocked_by(svc: &TaskService, task_id: &str) -> Result<Vec<Task>> {
    let found = rows(svc.db, "SELECT * FROM tasks WHERE id IN (SELECT task_id FROM task_dependencies WHERE blocker_id = ?) AND archived = 0", &[&task_id])?;
    found.iter().map(|r| row_to_task(svc, r)).collect()
}

pub(crate) fn is_dispatch_blocked(svc: &TaskService, task_id: &str) -> Result<bool> {
    let sql = concat!("SELECT 1 AS b FROM tasks t WHERE t.id = ? AND NOT ", crate::service::deps::unblocked_sql!("t"));
    Ok(one(svc.db, sql, &[&task_id])?.is_some())
}
