use serde_json::Value;

/// One operation of the parity driver (`src/bin/driver.rs`).
pub fn drive(op: &str, _args: &Value) -> Result<Value, String> {
    Err(format!("unknown op {op}"))
}

/// Placeholder until the thread files land.
pub fn load_history(_db: &topics_server_core::rusqlite::Connection, _session_key: &str) -> topics_server_core::rusqlite::Result<Vec<crate::api::HistoryMessage>> {
    Ok(Vec::new())
}
