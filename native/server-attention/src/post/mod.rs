//! See the facade in `crate::api`.

use serde_json::Value;

pub(crate) fn list_visible_waits(_db: &topics_server_core::rusqlite::Connection, _now_ms: i64, _owner: Option<(crate::api::WaitOwnerKind, &str)>) -> Result<Vec<Value>, String> {
    todo!()
}
pub(crate) fn mail_wait_hold_sql(_card_column: &str) -> String {
    todo!()
}

/// Parity driver: one operation of this area, on JSON input.
pub fn drive(op: &str, _input: &Value) -> Result<Value, String> {
    Err(format!("unknown operation {op}"))
}
