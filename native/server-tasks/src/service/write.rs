//! Creating and editing cards: the writes of `server/services/tasks.ts`.

use serde_json::{json, Map, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::types::Value as Sql;

use crate::api::*;
use crate::pure::{agent_card_contract::agent_card_gaps, board_base, js_text, task_labels};
use crate::service::core::{self, id_param, one, rows, run, text, truthy, truthy_text};
use crate::service::deps;
use crate::service::mapping;
use crate::service::version_comments::leaving_loose_versions;
use crate::side::cards::workflow::{check_stage, WORKFLOW_COLUMNS};
use crate::side::misc::timer_reads::CHECKS_RUNNING_SQL;
use topics_server_shared::services::permission_policy::write_keeping_policies;

const VALID_DISPATCH_MCP: [&str; 2] = ["bridge-only", "inherit"];
const PERSON_ASK_CLASSES: [&str; 8] = ["visual", "money", "public", "people", "irreversible", "decision", "technical", "system"];

/// `parseCreatedBy` (`shared/created-by.ts`).
pub(crate) fn parse_created_by(value: Option<&str>) -> Option<String> {
    let v = js_text::trim(value?);
    let named = || {
        let name = v.strip_prefix("agent:").or_else(|| v.strip_prefix("cron:"))?;
        let mut chars = name.chars();
        let first = chars.next()?.is_ascii_alphanumeric();
        Some(first && name.len() <= 64 && chars.all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)))
    };
    (v == "human" || named() == Some(true)).then(|| v.to_string())
}

/// `parseAskClass` (`shared/ask-class.ts`).
fn parse_ask_class(value: Option<&str>) -> Option<String> {
    let v = js_text::trim(value?).to_lowercase();
    PERSON_ASK_CLASSES.contains(&v.as_str()).then_some(v)
}

/// The card, when it exists and belongs to the board asking.
fn owned_row(svc: &TaskService, task_id: &str, project_id: Option<&str>) -> Result<core::Row> {
    core::get_task_row(svc, task_id)?
        .filter(|row| project_id.filter(|p| !p.is_empty()).is_none_or(|p| text(row, "project_id").as_deref() == Some(p)))
        .ok_or_else(|| core::not_found(task_id))
}

fn trimmed_or_none(value: Option<&str>) -> Option<String> {
    value.map(js_text::trim).filter(|v| !v.is_empty()).map(String::from)
}

/// The next `kanban_order` of a board, integer or real as the column holds it.
fn next_order(svc: &TaskService, project_id: &str) -> Result<Sql> {
    let row = one(svc.db, "SELECT COALESCE(MAX(kanban_order), 0) as m FROM tasks WHERE project_id = ?", &[&project_id])?;
    let max = row.as_ref().map(|r| core::raw(r, "m")).unwrap_or(Value::Null);
    Ok(match max.as_i64() {
        Some(n) => Sql::Integer(n.saturating_add(1)),
        None => Sql::Real(max.as_f64().unwrap_or(0.0) + 1.0),
    })
}

/// A JavaScript number as Bun binds it.
fn number(n: f64) -> Sql {
    if n.fract() == 0.0 && n.abs() < 9.0e15 {
        Sql::Integer(n as i64)
    } else {
        Sql::Real(n)
    }
}

fn board_dispatch_machine_id(svc: &TaskService, project_id: &str) -> Option<String> {
    // A reduced schema without the column: no rule.
    let row = one(svc.db, "SELECT dispatch_machine_id FROM board_settings WHERE project_id = ?", &[&project_id]).ok()??;
    text(&row, "dispatch_machine_id")
}

