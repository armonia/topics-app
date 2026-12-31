//! What the money area needs from other parts of the server.

use std::collections::HashSet;
use std::path::PathBuf;

use topics_server_core::rusqlite::{self, Connection};

/// A model's context window (`shared/context-window.ts`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ContextWindow {
    pub tokens: f64,
    pub known: bool,
}

/// Ordered from the mildest.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ContextLevel {
    Ok,
    Warn,
    Critical,
}

impl ContextLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            ContextLevel::Ok => "ok",
            ContextLevel::Warn => "warn",
            ContextLevel::Critical => "critical",
        }
    }
}

/// The window table and the thresholds (slice "context":
/// `shared/context-window.ts`, `shared/context-thresholds.ts`).
pub trait ContextTable: Send + Sync {
    fn context_window_for(&self, model: Option<&str>, declared: Option<f64>) -> ContextWindow;
    fn window_covering_measure(&self, window: ContextWindow, model: Option<&str>, used_tokens: f64) -> ContextWindow;
    fn window_model_for(&self, per_call: Option<&str>, requested: Option<&str>) -> Option<String>;
    fn default_context_window(&self) -> f64;
    fn level_from_percent(&self, percent: f64) -> ContextLevel;
    fn level_from_tokens(&self, used: f64) -> ContextLevel;
}

/// What the server knows about projects, cards, people and transcripts.
pub trait Workspace: Send + Sync {
    /// `projectIdForPath` (`shared/board.ts`, slice "tasks").
    fn project_id_for_path(&self, path: &str) -> String;
    /// The project of the board card this session works, `None` when it is not
    /// a card's (`boardTaskForSession`, `server/services/agent-census.ts`).
    fn board_project_for_session(&self, db: &Connection, session_key: &str) -> rusqlite::Result<Option<String>>;
    /// People born from a channel only (`scripts/lib/person-identities.ts`).
    fn channel_only_people(&self, db: &Connection) -> rusqlite::Result<HashSet<String>>;
    /// Whether a topic icon names a messaging channel (`shared/channel-origin.ts`).
    fn is_channel_icon(&self, icon: &str) -> bool;
    /// `findClaudeTranscript` (slice "chat"): the file, when it exists.
    fn find_claude_transcript(&self, cwd: &str, claude_session_id: &str) -> Option<PathBuf>;
    /// `claudeTranscriptPath` (slice "chat"): the file, existing or not.
    fn claude_transcript_path(&self, cwd: &str, claude_session_id: &str) -> PathBuf;
    /// `newestClaudeId("opus")` (slice "native").
    fn newest_claude_opus(&self) -> String;
    /// `worktreeRootDir()` (slice "worktree").
    fn worktrees_root(&self) -> PathBuf;
}

/// The zone the person is in (`server/lib/device-time-zone.ts`), as an IANA name.
pub trait DeviceClock: Send + Sync {
    fn device_time_zone(&self) -> String;
}

/// One window of the plan, as `server/providers/native/usage-window.ts` reads it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PlanWindow {
    pub utilization: f64,
    pub resets_at_ms: Option<f64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct PlanUsage {
    pub five_hour: Option<PlanWindow>,
    pub seven_day: Option<PlanWindow>,
}

/// The login the sampler reads (slice "native": token, profile, usage).
pub trait PlanLogin: Send + Sync {
    /// The address of the login, from its profile. `None`: unknown.
    fn login_email(&self) -> Result<Option<String>, String>;
    fn read_usage(&self) -> Result<Option<PlanUsage>, String>;
}

/// One account of the rotation (`CloudAccountRow`, slice of the cloud accounts).
#[derive(Debug, Clone, PartialEq)]
pub struct CloudAccountRow {
    /// The plan tier of its login (`rateLimitTier`), which sizes its week in the pace.
    pub tier: Option<String>,
    pub account: String,
    pub label: Option<String>,
    /// `ok`, `quota`, `billing`, `github`, `refused`.
    pub state: String,
    pub five_hour: Option<f64>,
    pub seven_day: Option<f64>,
    pub until: Option<f64>,
    pub week_resets_at_ms: Option<f64>,
}

/// `ACCOUNT_QUOTA_THRESHOLD` of the cloud accounts.
pub const ACCOUNT_QUOTA_THRESHOLD: f64 = 95.0;

/// The usage hub over HTTP. Both calls time out after two seconds.
pub trait HubSource: Send + Sync {
    /// The hub's address, `None` when there is none.
    fn base(&self) -> Option<String>;
    /// The JSON body of a 2xx answer.
    fn get_json(&self, url: &str) -> Result<serde_json::Value, String>;
    /// Whether the answer was 2xx.
    fn post_json(&self, url: &str, body: &str) -> Result<bool, String>;
}
