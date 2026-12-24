//! What this crate needs from other slices. The server connects these; tests
//! use fakes.


/// `server/lib/subagent-store.ts`, read by the memory gate of a child.
pub trait SubagentRows {
    fn count_local_children_born_since(&self, parent_session_key: &str, since_iso: &str) -> usize;
}

/// A finished git command.
pub struct GitOutput {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// Git and the branch transport of the card lane (`run-git`, `git-own-root`,
/// `branch-on-origin`).
pub trait BundleGit {
    /// Runs with the commit identity and `GIT_TERMINAL_PROMPT=0`, plus `env`.
    fn run(&self, cwd: &str, args: &[&str], env: &[(&str, &str)]) -> GitOutput;
    fn is_own_git_root(&self, path: &str) -> bool;
    fn is_plain_branch_name(&self, name: &str) -> bool;
    fn carried_ref(&self, branch: &str) -> String;
    fn bundle_branch(&self, repo: &str, branch: &str, margin_commits: u32) -> Option<Vec<u8>>;
}

/// `server/lib/device-time-zone.ts`: the user's wall clock.
pub trait WallClock {
    /// `nextWallClockAfter(after_ms, minutes_of_day)` in the user's zone.
    fn next_wall_clock_after(&self, after_ms: f64, minutes_of_day: u32) -> f64;
}

/// The settings and the database row the reasoning language is read from.
pub trait Reasoning {
    /// `getAppSettings().outputLanguage`.
    fn output_language(&self) -> Option<String>;
    /// The `value` of the `ui_state` row, `None` when missing or unreadable.
    fn ui_state(&self, key: &str) -> Option<String>;
}


/// What the terminals say to the rest of the server (`terminal-shared`,
/// `attention/terminal-turns`, `terminal-session-create`).
pub trait TerminalEvents {
    fn broadcast(&self, frame: &serde_json::Value);
    fn attention(&self, id: &str, session: &crate::terminals::terminal_state::TerminalSession, busy: bool);
    fn auto_name_codex(&self, rollout_id: &str);
    fn auto_name_opencode(&self, session_id: &str);
}

pub struct SessionProject {
    pub topic_id: String,
    pub project_path: Option<String>,
}

/// `providers/session-pids` and `lib/session-project-map`.
pub trait SessionProjects {
    fn session_cli_pids(&self) -> Vec<(String, i64)>;
    fn resolve_session_projects(&self, keys: &[String]) -> Result<std::collections::HashMap<String, SessionProject>, String>;
}

pub struct BridgeCommand {
    pub cmd: String,
    pub args: Vec<String>,
    pub reason: String,
    pub path: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatchdogStep {
    Ok,
    SoftReset,
    Sigterm,
}

/// What the PTY bridge connection needs from other files: `lib/pty-bridge-selection`,
/// `utils/path-env`, `lib/child-env`, `lib/pty-bridge-process`, `lib/bridge-watchdog`,
/// `lib/fleet-usage`, `lib/terminal-kill` and the message and roster handlers.
pub trait BridgeHost: Send + Sync {
    fn register_fleet_socket(&self, kind: &str, socket: &str);
    fn resolve_bridge_command(&self) -> BridgeCommand;
    /// The whole environment of the bridge: no gateway token, augmented `PATH`.
    fn bridge_env(&self) -> Vec<(String, String)>;
    /// `(pid, implementation, started at)` of the process holding the socket.
    fn identify_bridge(&self, socket: &str) -> Option<(i64, String, String)>;
    fn on_bridge_message(&self, frame: serde_json::Value);
    fn reconcile(&self) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + '_>>;
    fn broadcast_sessions(&self);
    fn watchdog_step(&self, now: std::time::Instant, last_pong: std::time::Instant, last_byte: std::time::Instant, armed_at: Option<std::time::Instant>) -> WatchdogStep;
    /// One kill line per live session: the recycled bridge takes them all down.
    fn log_bridge_recycle_kills(&self, reason: &str);
}


// --- machine -----------------------------------------------------------------

/// The `agentBinPaths` app setting (slice of the settings, its only writer).
pub trait AgentBinSettings: Sync {
    fn agent_bin_paths(&self) -> Option<String>;
    fn set_agent_bin_paths(&self, value: Option<String>);
}

/// The binary resolvers other slices own: `claude-bin`, `codex-bin`, `kimi-bin`.
pub trait ForeignBins {
    fn claude_bin(&self) -> Option<String>;
    fn codex_bin(&self) -> Option<String>;
    fn kimi_bin(&self) -> Option<String>;
    fn reset_bin_caches(&self);
}

pub struct VisionReply {
    pub status: u16,
    pub body: String,
}

/// The HTTPS call to the vision provider. `Err` is the network error message.
pub trait VisionTransport {
    fn post(&self, url: &str, headers: &[(&str, &str)], body: &str, timeout_ms: u64) -> Result<VisionReply, String>;
}