pub(crate) fn create(svc: &TaskService, input: &CreateTaskInput) -> Result<Task> {
    let body = js_text::trim(&input.text);
    if body.is_empty() {
        return Err(core::invalid("task text is required"));
    }
    if input.project_id.is_empty() {
        return Err(core::invalid("projectId is required"));
    }
    if matches!(js_text::trim(&input.project_id).to_ascii_lowercase().as_str(), "null" | "undefined" | "nan") {
        return Err(core::invalid(format!("invalid projectId \"{}\"", input.project_id)));
    }
    let status = input.status.as_deref().unwrap_or("backlog");
    if !board_base::TASK_STATUSES.contains(&status) {
        return Err(core::invalid(format!("invalid status \"{status}\"")));
    }
    if status == "done" {
        return Err(TaskError::new("invalid_transition", "cannot create a task already done"));
    }
    if let Some(key) = input.idempotency_key.as_deref().filter(|k| !k.is_empty()) {
        if let Some(existing) = one(svc.db, "SELECT * FROM tasks WHERE claude_task_id = ?", &[&key])? {
            return mapping::row_to_task(svc, &existing);
        }
    }
    let parent_id = input.parent_task_id.as_deref().filter(|p| !p.is_empty());
    if let Some(parent_id) = parent_id {
        let alive = core::get_task_row(svc, parent_id)?
            .is_some_and(|p| text(&p, "project_id").as_deref() == Some(&input.project_id) && core::is_parent_alive(&p));
        if !alive {
            return Err(TaskError::new("not_found", format!("parent task {parent_id} not found")));
        }
    }

    let id = svc.ports.uuid();
    let ts = svc.ports.now();
    let priority = input.priority.unwrap_or(2.0);
    let order = next_order(svc, &input.project_id)?;
    let blockers = match &input.blocked_by_task_ids {
        Some(list) => deps::clean_list(list),
        None => input.blocked_by_task_id.iter().filter(|b| !b.is_empty()).cloned().collect(),
    };
    deps::assert_blockers_valid(svc, &id, &blockers)?;

    let born_ask = trimmed_or_none(input.human_ask.as_deref());
    let birth_stage = match input.stage.as_deref().filter(|s| !s.is_empty()) {
        Some(stage) if parent_id.is_none() => check_stage(&WORKFLOW_COLUMNS, stage, Some(status)).map_err(core::invalid)?,
        _ => None,
    };
    let born_source = trimmed_or_none(input.created_source.as_deref()).map(|s| js_text::head(&s, 160));
    let born_bar = trimmed_or_none(input.bar.as_deref());
    let born_by = parse_created_by(input.created_by.as_deref());
    let born_gaps = born_by.as_deref().filter(|b| b.starts_with("agent:")).map(|_| {
        let has_directory = input.project_id != core::AUTO_PROJECT_ID && input.project_id != core::UNASSIGNED_PROJECT_ID;
        agent_card_gaps(input.description.as_deref(), born_bar.as_deref(), born_source.as_deref(), has_directory).join(",")
    });
    let auto_merge = match input.auto_merge_intent.as_deref() {
        Some(intent @ ("yes" | "no")) => intent,
        _ => "board",
    };
    let machine_id = match &input.machine_id {
        None => board_dispatch_machine_id(svc, &input.project_id),
        Some(chosen) => chosen.clone(),
    };
    let stay_local = input.stay_local.unwrap_or(false);
    run(
        svc.db,
        "INSERT INTO tasks (id, project_id, text, description, status, priority, kanban_order, assigned_to, chat_id, created_at, completed_at, updated_at, claude_task_id, parent_task_id, plan_first, model, blocked_by_task_id, reuse_blocker_context, created_by_topic_id, priority_auto, machine_id, topics_routing, created_by, stay_local, base_branch, created_source, origin_topic_id, channel_topic_id, bar, created_missing, auto_merge_intent) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        &[
            &id,
            &input.project_id,
            &body,
            &input.description,
            &status,
            &number(priority),
            &order,
            &input.assigned_to,
            &input.chat_id,
            &ts,
            &ts,
            &input.idempotency_key,
            &input.parent_task_id,
            &i64::from(input.plan_first.unwrap_or(false)),
            &input.model,
            &blockers.first(),
            &i64::from(input.reuse_blocker_context.unwrap_or(false)),
            &input.created_by_topic_id,
            &i64::from(input.priority.is_none()),
            &machine_id,
            &input.topics_routing.map(i64::from),
            &born_by,
            &i64::from(stay_local),
            &trimmed_or_none(input.base_branch.as_deref()),
            &born_source,
            &trimmed_or_none(input.origin_topic_id.as_deref()),
            &trimmed_or_none(input.channel_topic_id.as_deref()),
            &born_bar,
            &born_gaps,
            &auto_merge,
        ],
    )?;
    deps::set_extra_blockers(svc, &id, &blockers)?;
    deps::assign_agent_in_todo(svc, &id)?;
    if let Some(requires) = &input.requires {
        run(svc.db, "UPDATE tasks SET requires = ? WHERE id = ?", &[&js::stringify(&json!(requires)), &id])?;
    }
    if let Some(agent) = trimmed_or_none(input.agent_id.as_deref()) {
        run(svc.db, "UPDATE tasks SET agent_id = ? WHERE id = ?", &[&agent, &id])?;
    }
    if let Some(fingerprint) = trimmed_or_none(input.fingerprint.as_deref()) {
        run(svc.db, "UPDATE tasks SET fingerprint = ? WHERE id = ?", &[&js_text::head(&fingerprint, 200), &id])?;
    }
    if stay_local {
        let reason = js_text::trim(input.stay_local_reason.as_deref().unwrap_or(""));
        let content = if reason.is_empty() {
            "«Solo Mac», senza scadenza: pin manuale alla nascita, nessuna ragione scritta.".to_string()
        } else {
            format!("«Solo Mac», senza scadenza: {reason}")
        };
        // Best effort: the pin stands without its line.
        let _ = svc.add_comment(&AddCommentArgs {
            task_id: id.clone(),
            author: "system".into(),
            kind: Some("service".into()),
            project_id: Some(input.project_id.clone()),
            content,
            ..Default::default()
        });
    }
    if let Some(pr) = input.blocked_by_pr.filter(|pr| *pr != 0) {
        run(svc.db, "UPDATE tasks SET blocked_by_pr = ? WHERE id = ?", &[&crate::service::status::assert_pr_number(pr)?, &id])?;
        // The chip from birth: the first read of the pull request may fail.
        crate::service::status::paint_pr_wait(svc, &id)?;
    }
    if let Some(stage) = birth_stage {
        run(svc.db, "UPDATE tasks SET stage = ? WHERE id = ?", &[&stage, &id])?;
    }
    if let Some(ask) = born_ask.filter(|_| status == "review") {
        let class = parse_ask_class(input.human_ask_class.as_deref());
        run(svc.db, "UPDATE tasks SET human_ask = ?, human_ask_class = ? WHERE id = ?", &[&ask, &class, &id])?;
    }
    if let Some(parent_id) = parent_id {
        core::release_container_from_card_contract(svc, parent_id)?;
    }
    mapping::task_by_id(svc, &id)
}

