use serde_json::Value;

use super::Answer;
use crate::api::TaskService;

pub(crate) fn call(_svc: &TaskService, _name: &str, _args: &Value) -> Answer {
    None
}
