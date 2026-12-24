//! See the facade in `crate::api`.

use serde_json::Value;

/// Parity driver: one operation of this area, on JSON input.
pub fn drive(op: &str, _input: &Value) -> Result<Value, String> {
    Err(format!("unknown operation {op}"))
}