pub(crate) fn assert_archivable(svc: &TaskService, task_id: &str, project_id: Option<&str>, detaching_open_children: bool) -> Result<()> {
    owned_row(svc, task_id, project_id)?;
    core::assert_no_live_dependents(svc, task_id, &[], detaching_open_children)
}

pub(crate) fn archive(svc: &TaskService, task_id: &str, project_id: Option<&str>, exclude_dependent_ids: &[String]) -> Result<Task> {
    let row = owned_row(svc, task_id, project_id)?;
    core::assert_no_live_dependents(svc, task_id, exclude_dependent_ids, false)?;
    let ts = svc.ports.now();
    core::archive_subtree(svc, task_id, &ts)?;
    core::settle_review_approval(svc, task_id, "expired", "system", &ts, None);
    if let Some(parent) = truthy_text(&row, "parent_task_id") {
        core::child_left_flight(svc, &parent, "system", &|id, by| svc.ask_parked_children(id, Some(by), false).map(|_| ()));
    }
    mapping::task_by_id(svc, task_id)
}

pub(crate) fn detach_open_children(svc: &TaskService, task_id: &str, project_id: Option<&str>) -> Result<Vec<String>> {
    let row = owned_row(svc, task_id, project_id)?;
    let ts = svc.ports.now();
    let ids: Vec<String> = rows(svc.db, "SELECT id FROM tasks WHERE parent_task_id = ? AND archived = 0 AND status != 'done'", &[&task_id])?
        .iter()
        .filter_map(|r| text(r, "id"))
        .collect();
    let title = text(&row, "text").unwrap_or_default();
    for id in &ids {
        run(svc.db, "UPDATE tasks SET parent_task_id = NULL, updated_at = ? WHERE id = ?", &[&ts, id])?;
        // The note never blocks the detach.
        let _ = svc.add_comment(&AddCommentArgs {
            task_id: id.clone(),
            author: "system".into(),
            kind: Some("service".into()),
            content: format!("Staccata da «{title}», archiviata: ora e' una card a se'."),
            ..Default::default()
        });
    }
    Ok(ids)
}

