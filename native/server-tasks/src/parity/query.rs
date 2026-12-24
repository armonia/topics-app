use serde_json::Value;

use super::{to_value, Answer};
use crate::api::{ListTasksInput, TaskService};

pub(crate) fn call(svc: &TaskService, name: &str, args: &Value) -> Answer {
    let s = |k: &str| args[k].as_str().unwrap_or_default();
    let o = |k: &str| args[k].as_str();
    let flag = |k: &str| args[k].as_bool().unwrap_or(false);
    let ids = || -> Vec<String> { serde_json::from_value(args["ids"].clone()).unwrap_or_default() };
    let input = || -> ListTasksInput { serde_json::from_value(args.clone()).unwrap_or_default() };
    Some(match name {
        "get" => svc.get(s("taskId"), o("projectId")).and_then(to_value),
        "cardsByIds" => svc.cards_by_ids(&ids()).and_then(to_value),
        "framingMark" => svc.framing_mark(s("taskId")).and_then(to_value),
        "list" => svc.list(&input()).and_then(to_value),
        "countDone" => svc.count_done(&input()).and_then(to_value),
        "findDuplicates" => svc
            .find_duplicates(s("projectId"), s("text"), o("excludeTaskId"), args["limit"].as_u64().map(|n| n as usize), flag("rootsOnly"))
            .and_then(to_value),
        "findOpenTwin" => svc.find_open_twin(s("projectId"), o("text"), o("idempotencyKey"), o("fingerprint"), flag("rootsOnly")).and_then(to_value),
        "findClosedTwin" => svc.find_closed_twin(s("projectId"), s("fingerprint"), args["sinceMs"].as_i64().unwrap_or(0), flag("rootsOnly")).and_then(to_value),
        "isArchived" => svc.is_archived(s("taskId")).and_then(to_value),
        "boundRootOf" => svc.bound_root_of(s("taskId")).and_then(to_value),
        "taskByIdPrefix" => svc.task_by_id_prefix(s("id8")).and_then(to_value),
        "getBoardSettings" => svc.get_board_settings(s("projectId")).and_then(to_value),
        "boardProjectForTopic" => svc.board_project_for_topic(s("topicId")).and_then(to_value),
        "taskForTopic" => svc.task_for_topic(s("topicId")).and_then(to_value),
        "taskIdOfTopic" => svc.task_id_of_topic(s("topicId")).and_then(to_value),
        "boardsWithQueuedTodos" => svc.boards_with_queued_todos().and_then(to_value),
        "memoryWaiterIds" => svc.memory_waiter_ids().and_then(to_value),
        "listBlockedBy" => svc.list_blocked_by(s("taskId")).and_then(to_value),
        "isDispatchBlocked" => svc.is_dispatch_blocked(s("taskId")).and_then(to_value),
        _ => return None,
    })
}
