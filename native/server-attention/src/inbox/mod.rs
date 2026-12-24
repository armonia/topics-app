//! See the facade in `crate::api`.

use serde_json::Value;
use crate::api::Refused;
use topics_server_core::rusqlite::Connection;

pub(crate) fn list_rules(_db: &Connection, _mailbox: Option<&str>) -> Result<Vec<Value>, Refused> {
    todo!()
}
pub(crate) fn create_rule(_db: &Connection, _id: &str, _input: &Value, _mailboxes: &[Value], _now_ms: i64) -> Result<Value, Refused> {
    todo!()
}
pub(crate) fn remove_rule(_db: &Connection, _id: &str) -> Result<bool, Refused> {
    todo!()
}

/// Parity driver: one operation of this area, on JSON input.
pub fn drive(op: &str, _input: &Value) -> Result<Value, String> {
    Err(format!("unknown operation {op}"))
}
