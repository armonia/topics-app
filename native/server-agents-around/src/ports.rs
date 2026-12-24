//! What this crate needs from other slices. The server connects these; tests
//! use fakes.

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
