//! What the muse group needs from other parts of the server.

use std::collections::BTreeMap;

use async_trait::async_trait;

use crate::api::ChatMessage;

/// The command and argv of the Topics MCP bridge (`topicsMcpBridgeSpec`).
#[derive(Debug, Clone)]
pub struct BridgeSpec {
    pub command: String,
    pub args: Vec<String>,
}

/// The idle deadline of one turn (`armProviderTurnTimeout`): 30 minutes without
/// activity, re-armed while a person is asked something. Dropping it disarms it.
#[async_trait]
pub trait TurnDeadline: Send + Sync {
    fn note_activity(&self);
    /// Resolves once the deadline is over.
    async fn expired(&self);
}

#[derive(Debug, Clone, Default)]
pub struct BinaryProbe {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

#[async_trait]
pub trait MuseHost: Send + Sync {
    /// `resolveMuseBin`.
    fn muse_bin(&self) -> Option<String>;
    /// `probeBinaryPath`.
    async fn probe_binary(&self, path: &str) -> BinaryProbe;
    /// `getTopicWorkspaceForSession`.
    async fn topic_workspace(&self, session_key: &str) -> Option<String>;
    /// `resolveMuseReasoningEffort`.
    fn reasoning_effort(&self, topic_override: Option<&str>) -> Option<String>;
    /// `freshSessionPreamble` (`handoff.ts`): empty when there is nothing to hand over.
    async fn fresh_session_preamble(&self, session_key: &str, history: &[ChatMessage]) -> String;
    /// `topicsMcpBridgeSpec`; `dispatch_only` is the narrow surface of a task chat.
    async fn bridge_spec(&self, session_key: &str, dispatch_only: bool) -> Result<BridgeSpec, String>;
    /// `applyJobQuota`: adds the core quota of a dispatched task chat to `env`.
    async fn apply_job_quota(&self, session_key: &str, env: &mut BTreeMap<String, String>);
    /// `demoteAgentCli`.
    async fn demote_agent_cli(&self, session_key: &str, workspace: &str, pid: u32);
    /// `isHumanHold`.
    fn is_human_hold(&self, session_key: &str) -> bool;
    /// `armProviderTurnTimeout`.
    fn arm_turn_deadline(&self, session_key: &str) -> Box<dyn TurnDeadline>;
}

/// The two settings files `mcp-inheritance.ts` reads through their owners.
pub trait McpSettings: Send + Sync {
    /// `readAgentToolsSettings().parkedMcp`.
    fn parked_mcp(&self) -> Vec<String>;
    /// Has the built-in gateway something to mount (`readGatewaySettings`)?
    fn gateway_configured(&self) -> bool;
}
