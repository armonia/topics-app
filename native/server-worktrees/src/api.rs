//! The public surface: shared types, then what each module exports.

use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use topics_server_files::exec;

/// `Worktree` of `shared/types.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub branch_name: Option<String>,
    pub base_ref: Option<String>,
    /// `branch`, `reuse` or `detached`.
    pub mode: String,
    pub abs_path: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub archived_checkout_ref: Option<String>,
    pub is_pushed: bool,
    pub branch_renamed: bool,
    /// `pending`, `ready` or `error`.
    pub status: String,
    #[serde(default)]
    pub error_message: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub session_ref: Option<String>,
}

/// What a git command answered (`GitRunResult` of `own-commits.ts`).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct GitResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl GitResult {
    pub fn ok(&self) -> bool {
        self.code == 0
    }
}

/// `git <args>` in `cwd`: a process that did not start or did not finish is code -1.
pub fn git(cwd: &Path, args: &[&str], timeout: Duration) -> GitResult {
    match exec::git(cwd, args, timeout) {
        Ok(out) => GitResult { code: out.code.unwrap_or(-1), stdout: out.stdout, stderr: out.stderr },
        Err(error) => GitResult { code: -1, stdout: String::new(), stderr: error.to_string() },
    }
}

/// The tables this slice is the one writer of.
pub const OWNED_TABLES: &[&str] = &["worktrees"];

// ---- git: status, diffs, checkpoints ----
pub use crate::git::*;

// ---- branches: custody, delivery, what is on main ----
pub use crate::branches::*;

// ---- lifecycle: create, register, relocate, delete ----
pub use crate::lifecycle::*;

// ---- cleanup: collection, slimming, quarantine ----
pub use crate::cleanup::*;
