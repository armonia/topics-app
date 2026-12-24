//! Parity entry points: `None` when the name is not this module's.

use serde_json::Value;

pub fn call(_name: &str, _args: &Value) -> Option<Value> {
    None
}