pub(crate) fn restore(svc: &TaskService, task_id: &str, project_id: Option<&str>) -> Result<Option<Task>> {
    match owned_row(svc, task_id, project_id) {
        Ok(_) => {}
        Err(e) if e.code == "not_found" => return Ok(None),
        Err(e) => return Err(e),
    }
    let ts = svc.ports.now();
    run(
        svc.db,
        "WITH RECURSIVE subtree(id) AS (SELECT id FROM tasks WHERE id = ? UNION ALL \
         SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id), \
         chain(id, parent) AS (SELECT id, parent_task_id FROM tasks WHERE id = ? UNION ALL \
         SELECT t.id, t.parent_task_id FROM tasks t JOIN chain c ON t.id = c.parent) \
         UPDATE tasks SET archived = 0, updated_at = ? WHERE id IN (SELECT id FROM subtree) OR id IN (SELECT id FROM chain)",
        &[&task_id, &task_id, &ts],
    )?;
    mapping::task_by_id(svc, task_id).map(Some)
}

pub(crate) fn move_to_project(svc: &TaskService, task_id: &str, to_project_id: &str, project_id: Option<&str>) -> Result<Task> {
    let row = owned_row(svc, task_id, project_id)?;
    let target = js_text::trim(to_project_id);
    if target.is_empty() {
        return Err(core::invalid("toProjectId is required"));
    }
    if text(&row, "project_id").as_deref() == Some(target) {
        return mapping::row_to_task(svc, &row);
    }
    if truthy(&row, "parent_task_id") {
        return Err(TaskError::new("invalid_transition", "task is a subtask. Move its root task (the subtree moves together)."));
    }
    let settled = matches!(text(&row, "status").as_deref(), Some("review" | "done"));
    let chip = text(&row, "dispatch_state");
    if (truthy(&row, "assigned_topic_id") && !settled) || (board_base::is_agent_working(chip.as_deref()) && chip.as_deref() != Some("queued")) {
        return Err(TaskError::new("invalid_transition", "task has a live agent. Let it reach review (or park it) before moving boards."));
    }
    let ts = svc.ports.now();
    let order = next_order(svc, target)?;
    let subtree = "WITH RECURSIVE subtree(id) AS (SELECT id FROM tasks WHERE id = ? UNION ALL \
                   SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id) ";
    run(
        svc.db,
        &format!("{subtree}UPDATE tasks SET project_id = ?, dispatch_state = NULL, dispatch_error = NULL, updated_at = ? WHERE id IN (SELECT id FROM subtree)"),
        &[&task_id, &target, &ts],
    )?;
    let path = one(svc.db, "SELECT path FROM projects WHERE id = ?", &[&target])?.and_then(|r| truthy_text(&r, "path"));
    if let Some(path) = path {
        // Nobody signs a card move: a chat it would loosen keeps its policy.
        write_keeping_policies::<_, topics_server_core::rusqlite::Error>(svc.db, || {
            run(
                svc.db,
                &format!("{subtree}UPDATE topics SET project_path = ? WHERE id IN (SELECT assigned_topic_id FROM tasks WHERE id IN (SELECT id FROM subtree) AND assigned_topic_id IS NOT NULL)"),
                &[&task_id, &path],
            )
        })?;
    }
    run(svc.db, "UPDATE tasks SET kanban_order = ? WHERE id = ?", &[&order, &task_id])?;
    leave_versions(svc, task_id)?;
    mapping::task_by_id(svc, task_id)
}

