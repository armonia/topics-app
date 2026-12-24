use crate::api::*;
#[allow(unused_imports)]
use serde_json::Value;

pub(crate) fn add_comment(_svc: &TaskService, _args:&AddCommentArgs) -> Result<TaskComment> {
    Err(TaskError::pending("add_comment"))
}

pub(crate) fn recheck_recent_deliveries(_svc: &TaskService, _since_iso:&str) -> Result<i64> {
    Err(TaskError::pending("recheck_recent_deliveries"))
}

pub(crate) fn claim_interruption(_svc: &TaskService, _task_id:&str, _note:&str, _by:Option<&str>, _slot:Option<&str>) -> Result<Option<TaskComment>> {
    Err(TaskError::pending("claim_interruption"))
}

pub(crate) fn claim_nudge(_svc: &TaskService, _task_id:&str, _text:&str) -> Result<String> {
    Err(TaskError::pending("claim_nudge"))
}

pub(crate) fn mark_interrupted(_svc: &TaskService, _task_ids:&[String], _by:&str) -> Result<i64> {
    Err(TaskError::pending("mark_interrupted"))
}

pub(crate) fn note_stranded(_svc: &TaskService, _task_id:&str, _note:&str) -> Result<Option<TaskComment>> {
    Err(TaskError::pending("note_stranded"))
}
