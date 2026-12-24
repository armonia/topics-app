//! Operations of this area reachable from the parity test.

use serde_json::Value;

/// `None`: the operation is not one of this area.
pub fn call(_op: &str, _args: &Value) -> Option<Value> {
    None
}
