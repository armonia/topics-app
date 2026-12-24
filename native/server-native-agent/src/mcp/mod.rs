//! MCP client, fleet and sign-in.

use serde_json::{Map, Value};

use crate::api::{ToolResult, ToolSpec};

pub fn is_mcp_tool(name: &str) -> bool {
    name.starts_with("mcp__")
}

pub fn mcp_tool_specs() -> Vec<ToolSpec> {
    Vec::new()
}

pub async fn execute_mcp_tool(name: &str, _input: &Map<String, Value>) -> ToolResult {
    ToolResult::error(format!("unknown MCP tool: {name}"))
}
