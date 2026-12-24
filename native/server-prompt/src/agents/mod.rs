use serde_json::Value;

/// One operation of the parity driver (`src/bin/driver.rs`).
pub fn drive(op: &str, _args: &Value) -> Result<Value, String> {
    Err(format!("unknown op {op}"))
}

/// Placeholders until the agents files land.
pub fn context_window_for(_model: Option<&str>, declared: Option<u64>) -> u64 {
    declared.unwrap_or(1_000_000)
}

pub fn global_board_snapshot(_db: &topics_server_core::rusqlite::Connection) -> Option<String> {
    None
}
