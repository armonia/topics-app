//! What the codex group needs from parts of the server it does not own. The
//! integration connects them; [`super::fake::FakeHost`] stands in for tests.

use std::path::PathBuf;

use async_trait::async_trait;
use serde_json::{Map, Value};

use crate::api::{ChatMessage, ProviderUsage, UserInputSchema};

/// The install locations of a CLI (`lib/codex-bin.ts`, resolved by `lib/cli-bin.ts`).
#[derive(Debug, Clone)]
pub struct BinSpec {
    pub agent_id: &'static str,
    pub binary: &'static str,
    pub env_var: &'static str,
    pub windows_dirs: Vec<PathBuf>,
    pub posix_paths: Vec<PathBuf>,
}

/// The stdio MCP server that gives a session the Topics tools.
#[derive(Debug, Clone)]
pub struct McpBridge {
    pub command: String,
    pub args: Vec<String>,
}

/// The `chat_forks` row of a session (`lib/chat-fork-store.ts`).
#[derive(Debug, Clone)]
pub struct ForkOrigin {
    pub runtime: String,
    pub parent_ref: Option<String>,
    pub parent_at: Option<String>,
}

/// `utils/executable.ts`.
#[derive(Debug, Clone, Default)]
pub struct BinaryProbe {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

/// A hold of `lib/provider-hold.ts`.
#[derive(Debug, Clone)]
pub struct ProviderHold {
    pub window: Option<String>,
    pub since_ms: Option<i64>,
}

/// One sample of `usage/quota-readings.ts`; `t` is in seconds.
#[derive(Debug, Clone, Copy)]
pub struct QuotaSample {
    pub pct: f64,
    pub t: f64,
}

#[derive(Debug, Clone)]
pub struct QuotaReading {
    pub provider: String,
    pub week: Option<QuotaSample>,
    pub five_h: Option<QuotaSample>,
}

/// The running clock of `armProviderTurnTimeout`; dropping it disarms it.
pub trait TurnDeadline: Send + Sync {
    fn note_activity(&self);
}

#[async_trait]
pub trait CodexHost: Send + Sync {
    /// `process.env[key]`.
    fn env(&self, key: &str) -> Option<String>;
    /// `createBinResolver(spec).resolve()`: the chosen path, the env override,
    /// `PATH`, the known locations.
    fn resolve_bin(&self, spec: &BinSpec) -> Option<String>;
    async fn probe_binary(&self, path: &str) -> BinaryProbe;
    /// `sharedEgressProxyEnv()`.
    fn egress_env(&self) -> Vec<(String, String)>;

    fn is_global_orchestrator(&self, session_key: &str) -> bool;
    fn is_eligible_global_orchestrator(&self, session_key: &str) -> bool;
    /// `topicsMcpBridgeSpec`; `None` when it cannot be mounted.
    fn mcp_bridge(&self, session_key: &str, profile: Option<&str>) -> Option<McpBridge>;
    /// `getTopicWorkspaceForSession`.
    fn topic_workspace(&self, session_key: &str) -> Option<String>;
    /// `resolveCodexReasoningEffort`.
    fn reasoning_effort(&self, topic_override: Option<&str>) -> Option<String>;
    /// `applyJobQuota`: may add to the environment; returns the quota applied.
    fn apply_job_quota(&self, session_key: &str, env: &mut Vec<(String, String)>) -> Option<u32>;
    /// `demoteAgentCli`.
    fn demote_agent_cli(&self, session_key: &str, workspace: &str, pid: u32);
    /// `armProviderTurnTimeout` with `isHumanHold`: `on_expired` is called once.
    fn arm_turn_timeout(&self, session_key: &str, on_expired: Box<dyn FnOnce() + Send>) -> Box<dyn TurnDeadline>;
    fn is_spawned_child_session(&self, session_key: &str) -> bool;
    /// `detectUserInputRequest`.
    fn detect_user_input(&self, name: &str, input: Option<&Map<String, Value>>) -> Option<UserInputSchema>;
    /// `freshSessionPreamble`.
    fn fresh_session_preamble(&self, session_key: &str, history: &[ChatMessage]) -> String;
    /// `contextTokensFromUsage`.
    fn context_tokens(&self, usage: &ProviderUsage) -> f64;

    /// `readForkOrigin`; `None` also when the table cannot be read.
    fn fork_origin(&self, session_key: &str) -> Option<ForkOrigin>;
    /// `consumeFork`: `chat_forks` has its writer elsewhere.
    async fn consume_fork(&self, session_key: &str);

    /// `zonedWallToMs(wall, systemTimeZone())`; `month` is 1 to 12, an
    /// overflowing day rolls into the next month as `Date.UTC` does.
    fn local_wall_to_ms(&self, year: i64, month: u32, day: u32, hour: u32, minute: u32) -> Option<i64>;

    /// `providerHold(now, key)`.
    fn provider_hold(&self, now_ms: i64, key: &str) -> Option<ProviderHold>;
    fn clear_provider_hold(&self, key: &str);
    /// `readQuotaReadings()`; `None` when there is no usage history.
    fn quota_readings(&self) -> Option<Vec<QuotaReading>>;

    /// `resolveOwningProject` of the external Claude sessions.
    fn owning_project(&self, cwd: &str, candidates: &[String]) -> Option<String>;

    /// `createIncrementalJsonlScanner`: feeds `scan` the lines appended to
    /// `path` since the last call and returns the state folded so far, or
    /// `None` when the file cannot be read.
    fn scan_title(&self, path: &str, scan: &(dyn Fn(&mut super::title::TitleState, &[&str]) + Sync)) -> Option<super::title::TitleState>;
}
