use std::cell::RefCell;

use serde_json::{json, Value};

use super::{to_value, Answer};
use crate::api::*;
use crate::side::misc::{board_actions, board_alias::BoardAliases, dedupe, timer_reads, CardWrites};

/// The real service, except `update`: status changes belong to another area, so
/// both sides record the request and answer the card as it is.
struct Recorded<'a, 'db> {
    svc: &'a TaskService<'db>,
    updates: RefCell<Vec<Value>>,
}

impl CardWrites for Recorded<'_, '_> {
    fn resolve_parked_children(&self, task_id: &str, decision: &str, by: &str, _archive_note: Option<&str>) -> Result<Option<Value>> {
        self.svc.ports.resolve_parked_children(self.svc.db, task_id, decision, by).map_err(|e| crate::api::TaskError::new("internal", e))
    }
    fn get(&self, task_id: &str, project_id: Option<&str>) -> Result<Option<TaskDetail>> {
        self.svc.get(task_id, project_id)
    }
    fn update(&self, args: &UpdateArgs) -> Result<Task> {
        let patch = &args.patch;
        let mut asked = serde_json::Map::new();
        if let Some(status) = &patch.status {
            asked.insert("status".into(), json!(status));
        }
        if let Some(assigned) = &patch.assigned_to {
            asked.insert("assignedTo".into(), json!(assigned));
        }
        if let Some(blocker) = &patch.blocked_by_task_id {
            asked.insert("blockedByTaskId".into(), json!(blocker));
        }
        self.updates.borrow_mut().push(json!({ "taskId": args.task_id, "by": args.by, "patch": asked }));
        self.svc.get(&args.task_id, None)?.map(|d| d.task).ok_or_else(|| TaskError::new("not_found", format!("task {} not found", args.task_id)))
    }
    fn find_open_twin(&self, project_id: &str, text: Option<&str>, idempotency_key: Option<&str>, fingerprint: Option<&str>, roots_only: bool) -> Result<Option<Task>> {
        self.svc.find_open_twin(project_id, text, idempotency_key, fingerprint, roots_only)
    }
    fn find_closed_twin(&self, project_id: &str, fingerprint: &str, since_ms: i64, roots_only: bool) -> Result<Option<Task>> {
        self.svc.find_closed_twin(project_id, fingerprint, since_ms, roots_only)
    }
    fn find_duplicates(&self, project_id: &str, text: &str, limit: usize, roots_only: bool) -> Result<Vec<Value>> {
        CardWrites::find_duplicates(self.svc, project_id, text, limit, roots_only)
    }
    fn add_comment(&self, args: &AddCommentArgs) -> Result<TaskComment> {
        self.svc.add_comment(args)
    }
}

fn from<T: serde::de::DeserializeOwned + Default>(value: &Value) -> T {
    serde_json::from_value(value.clone()).unwrap_or_default()
}

