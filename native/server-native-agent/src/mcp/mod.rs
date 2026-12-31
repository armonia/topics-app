//! MCP client, fleet and sign-in.
//!
//! The free functions of the public surface work on the fleet the host
//! [`install`]s; before that there is no MCP tool.

pub mod client;
pub mod fleet;
pub mod oauth;

use std::sync::{Arc, OnceLock};

use serde_json::{Map, Value};

use crate::access::Env;
use crate::api::{OnOutput, ToolResult, ToolSpec};
use crate::ports::{McpChildEnv, McpInheritance};

pub use client::{connect_mcp_server, McpConnection, McpError, McpToolDescriptor};
pub use fleet::{is_mcp_tool, McpFleet};
pub use oauth::McpOAuth;

static FLEET: OnceLock<McpFleet> = OnceLock::new();

/// Once, at boot. A second call is ignored.
pub fn install(inheritance: Arc<dyn McpInheritance>, child_env: Arc<dyn McpChildEnv>) -> &'static McpFleet {
    FLEET.get_or_init(|| {
        let oauth = McpOAuth::new(Arc::new(topics_server_core::dirs::app_data_dir), inheritance.clone());
        McpFleet::new(Env::process(), inheritance, child_env, oauth)
    })
}

pub fn installed() -> Option<&'static McpFleet> {
    FLEET.get()
}

pub fn mcp_tool_specs() -> Vec<ToolSpec> {
    installed().map(McpFleet::tool_specs).unwrap_or_default()
}

pub async fn execute_mcp_tool(name: &str, input: &Map<String, Value>, on_output: Option<&OnOutput>) -> ToolResult {
    match installed() {
        Some(fleet) => fleet.execute(name, input, on_output).await,
        None => ToolResult::error(format!("unknown MCP tool: {name}")),
    }
}

/// The client of the Topics server itself, which serves https with a
/// self-signed certificate on loopback (`mcp::client` of the turn host).
pub(crate) fn client() -> Option<reqwest::Client> {
    crate::outbound_client::client_builder().danger_accept_invalid_certs(true).build().ok()
}
