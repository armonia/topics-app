use crate::api::*;
#[allow(unused_imports)]
use serde_json::Value;

pub(crate) fn update(_svc: &TaskService, _args:&UpdateArgs) -> Result<Task> {
    Err(TaskError::pending("update"))
}

pub(crate) fn claim(_svc: &TaskService, _args:&Value) -> Result<Option<Task>> {
    Err(TaskError::pending("claim"))
}

pub(crate) fn release(_svc: &TaskService, _args:&Value) -> Result<Task> {
    Err(TaskError::pending("release"))
}

pub(crate) fn defer_for_wait(_svc: &TaskService, _args:&Value) -> Result<Task> {
    Err(TaskError::pending("defer_for_wait"))
}

pub(crate) fn bump_dispatch_attempt(_svc: &TaskService, _task_id:&str, _max_attempts:i64) -> Result<Option<Task>> {
    Err(TaskError::pending("bump_dispatch_attempt"))
}

pub(crate) fn overflow_to_machine(_svc: &TaskService, _args:&Value) -> Result<Option<Task>> {
    Err(TaskError::pending("overflow_to_machine"))
}

pub(crate) fn has_heavy_in_flight(_svc: &TaskService) -> Result<bool> {
    Err(TaskError::pending("has_heavy_in_flight"))
}

pub(crate) fn live_agents(_svc: &TaskService, _project_id:Option<&str>) -> Result<i64> {
    Err(TaskError::pending("live_agents"))
}

pub(crate) fn count_on_machine(_svc: &TaskService, _machine_id:&str) -> Result<i64> {
    Err(TaskError::pending("count_on_machine"))
}

pub(crate) fn count_running_on_machine(_svc: &TaskService, _machine_id:&str, _except_task_id:Option<&str>) -> Result<i64> {
    Err(TaskError::pending("count_running_on_machine"))
}

pub(crate) fn resting_on_machine(_svc: &TaskService, _machine_id:&str) -> Result<Vec<String>> {
    Err(TaskError::pending("resting_on_machine"))
}

pub(crate) fn ask_parked_children(_svc: &TaskService, _task_id:&str, _by:Option<&str>, _even_if_live:bool) -> Result<Option<Task>> {
    Err(TaskError::pending("ask_parked_children"))
}

pub(crate) fn sweep_parked_children(_svc: &TaskService, _by:Option<&str>, _eligible:&dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
    Err(TaskError::pending("sweep_parked_children"))
}

pub(crate) fn waited_out_if_capped(_svc: &TaskService, _task_id:&str) -> Result<Option<Task>> {
    Err(TaskError::pending("waited_out_if_capped"))
}

pub(crate) fn sweep_machine_waited_out(_svc: &TaskService, _eligible:&dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
    Err(TaskError::pending("sweep_machine_waited_out"))
}

pub(crate) fn sweep_waited_out(_svc: &TaskService, _eligible:&dyn Fn(&str) -> bool, _busy:&dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
    Err(TaskError::pending("sweep_waited_out"))
}

pub(crate) fn sweep_unresolved_project_parked(_svc: &TaskService, _resolvable:&dyn Fn(&str) -> bool) -> Result<Vec<Task>> {
    Err(TaskError::pending("sweep_unresolved_project_parked"))
}

pub(crate) fn sweep_unowned_backlog(_svc: &TaskService) -> Result<Vec<Task>> {
    Err(TaskError::pending("sweep_unowned_backlog"))
}

pub(crate) fn set_dispatch_state(_svc: &TaskService, _task_id:&str, _state:Option<&str>, _error:Patch<&str>) -> Result<Task> {
    Err(TaskError::pending("set_dispatch_state"))
}

pub(crate) fn set_dispatch_weight(_svc: &TaskService, _task_id:&str, _weight:Option<&str>) -> Result<Task> {
    Err(TaskError::pending("set_dispatch_weight"))
}

pub(crate) fn get_global_auto_dispatch(_svc: &TaskService) -> Result<bool> {
    Err(TaskError::pending("get_global_auto_dispatch"))
}

pub(crate) fn set_global_auto_dispatch(_svc: &TaskService, _on:bool) -> Result<bool> {
    Err(TaskError::pending("set_global_auto_dispatch"))
}

pub(crate) fn get_global_cap(_svc: &TaskService) -> Result<Value> {
    Err(TaskError::pending("get_global_cap"))
}

pub(crate) fn set_global_cap(_svc: &TaskService, _patch:&Value) -> Result<Value> {
    Err(TaskError::pending("set_global_cap"))
}

pub(crate) fn project_paused(_svc: &TaskService, _project_id:Option<&str>) -> Result<bool> {
    Err(TaskError::pending("project_paused"))
}

pub(crate) fn get_checks_mem_floor_gb(_svc: &TaskService) -> Result<f64> {
    Err(TaskError::pending("get_checks_mem_floor_gb"))
}

pub(crate) fn set_checks_mem_floor_gb(_svc: &TaskService, _gb:f64) -> Result<f64> {
    Err(TaskError::pending("set_checks_mem_floor_gb"))
}

pub(crate) fn agent_spend_clears_at(_svc: &TaskService, _cap_cents:f64) -> Result<Option<f64>> {
    Err(TaskError::pending("agent_spend_clears_at"))
}
