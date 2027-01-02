//! What a tool may do on this machine, and the guards against deletions.

mod host;
mod isolation;
mod js;
mod permissions;
mod push;
pub mod review;
mod rm;
mod rm_allow;
mod rm_opaque;
mod rm_stdin;
mod rm_targets;
mod search_root;
mod signal;
mod write_roots;

use std::collections::HashSet;
use std::sync::Arc;

pub use host::{host_guards, split_erasable_folders, HostGuards};
pub use isolation::{ensure_isolated_workspace, isolated_path_for, session_workspace, NATIVE_CHAT_ADOPT_IDLE_MS};
pub use permissions::{decide, kill_guard_reason, level_for, paths_created_by, record_turn_created_paths, rm_guard_refusal, turn_temp_dir, watch_turn_creations, DEFAULT_AUTONOMY};
pub use search_root::{resolve_search_root, SearchRoot};
pub use signal::{guarded_command, signal_guard_dir, GUARD as SIGNAL_GUARD, MAX_BY_CWD, PREAMBLE as SIGNAL_PREAMBLE};
pub use write_roots::{default_write_roots_file, inside_any_root, load_write_roots, WRITE_ROOTS_FILE};

pub use crate::guards::{Approved, Lift};
pub use crate::rm_proof::ssh_alone;
use crate::ports::LiveCheckout;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolDecision {
    Allow,
    Deny { reason: String },
}

/// What this turn may remove or overwrite beyond the generic temp exception.
/// The paths are the caller's: only symlinks in an rm target are followed here.
#[derive(Debug, Clone, Default)]
pub struct TurnScope {
    pub temp_dir: Option<String>,
    pub created_paths: HashSet<String>,
    /// The `bash` call's own cwd, to resolve a relative `rm` target against.
    pub cwd: Option<String>,
    /// The checkout the production server runs from (`productionRoot`).
    pub live_checkout: Option<String>,
    /// Folder every worktree lives in.
    pub worktree_root: Option<String>,
    /// The `agentDeletableFolders` setting.
    pub deletable_folders: Vec<String>,
    /// Judges a `bash` that would move the HEAD of `live_checkout`.
    pub live_guard: Option<Arc<dyn LiveCheckout>>,
    /// The command is one push with a lease to the agent's own branch, and a reviewer judges it after
    /// `decide`. Only the permission reviewer sets it: the native engine has nobody behind it.
    pub leased_push_is_reviewed: bool,
    /// Set only to ask whether a person's yes may lift a refusal (`lift`).
    pub approved: Approved,
}
