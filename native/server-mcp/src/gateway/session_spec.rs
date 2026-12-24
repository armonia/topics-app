//! `gateway/session-spec.ts`: the entry a CLI session gets to reach the gateway.

use std::path::Path;

use serde_json::{json, Value};

use super::config::read_settings;
use crate::http::read_daemon_token;

/// `None` while nothing is configured: no tool schema for a fresh install.
pub fn gateway_server_spec(base_url: &str, app_data_dir: &Path, topics_home: &Path) -> Option<Value> {
    let s = read_settings(app_data_dir);
    if s.children.is_empty() && s.skills_dir.is_empty() && s.distilled_dir.is_empty() {
        return None;
    }
    let token = read_daemon_token(topics_home)?;
    Some(json!({ "type": "http", "url": format!("{}/api/mcp/gateway", base_url.trim_end_matches('/')), "headers": { "x-daemon-token": token } }))
}
