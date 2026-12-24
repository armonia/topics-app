//! The two lists of `server/routes/connections.ts`. Both files are written by
//! Bun's renewal round, so every write stays there.

use std::path::Path;

use serde_json::{json, Map, Value};

/// The rows of one of the files; no file and not a list are both empty. `None`:
/// Bun answers, because it may read what this cannot.
fn rows(path: &Path) -> Option<Vec<Map<String, Value>>> {
    let text = match std::fs::read(path) {
        Ok(bytes) => String::from_utf8(bytes).ok()?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(Vec::new()),
        Err(_) => return None,
    };
    match serde_json::from_str(&text).ok()? {
        Value::Array(items) => items.into_iter().map(|item| match item { Value::Object(map) => Some(map), _ => None }).collect(),
        _ => Some(Vec::new()),
    }
}

/// `GET /api/connections`: state only, the commands stay on the server.
pub fn list(data_dir: &Path) -> Option<Value> {
    let mut connections = rows(&data_dir.join("connections.json"))?;
    for row in &mut connections {
        row.shift_remove("checkCommand");
        row.shift_remove("renewCommand");
    }
    Some(json!({ "connections": connections }))
}

/// `GET /api/connection-requests`.
pub fn pending_requests(data_dir: &Path) -> Option<Value> {
    let mut requests = rows(&data_dir.join("connection-requests.json"))?;
    requests.retain(|r| r.get("status").and_then(Value::as_str) == Some("pending"));
    Some(json!({ "requests": requests }))
}
