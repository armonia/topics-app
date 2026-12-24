//! The agent's own tools.

use serde_json::{Map, Value};

use crate::api::{ToolContext, ToolResult, ToolSpec};

pub fn coding_tools() -> Vec<ToolSpec> {
    Vec::new()
}

pub async fn execute_tool(_name: &str, _input: &Map<String, Value>, _ctx: &ToolContext) -> ToolResult {
    ToolResult::error("not ported yet")
}

pub fn load_skill(_name: &str, _home: Option<&str>, _cwd: Option<&str>) -> ToolResult {
    ToolResult::error("not ported yet")
}

/// Would the API refuse this text as empty?
pub fn is_blank_for_api(text: &str) -> bool {
    text.chars().all(|c| c.is_whitespace() || c == '\u{feff}')
}
