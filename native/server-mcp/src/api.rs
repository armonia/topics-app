//! The public surface of the crate.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The argv contract of the bridge process (`ParsedArgs`).
#[derive(Debug, Clone, Default)]
pub struct BridgeArgs {
    pub base_url: String,
    pub session_key: String,
    /// Where `daemon-state.json` lives. `None`: no daemon token goes out.
    pub topics_home: Option<PathBuf>,
    /// `dispatch`, `codex-dispatch`, `global-orchestrator` or none.
    pub profile: Option<String>,
    /// The identity of one tool call that may be made again after a restart.
    pub call_id: Option<String>,
}

/// One row of the machine's listening sockets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListeningPort {
    pub port: u32,
    pub pid: i64,
    pub command: String,
    pub host: String,
}

/// A port an agent has to avoid.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortInUse {
    pub port: u32,
    pub host: String,
    pub command: String,
    pub project: Option<String>,
}

/// The rows a transcript becomes, in the key order Bun writes them.
pub type StoredMessage = Value;

/// `readTranscript`: what to write, or the HTTP answer that refuses.
#[derive(Debug, Clone, PartialEq)]
pub enum TranscriptImport {
    Read { session_key: String, messages: Vec<StoredMessage> },
    Refused { status: u16, error: String },
}

pub use crate::bridge_argv::{own_program_bridge_launch, set_own_program, topics_mcp_bridge_launch, TOPICS_MCP_BRIDGE_FLAG, TOPICS_ROOT_ARG};
pub use crate::catalog::{is_tool_allowed_for_profile, tools_for_profile};
pub use crate::gateway::{gateway_server_spec, GatewayHttp, McpGateway};
pub use crate::http::{read_daemon_token, ToolError};
pub use crate::listening::{listeners_of, own_server_port, owners_from_trees, parse_lsof, parse_ss, ports_in_use, serves_html, ListeningPorts};
pub use crate::tools::format_ports_in_use;
pub use crate::tools::login::login_notice_input;
pub use crate::port_owner::{check_port_ownership, format_port_warning, RealPortOwnerDeps};
pub use crate::server::{node_platform, parse_args, run_stdio, Bridge, Emit, Progress, Timings};
pub use crate::squatter::{probe_port, verdict_message, RealProbeDeps};
pub use crate::transcript::{parse_claude_transcript, parse_transcript_delta, read_transcript};