/// A card that changed board leaves the versions of the old one, and the triage
/// of the new board reads it again. A pending choice about it is closed, and a
/// proposed version drops it.
fn leave_versions(svc: &TaskService, root: &str) -> Result<()> {
    let ids: Vec<String> = rows(
        svc.db,
        "WITH RECURSIVE subtree(id) AS (SELECT id FROM tasks WHERE id = ? UNION ALL \
         SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id) SELECT id FROM subtree",
        &[&root],
    )?
    .iter()
    .filter_map(|r| text(r, "id"))
    .collect();
    let param = id_param(&ids);
    // The last card of a version with no area takes its conversation with it.
    leaving_loose_versions(svc.db, &ids, || {
        for table in ["plan_task_links", "plan_loose_cards", "triage_seen"] {
            run(svc.db, &format!("DELETE FROM {table} WHERE task_id IN (SELECT value FROM json_each(?1))"), &[&param])?;
        }
        Ok(())
    })?;
    run(svc.db, "UPDATE triage_decisions SET state = 'stale' WHERE state = 'proposed' AND task_id IN (SELECT value FROM json_each(?1))", &[&param])?;
    for row in rows(svc.db, "SELECT id, value FROM triage_decisions WHERE state = 'proposed' AND kind = 'new_version'", &[])? {
        let Some(mut value) = text(&row, "value").and_then(|v| serde_json::from_str::<Value>(&v).ok()) else { continue };
        let Some(branches) = value["branches"].as_array_mut() else { continue };
        let mut dropped = false;
        for branch in branches.iter_mut() {
            let Some(cards) = branch["cards"].as_array_mut() else { continue };
            let before = cards.len();
            cards.retain(|c| !c["id"].as_str().is_some_and(|id| ids.iter().any(|moved| moved == id)));
            dropped |= cards.len() != before;
        }
        if !dropped {
            continue;
        }
        branches.retain(|b| b["cards"].as_array().is_some_and(|c| !c.is_empty()));
        let state = if branches.is_empty() { "stale" } else { "proposed" };
        run(svc.db, "UPDATE triage_decisions SET value = ?, state = ? WHERE id = ?", &[&value.to_string(), &state, &text(&row, "id")])?;
    }
    Ok(())
}

pub(crate) fn set_url_probe_status(svc: &TaskService, task_id: &str, status: &str, checked_at: &str) -> Result<Task> {
    owned_row(svc, task_id, None)?;
    run(
        svc.db,
        "UPDATE tasks SET url_probe_status = ?, url_probe_checked_at = ?, updated_at = ? WHERE id = ?",
        &[&status, &checked_at, &svc.ports.now(), &task_id],
    )?;
    mapping::task_by_id(svc, task_id)
}

/// `args`: `{ taskId, state, commit?, runs?, progress?, ci? }`.
pub(crate) fn record_checks(svc: &TaskService, args: &Value) -> Result<Task> {
    let task_id = args["taskId"].as_str().unwrap_or_default();
    owned_row(svc, task_id, None)?;
    let state = args["state"].as_str();
    let runs = &args["runs"];
    // The progress travels inside `checks_json`.
    let stored = if js_truthy(&args["progress"]) {
        let mut json = Map::new();
        json.insert("progress".into(), args["progress"].clone());
        json.insert("runs".into(), if runs.is_null() { json!([]) } else { runs.clone() });
        if js_truthy(&args["ci"]) {
            json.insert("ci".into(), args["ci"].clone());
        }
        Some(js::stringify(&Value::Object(json)))
    } else {
        runs.as_array().filter(|a| !a.is_empty()).map(|_| js::stringify(runs))
    };
    let at = (state != Some("running")).then(|| svc.ports.now());
    run(
        svc.db,
        "UPDATE tasks SET checks_state = ?, checks_at = ?, checks_commit = ?, checks_json = ?, updated_at = ? WHERE id = ?",
        &[&state, &at, &args["commit"].as_str(), &stored, &svc.ports.now(), &task_id],
    )?;
    let recorded = mapping::task_by_id(svc, task_id)?;
    if state == Some("pass") {
        svc.ports.on_checks_pass(&recorded);
    }
    Ok(recorded)
}

