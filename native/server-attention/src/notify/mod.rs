//! See the facade in `crate::api`.

use serde_json::Value;

pub(crate) fn record_notification_row(_db: &topics_server_core::rusqlite::Connection, _input: &crate::api::NotificationRecordInput, _now_ms: i64, _archived: &dyn Fn(&str) -> bool) -> Option<Value> {
    todo!()
}
pub(crate) async fn send_push_to_all(_push: &dyn crate::ports::PushPorts, _payload: crate::api::OutgoingPushPayload) -> Result<crate::api::DeliverySummary, String> {
    todo!()
}
pub(crate) fn vapid_public_key(_path: &std::path::Path) -> Result<String, String> {
    todo!()
}

/// Parity driver: one operation of this area, on JSON input.
pub fn drive(op: &str, _input: &Value) -> Result<Value, String> {
    Err(format!("unknown operation {op}"))
}