pub(crate) fn call(svc: &TaskService, name: &str, args: &Value) -> Answer {
    let s = |k: &str| args[k].as_str().unwrap_or_default();
    let o = |k: &str| args[k].as_str();
    let flag = |k: &str| args[k].as_bool().unwrap_or(false);
    let list = |k: &str| -> Vec<String> { from(&args[k]) };
    let recorded = || Recorded { svc, updates: RefCell::new(Vec::new()) };
    let with_updates = |service: &Recorded, result: Result<Value>| result.map(|r| json!({ "result": r, "updates": *service.updates.borrow() }));
    Some(match name {
        "create" => svc.create(&from(args)).and_then(to_value),
        "assertArchivable" => svc.assert_archivable(s("taskId"), o("projectId"), flag("detachingOpenChildren")).map(|()| Value::Null),
        "archive" => svc.archive(s("taskId"), o("projectId"), &list("excludeDependentIds")).and_then(to_value),
        "detachOpenChildren" => svc.detach_open_children(s("taskId"), o("projectId")).and_then(to_value),
        "restore" => svc.restore(s("taskId"), o("projectId")).and_then(to_value),
        "moveToProject" => svc.move_to_project(s("taskId"), s("toProjectId"), o("projectId")).and_then(to_value),
        "setUrlProbeStatus" => svc.set_url_probe_status(s("taskId"), s("status"), s("checkedAt")).and_then(to_value),
        "recordChecks" => svc.record_checks(args).and_then(to_value),
        "clearChecksCommit" => svc.clear_checks_commit(s("taskId")).and_then(to_value),
        "clearStaleChecksRuns" => {
            let live = list("live");
            svc.clear_stale_checks_runs(&|id| live.iter().any(|l| l == id)).and_then(to_value)
        }
        "setLabels" => {
            let actor = if s("actor") == "agent" { Actor::Agent } else { Actor::Human };
            svc.set_labels(s("taskId"), &list("labels"), actor, s("source"), o("projectId")).and_then(to_value)
        }
        "deriveLabelsFromDiff" => svc.derive_labels_from_diff(s("taskId"), args["files"].as_array().map(Vec::as_slice).unwrap_or_default()).and_then(to_value),
        "updateBoardSettings" => svc.update_board_settings(s("projectId"), &args["patch"]),
        "absorbRepeatedRequest" => {
            let service = recorded();
            let result = dedupe::absorb_repeated_request(&service, &from(&args["req"]), flag("allowDuplicate")).and_then(to_value);
            with_updates(&service, result)
        }
        "gateAutomationCard" => {
            let service = recorded();
            let env = dedupe::GateEnv { gate: s("gate").into(), window_days: s("windowDays").into() };
            let result = dedupe::gate_automation_card(&service, &from(&args["req"]), args["nowMs"].as_i64().unwrap_or(0), &env).and_then(to_value);
            with_updates(&service, result)
        }
        "noteAndWireBlocker" => {
            let service = recorded();
            let result = dedupe::note_and_wire_blocker(&service, s("blockedId"), s("blockerId"), s("projectId"), s("by")).and_then(to_value);
            with_updates(&service, result)
        }
        // Same entry on the real service: the wiring between the two sides of the crate.
        "interceptBoardActionLive" => board_actions::intercept_board_action(svc, svc.db, svc.ports, s("by"), s("projectId"), s("taskId"), o("text"), &args["force"], &args["archiveGate"])
            .map(|reply| reply.map_or(Value::Null, |r| json!({ "status": r.status, "body": r.body }))),
        "interceptBoardAction" => {
            let service = recorded();
            let result = board_actions::intercept_board_action(&service, svc.db, svc.ports, s("by"), s("projectId"), s("taskId"), o("text"), &args["force"], &args["archiveGate"])
                .map(|reply| reply.map_or(Value::Null, |r| json!({ "status": r.status, "body": r.body })));
            with_updates(&service, result)
        }
        "resolveBoardAlias" => Ok(json!(BoardAliases::new(s("home").into()).resolve(svc.db, svc.ports, s("projectId")))),
        "resolveBoardPath" => Ok(json!(BoardAliases::new(s("home").into()).resolve_path(svc.db, svc.ports, s("path")))),
        "syncBoardAliases" => Ok(json!(BoardAliases::new(s("home").into()).sync(svc.db, svc.ports))),
        "canonicalBoardIdForPath" => Ok(json!(BoardAliases::new(s("home").into()).canonical_board_id_for_path(s("path")))),
        "timerSql" => Ok(json!({
            "QUEUED_ROOT_BOARDS_SQL": timer_reads::QUEUED_ROOT_BOARDS_SQL,
            "WORKING_TASKS_COUNT_SQL": timer_reads::WORKING_TASKS_COUNT_SQL,
            "OLDEST_WORKING_BOARD_SQL": timer_reads::OLDEST_WORKING_BOARD_SQL,
            "PARKED_IN_SERIES_SQL": timer_reads::PARKED_IN_SERIES_SQL,
            "UNOWNED_BACKLOG_SQL": timer_reads::UNOWNED_BACKLOG_SQL,
            "MEMORY_WAITER_IDS_SQL": timer_reads::MEMORY_WAITER_IDS_SQL,
            "CHECKS_RUNNING_SQL": timer_reads::CHECKS_RUNNING_SQL,
            "CHILD_AGENT_COMING": timer_reads::CHILD_AGENT_COMING,
            "CONTAINER_PARENT_SQL": timer_reads::CONTAINER_PARENT_SQL,
            "PARKED_CHILDREN_CANDIDATES_SQL": timer_reads::PARKED_CHILDREN_CANDIDATES_SQL,
        })),
        _ => return None,
    })
}