pub(crate) fn clear_checks_commit(svc: &TaskService, task_id: &str) -> Result<bool> {
    let changed = run(
        svc.db,
        "UPDATE tasks SET checks_commit = NULL, updated_at = ? WHERE id = ? AND checks_commit IS NOT NULL",
        &[&svc.ports.now(), &task_id],
    )?;
    Ok(changed > 0)
}

pub(crate) fn clear_stale_checks_runs(svc: &TaskService, is_live: &dyn Fn(&str) -> bool) -> Result<Vec<String>> {
    let mut cleared = Vec::new();
    for id in rows(svc.db, CHECKS_RUNNING_SQL, &[])?.iter().filter_map(|r| text(r, "id")) {
        if is_live(&id) {
            continue;
        }
        let changed = run(
            svc.db,
            "UPDATE tasks SET checks_state = NULL, updated_at = ? WHERE id = ? AND checks_state = 'running'",
            &[&svc.ports.now(), &id],
        )?;
        if changed > 0 {
            cleared.push(id);
        }
    }
    Ok(cleared)
}

/// `(label, source)` of a card.
fn labels_of(svc: &TaskService, task_id: &str) -> Result<Vec<(String, String)>> {
    let found = mapping::labels_for(svc, &[task_id.to_string()])?.remove(task_id).unwrap_or_default();
    Ok(found
        .iter()
        .map(|l| (l["label"].as_str().unwrap_or_default().to_string(), l["source"].as_str().unwrap_or_default().to_string()))
        .collect())
}

/// Runs `change` in a savepoint, so it also nests inside a caller's transaction.
fn atomically(svc: &TaskService, change: impl FnOnce() -> Result<()>) -> Result<()> {
    svc.db.execute_batch("SAVEPOINT task_write")?;
    let done = change();
    if done.is_err() {
        svc.db.execute_batch("ROLLBACK TO task_write")?;
    }
    svc.db.execute_batch("RELEASE task_write")?;
    done
}

pub(crate) fn set_labels(svc: &TaskService, task_id: &str, labels: &[String], actor: Actor, source: &str, project_id: Option<&str>) -> Result<Task> {
    owned_row(svc, task_id, project_id)?;
    let raw: Vec<Value> = labels.iter().map(|l| Value::from(l.as_str())).collect();
    let wanted = task_labels::normalize_labels(&raw);
    let current = labels_of(svc, task_id)?;
    if actor == Actor::Agent {
        if wanted.iter().any(|l| l == "invisibile") {
            return Err(TaskError::new(
                "label_forbidden",
                "un agente non può marcare `invisibile` il proprio lavoro: chi chiude la card lo deriva il server dal diff (shared/task-labels.ts), o lo corregge un umano",
            ));
        }
        if let Some((dropped, _)) = current.iter().find(|(l, _)| task_labels::is_closer_label(l) && !wanted.contains(l)) {
            return Err(TaskError::new(
                "label_forbidden",
                format!("un agente non può togliere l'etichetta `{dropped}`: la revisione umana si chiede, non si revoca"),
            ));
        }
    }
    let ts = svc.ports.now();
    atomically(svc, || {
        run(svc.db, "DELETE FROM task_labels WHERE task_id = ?", &[&task_id])?;
        for label in &wanted {
            run(svc.db, "INSERT INTO task_labels (task_id, label, source, created_at) VALUES (?, ?, ?, ?)", &[&task_id, label, &source, &ts])?;
        }
        Ok(())
    })?;
    mapping::task_by_id(svc, task_id)
}

