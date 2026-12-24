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

pub fn parse_args(_argv: &[String]) -> Result<BridgeArgs, String> {
    todo!()
}

/// May this profile call the tool?
pub fn is_tool_allowed_for_profile(_profile: Option<&str>, _name: &str) -> bool {
    todo!()
}

/// `tools/list` of a profile. `platform` as Node names it (`darwin`, `linux`, `win32`).
pub fn tools_for_profile(_profile: Option<&str>, _platform: &str, _agent_type_description: &str) -> Vec<Value> {
    todo!()
}

pub fn parse_lsof(_output: &str) -> Vec<ListeningPort> {
    todo!()
}

pub fn parse_ss(_output: &str) -> Vec<ListeningPort> {
    todo!()
}

pub fn parse_claude_transcript(_text: &str) -> Vec<StoredMessage> {
    todo!()
}
