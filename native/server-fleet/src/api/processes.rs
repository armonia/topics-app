//! Process tree, liveness, bounded spawns, reapers.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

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

/// `runBounded`.
pub async fn run_bounded(_argv: &[String], _options: SpawnOptions) -> BoundedResult {
    unimplemented!()
}

/// `getDescendantPids`.
pub async fn descendant_pids(_pid: u32, _fresh: bool) -> HashSet<u32> {
    unimplemented!()
}

/// `getPidStartTimes`.
pub async fn pid_start_times(_pids: &[u32]) -> HashMap<u32, String> {
    unimplemented!()
}

/// `killProcessTree`.
pub async fn kill_process_tree(_pid: u32, _grace: Duration, _group: bool) {
    unimplemented!()
}

/// `isPidAlive`.
pub fn is_pid_alive(_pid: u32) -> bool {
    unimplemented!()
}