/// `files`: `[{ path, added }]`.
pub(crate) fn derive_labels_from_diff(svc: &TaskService, task_id: &str, files: &[Value]) -> Result<Option<Task>> {
    if core::get_task_row(svc, task_id)?.is_none() {
        return Ok(None);
    }
    let current = labels_of(svc, task_id)?;
    let pick = |belongs: fn(&str) -> bool, wanted: Option<&'static str>| -> Option<&'static str> {
        let held: Vec<&(String, String)> = current.iter().filter(|(l, _)| belongs(l)).collect();
        if held.iter().any(|(_, source)| source != "derived") {
            return None;
        }
        wanted.filter(|w| !(held.len() == 1 && held[0].0 == *w))
    };
    let files: Vec<task_labels::TaskFile> = files
        .iter()
        .map(|f| task_labels::TaskFile { path: f["path"].as_str().unwrap_or_default().to_string(), added: js_truthy(&f["added"]) })
        .collect();
    let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
    let closer = pick(task_labels::is_closer_label, Some(task_labels::derive_closer(&paths)));
    let kind = pick(task_labels::is_kind_label, task_labels::derive_kind(&files));
    if closer.is_none() && kind.is_none() {
        return Ok(None);
    }
    let ts = svc.ports.now();
    atomically(svc, || {
        for (chosen, vocabulary) in [(closer, &task_labels::CLOSER_LABELS[..]), (kind, &task_labels::KIND_LABELS[..])] {
            let Some(label) = chosen else { continue };
            for old in vocabulary {
                run(svc.db, "DELETE FROM task_labels WHERE task_id = ? AND label = ?", &[&task_id, old])?;
            }
            run(svc.db, "INSERT INTO task_labels (task_id, label, source, created_at) VALUES (?, ?, 'derived', ?)", &[&task_id, &label, &ts])?;
        }
        Ok(())
    })?;
    mapping::task_by_id(svc, task_id).map(Some)
}

