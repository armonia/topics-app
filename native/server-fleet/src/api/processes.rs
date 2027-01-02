//! Process tree, liveness, bounded spawns, reapers.

use std::collections::HashMap;
use std::time::Duration;

pub use crate::processes::census::{census_once, format_census, Runner as OrphanCensusRunner};
pub use crate::processes::cwds::{decode_lsof_name, read_process_cwds, read_process_cwds_from, CwdsFrom, ProcessCwd, ProcessRead, Unread};
pub use crate::processes::executable::{probe_binary_path, ProbeResult};
pub use crate::processes::exit_wake::{
    cap_stop_text, process_exit_last_line, process_exit_text, wake_delivered, wake_owed_at_exit, Delivery as WakeDelivery, ExitFacts, Outcome as WakeOutcome,
    Request as WakeRequest, Wakes, WAKE_TAIL_LINES,
};
pub use crate::processes::liveness::{system as liveness, ExitWatch, Watched};
pub use crate::processes::misc::{
    format_terminal_kill_log, kill_agent_process_tree, record_server_spawn, recorded_exit_code, server_spawn_counts, sweep_fleet_nice, TERMINAL_KILL_REASONS,
};
pub use crate::processes::pty_bridge::{identify_bridge_process, with_bridge_process, ActiveBridge, BridgeProcess};
pub use crate::processes::reaper::{start_process_reaper, Server as ReaperServer};
pub use crate::processes::reaper_rules::{normalize_setting as normalize_process_reaper_setting, parse_settings as parse_process_reaper_settings};
pub use crate::processes::shell_text::shell_exec_text;
pub use crate::processes::snapshot::{read_process_states, read_process_table, read_start_times};
pub use crate::processes::spawn::{reap_bounded_groups, run_bounded, set_spawn_env_hook, spawn_bounded, BoundedProcess, Launch, Signal};
pub use crate::processes::tree::{descendant_pids, kill_process_tree, pid_start_times, read_proc_table_text, started_under, PROC_TABLE_DEADLINE};
pub use crate::processes::wait::{
    await_process, clamp_wait_timeout, close_watches_of_session, compile_until, is_watched_by_session, open_watch, watches_for_process, OpenWatch as OpenWatchHandle, WaitOutcome,
    WaitSlice, WallClock, WAIT_DEFAULT_TIMEOUT_MS, WAIT_POLL_MS,
};

/// `SPAWN_TIMEOUT` of `bounded-spawn.ts`.
pub mod spawn_timeout {
    use std::time::Duration;
    pub const QUERY: Duration = Duration::from_secs(30);
    pub const WRITE: Duration = Duration::from_secs(120);
    pub const COMMIT: Duration = Duration::from_secs(300);
    pub const LONG: Duration = Duration::from_secs(600);
}

#[derive(Debug, Clone, Default)]
pub struct SpawnOptions {
    pub cwd: Option<std::path::PathBuf>,
    /// `None` inherits the server's environment.
    pub env: Option<HashMap<String, String>>,
    pub stdin_data: Option<Vec<u8>>,
    pub timeout: Duration,
    pub grace: Option<Duration>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BoundedResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub spawn_failed: bool,
    pub spawn_error: Option<String>,
}

/// `isPidAlive`.
pub fn is_pid_alive(pid: u32) -> bool {
    liveness().is_pid_alive(pid)
}

/// `livePids`.
pub async fn live_pids(pids: &[u32]) -> Vec<u32> {
    liveness().live_pids(pids).await
}

/// What this area asks of the terminals. The wiring that owns them puts a
/// [`TerminalsPort`] in the registry; until then the loops that need it say so.
pub trait Terminals: Send + Sync {
    /// Every live PTY with a known root pid (`getFleetSessionRefs`).
    fn fleet_pids(&self) -> Vec<u32>;
    /// Live agent PTYs, shells excluded (`getClaudeSessionsForDetection`).
    fn agent_sessions(&self) -> Vec<crate::api::commands::DetectionSession>;
    /// (id, attached, is sub agent) of the live sessions.
    fn roster(&self) -> Vec<(String, bool, bool)>;
    /// Parks orphan sessions.
    fn park(&self, ids: &[String]);
}

pub struct TerminalsPort(pub std::sync::Arc<dyn Terminals>);
pub use crate::processes::readout::{machine_readout_dir, LocalReadout};
