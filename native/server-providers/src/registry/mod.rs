pub mod ports;

use serde_json::Value;

/// The parity driver's operations of this group (`registry.*`).
pub async fn drive(op: &str, _input: Value) -> Result<Value, String> {
    Err(format!("unknown op {op}"))
}
