use crate::api::*;
#[allow(unused_imports)]
use serde_json::Value;

pub(crate) fn bind_topic(_svc: &TaskService, _task_id:&str, _topic_id:&str, _fresh_session:bool, _own_chat:bool) -> Result<Task> {
    Err(TaskError::pending("bind_topic"))
}

pub(crate) fn record_agent_usage(_svc: &TaskService, _args:&Value) -> Result<Task> {
    Err(TaskError::pending("record_agent_usage"))
}

pub(crate) fn raise_agent_usage(_svc: &TaskService, _args:&Value) -> Result<Task> {
    Err(TaskError::pending("raise_agent_usage"))
}

pub(crate) fn node_run_of(_svc: &TaskService, _task_id:&str) -> Result<Option<String>> {
    Err(TaskError::pending("node_run_of"))
}

pub(crate) fn node_run_briefed_at(_svc: &TaskService, _task_id:&str) -> Result<Option<String>> {
    Err(TaskError::pending("node_run_briefed_at"))
}

pub(crate) fn set_node_run(_svc: &TaskService, _task_id:&str, _run_id:Option<&str>, _briefed_at:Option<&str>) -> Result<()> {
    Err(TaskError::pending("set_node_run"))
}

pub(crate) fn node_run_is_open(_svc: &TaskService, _task_id:&str) -> Result<bool> {
    Err(TaskError::pending("node_run_is_open"))
}

pub(crate) fn close_node_run(_svc: &TaskService, _task_id:&str) -> Result<()> {
    Err(TaskError::pending("close_node_run"))
}

pub(crate) fn retired_node_runs(_svc: &TaskService) -> Result<Vec<Value>> {
    Err(TaskError::pending("retired_node_runs"))
}

pub(crate) fn set_model(_svc: &TaskService, _task_id:&str, _model:Option<&str>, _effort:Patch<&str>) -> Result<Task> {
    Err(TaskError::pending("set_model"))
}
