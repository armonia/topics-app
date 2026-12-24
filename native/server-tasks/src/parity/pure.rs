use serde_json::Value;

use super::Answer;

pub(crate) fn call(_name: &str, _args: &Value) -> Answer {
    None
}
