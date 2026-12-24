//! Parity operations of the `external` modules.

use serde_json::Value;

/// `None`: not an operation of this group.
pub fn dispatch(_op: &str, _args: &Value) -> Option<Result<Value, String>> {
    None
}
