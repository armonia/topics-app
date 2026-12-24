use crate::api::*;
#[allow(unused_imports)]
use serde_json::Value;

pub(crate) fn create(_svc: &TaskService, _input:&CreateTaskInput) -> Result<Task> {
    Err(TaskError::pending("create"))
}

pub(crate) fn assert_archivable(_svc: &TaskService, _task_id:&str, _project_id:Option<&str>, _detaching_open_children:bool) -> Result<()> {
    Err(TaskError::pending("assert_archivable"))
}

pub(crate) fn archive(_svc: &TaskService, _task_id:&str, _project_id:Option<&str>, _exclude_dependent_ids:&[String]) -> Result<Task> {
    Err(TaskError::pending("archive"))
}

pub(crate) fn detach_open_children(_svc: &TaskService, _task_id:&str, _project_id:Option<&str>) -> Result<Vec<String>> {
    Err(TaskError::pending("detach_open_children"))
}

pub(crate) fn restore(_svc: &TaskService, _task_id:&str, _project_id:Option<&str>) -> Result<Option<Task>> {
    Err(TaskError::pending("restore"))
}

pub(crate) fn move_to_project(_svc: &TaskService, _task_id:&str, _to_project_id:&str, _project_id:Option<&str>) -> Result<Task> {
    Err(TaskError::pending("move_to_project"))
}

pub(crate) fn set_url_probe_status(_svc: &TaskService, _task_id:&str, _status:&str, _checked_at:&str) -> Result<Task> {
    Err(TaskError::pending("set_url_probe_status"))
}

pub(crate) fn record_checks(_svc: &TaskService, _args:&Value) -> Result<Task> {
    Err(TaskError::pending("record_checks"))
}

pub(crate) fn clear_checks_commit(_svc: &TaskService, _task_id:&str) -> Result<bool> {
    Err(TaskError::pending("clear_checks_commit"))
}

pub(crate) fn clear_stale_checks_runs(_svc: &TaskService, _is_live:&dyn Fn(&str) -> bool) -> Result<Vec<String>> {
    Err(TaskError::pending("clear_stale_checks_runs"))
}

pub(crate) fn set_labels(_svc: &TaskService, _task_id:&str, _labels:&[String], _actor:Actor, _source:&str, _project_id:Option<&str>) -> Result<Task> {
    Err(TaskError::pending("set_labels"))
}

pub(crate) fn derive_labels_from_diff(_svc: &TaskService, _task_id:&str, _files:&[Value]) -> Result<Option<Task>> {
    Err(TaskError::pending("derive_labels_from_diff"))
}

pub(crate) fn update_board_settings(_svc: &TaskService, _project_id:&str, _patch:&Value) -> Result<Value> {
    Err(TaskError::pending("update_board_settings"))
}