/// JavaScript truthiness.
fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `String(v)`.
fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|i| if i.is_null() { String::new() } else { js_string(i) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `String(v ?? "").trim()`.
fn trimmed_string(v: &Value) -> String {
    if v.is_null() {
        String::new()
    } else {
        js_text::trim(&js_string(v)).to_string()
    }
}

pub(crate) fn update_board_settings(svc: &TaskService, project_id: &str, patch: &Value) -> Result<Value> {
    if project_id.is_empty() {
        return Err(core::invalid("projectId is required"));
    }
    let given = |key: &str| patch.get(key);
    if let Some(effort) = given("dispatchEffort") {
        if !effort.as_str().is_some_and(|e| core::VALID_EFFORT.contains(&e)) {
            return Err(core::invalid(format!("invalid effort \"{}\"", js_string(effort))));
        }
    }
    if let Some(mcp) = given("dispatchMcp") {
        if !mcp.as_str().is_some_and(|m| VALID_DISPATCH_MCP.contains(&m)) {
            return Err(core::invalid(format!("invalid dispatchMcp \"{}\"", js_string(mcp))));
        }
    }
    let ensure_row = "INSERT OR IGNORE INTO board_settings (project_id, max_agents) VALUES (?, 2)";
    run(svc.db, ensure_row, &[&project_id])?;
    if let Some(on) = given("autoDispatch") {
        // A minimal schema has no `app_settings` (see `read_global_dispatch`).
        let _ = run(svc.db, "UPDATE app_settings SET auto_dispatch = ?", &[&i64::from(js_truthy(on))]);
        run(svc.db, ensure_row, &[&core::GLOBAL_SETTINGS_KEY])?;
    }

    let mut sets: Vec<String> = Vec::new();
    let mut params: Vec<Sql> = Vec::new();
    let mut set = |column: &str, value: Sql| {
        sets.push(format!("{column} = ?"));
        params.push(value);
    };
    let flag = |v: &Value| Sql::Integer(i64::from(js_truthy(v)));
    let optional = |v: Option<String>| v.map_or(Sql::Null, Sql::Text);
    let clamped = |v: &Value, lo: f64, hi: f64| {
        let n = v.as_f64().filter(|n| n.is_finite()).unwrap_or(lo);
        number(n.trunc().clamp(lo, hi))
    };
    if let Some(v) = given("dispatchEffort") {
        set("dispatch_effort", optional(v.as_str().map(String::from)));
    }
    if let Some(v) = given("dispatchUseWorktree") {
        set("dispatch_use_worktree", flag(v));
    }
    if let Some(v) = given("delegateSightOk") {
        set("delegate_sight_ok", flag(v));
    }
    if let Some(v) = given("dispatchAutoMerge") {
        set("dispatch_auto_merge", flag(v));
    }
    if let Some(v) = given("deployCommand") {
        set("deploy_command", Sql::Text(trimmed_string(v)));
    }
    if let Some(v) = given("dispatchTimeoutMin") {
        set("dispatch_timeout_min", clamped(v, 1.0, 120.0));
    }
    if let Some(v) = given("dispatchIdleMin") {
        set("dispatch_idle_min", clamped(v, 1.0, 60.0));
    }
    if let Some(v) = given("dispatchMcp") {
        set("dispatch_mcp", optional(v.as_str().map(String::from)));
    }
    if let Some(v) = given("dispatchModel") {
        set("dispatch_model", optional(Some(v).filter(|v| js_truthy(v) && v.as_str() != Some("auto")).map(js_string)));
    }
    if let Some(v) = given("dispatchTopicsRouting") {
        set("dispatch_topics_routing", if v.is_null() { Sql::Null } else { flag(v) });
    }
    if let Some(v) = given("dispatchMachineId") {
        set("dispatch_machine_id", optional(Some(trimmed_string(v)).filter(|s| !s.is_empty())));
    }
    if let Some(v) = given("dispatchOverflow") {
        set("dispatch_overflow", flag(v));
    }
    if let Some(v) = given("dispatchStayLocal") {
        set("dispatch_stay_local", flag(v));
    }
    if let Some(v) = given("dispatchPlacement") {
        set("dispatch_placement", optional((v.as_str() == Some("mac_first")).then(|| "mac_first".into())));
    }
    if let Some(v) = given("dispatchFallbackOrder") {
        let order = v.as_array().filter(|a| !a.is_empty()).map(|_| js_string(v));
        set("dispatch_fallback_order", optional(order));
    }
    if let Some(v) = given("dispatchClientBoard") {
        set("dispatch_client_board", flag(v));
    }
    if let Some(v) = given("backlogTriage") {
        set("backlog_triage", flag(v));
    }
    if let Some(v) = given("language") {
        set("language", optional(Some(v).filter(|v| js_truthy(v) && v.as_str() != Some("inherit")).map(js_string)));
    }
    if let Some(v) = given("dispatchFanOut") {
        set("dispatch_fanout", clamped(v, 1.0, board_base::MAX_FANOUT as f64));
    }
    if let Some(v) = given("dispatchPaused") {
        set("dispatch_paused", flag(v));
    }
    if let Some(v) = given("nightMode") {
        set("night_mode", flag(v));
        set("night_mode_started_at", optional(js_truthy(v).then(|| svc.ports.now())));
    }
    if let Some(v) = given("nightModeUntil") {
        set("night_mode_until", optional(Some(trimmed_string(v)).filter(|s| !s.is_empty())));
    }
    if let Some(v) = given("dispatchRetryCap") {
        set("dispatch_retry_cap", clamped(v, 1.0, 5.0));
    }
    if let Some(v) = given("dispatchRetryBackoffS") {
        set("dispatch_retry_backoff_s", clamped(v, 10.0, 600.0));
    }
    if let Some(v) = given("reviewChecks") {
        set("review_checks", optional(svc.ports.serialize_review_checks(v)));
    }
    if let Some(v) = given("kickoffRules") {
        set("kickoff_rules", optional(Some(js_text::head(&trimmed_string(v), 8000)).filter(|s| !s.is_empty())));
    }
    if !sets.is_empty() {
        params.push(Sql::Text(project_id.into()));
        let bound: Vec<&dyn topics_server_core::rusqlite::ToSql> = params.iter().map(|p| p as &dyn topics_server_core::rusqlite::ToSql).collect();
        run(svc.db, &format!("UPDATE board_settings SET {} WHERE project_id = ?", sets.join(", ")), &bound)?;
    }
    svc.get_board_settings(project_id)
}

#[cfg(test)]
#[path = "write_tests.rs"]
pub(crate) mod tests;
