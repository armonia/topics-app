use crate::api::*;
#[allow(unused_imports)]
use serde_json::Value;

pub(crate) fn get(_svc: &TaskService, _task_id:&str, _project_id:Option<&str>) -> Result<Option<TaskDetail>> {
    Err(TaskError::pending("get"))
}

pub(crate) fn cards_by_ids(_svc: &TaskService, _ids:&[String]) -> Result<Vec<Task>> {
    Err(TaskError::pending("cards_by_ids"))
}

pub(crate) fn framing_mark(_svc: &TaskService, _task_id:&str) -> Result<Option<Value>> {
    Err(TaskError::pending("framing_mark"))
}

pub(crate) fn list(_svc: &TaskService, _input:&ListTasksInput) -> Result<Vec<Task>> {
    Err(TaskError::pending("list"))
}

pub(crate) fn count_done(_svc: &TaskService, _input:&ListTasksInput) -> Result<i64> {
    Err(TaskError::pending("count_done"))
}

pub(crate) fn find_duplicates(_svc: &TaskService, _project_id:&str, _text:&str, _exclude_task_id:Option<&str>, _limit:Option<usize>, _roots_only:bool) -> Result<Vec<Value>> {
    Err(TaskError::pending("find_duplicates"))
}

pub(crate) fn find_open_twin(_svc: &TaskService, _project_id:&str, _text:Option<&str>, _idempotency_key:Option<&str>, _fingerprint:Option<&str>, _roots_only:bool) -> Result<Option<Task>> {
    Err(TaskError::pending("find_open_twin"))
}

pub(crate) fn find_closed_twin(_svc: &TaskService, _project_id:&str, _fingerprint:&str, _since_ms:i64, _roots_only:bool) -> Result<Option<Task>> {
    Err(TaskError::pending("find_closed_twin"))
}

pub(crate) fn is_archived(_svc: &TaskService, _task_id:&str) -> Result<bool> {
    Err(TaskError::pending("is_archived"))
}

pub(crate) fn bound_root_of(_svc: &TaskService, _task_id:&str) -> Result<Option<Task>> {
    Err(TaskError::pending("bound_root_of"))
}

pub(crate) fn task_by_id_prefix(_svc: &TaskService, _id8:&str) -> Result<Option<Value>> {
    Err(TaskError::pending("task_by_id_prefix"))
}

pub(crate) fn get_board_settings(_svc: &TaskService, _project_id:&str) -> Result<Value> {
    Err(TaskError::pending("get_board_settings"))
}

pub(crate) fn board_project_for_topic(_svc: &TaskService, _topic_id:&str) -> Result<Option<String>> {
    Err(TaskError::pending("board_project_for_topic"))
}

pub(crate) fn task_for_topic(_svc: &TaskService, _topic_id:&str) -> Result<Option<Value>> {
    Err(TaskError::pending("task_for_topic"))
}

pub(crate) fn task_id_of_topic(_svc: &TaskService, _topic_id:&str) -> Result<Option<String>> {
    Err(TaskError::pending("task_id_of_topic"))
}

pub(crate) fn boards_with_queued_todos(_svc: &TaskService) -> Result<Vec<String>> {
    Err(TaskError::pending("boards_with_queued_todos"))
}

pub(crate) fn memory_waiter_ids(_svc: &TaskService) -> Result<Vec<String>> {
    Err(TaskError::pending("memory_waiter_ids"))
}

pub(crate) fn queue_cards(_svc: &TaskService, _ids:&[String]) -> Result<Vec<Value>> {
    Err(TaskError::pending("queue_cards"))
}

pub(crate) fn list_blocked_by(_svc: &TaskService, _task_id:&str) -> Result<Vec<Task>> {
    Err(TaskError::pending("list_blocked_by"))
}

pub(crate) fn is_dispatch_blocked(_svc: &TaskService, _task_id:&str) -> Result<bool> {
    Err(TaskError::pending("is_dispatch_blocked"))
}
