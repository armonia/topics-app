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
