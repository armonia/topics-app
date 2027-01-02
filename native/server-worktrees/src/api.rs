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
    /// Always written, `null` included, as the Bun store does.
    #[serde(default)]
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

    /// It answered for the whole folder: a directory git cannot open is skipped,
    /// named on stderr only, and the exit code is still 0.
    pub fn complete(&self) -> bool {
        self.ok() && self.stderr.trim().is_empty()
    }
}

/// Deadlines of `scripts/lib/git/bounded-spawn.ts`.
pub const QUERY: Duration = exec::QUERY;
pub const LONG: Duration = Duration::from_secs(600);
/// The exit code of a git stopped by its deadline.
pub const TIMEOUT_CODE: i32 = 124;

/// `runGit` of `scripts/lib/git/run-git.ts`: `git -C <cwd> <args>`, never an error.
pub fn run_git(cwd: &Path, args: &[&str], env: Vec<(String, String)>, timeout: Duration) -> GitResult {
    // The folder is the process folder, not `-C`, so that the ceiling guard of
    // `exec` still finds the subcommand.
    if !cwd.is_dir() {
        let stderr = format!("fatal: cannot change to '{}': No such file or directory\n", cwd.display());
        return GitResult { code: 128, stdout: String::new(), stderr };
    }
    let argv: Vec<&str> = std::iter::once("git").chain(args.iter().copied()).collect();
    match exec::run(&argv, exec::Run { cwd: Some(cwd.to_path_buf()), env, stdin: None }, timeout) {
        Ok(out) => GitResult {
            code: out.code.unwrap_or(TIMEOUT_CODE),
            stderr: if out.stderr.is_empty() && out.timed_out { "timeout".into() } else { out.stderr },
            stdout: out.stdout,
        },
        Err(error) => GitResult { code: 1, stdout: String::new(), stderr: error.to_string() },
    }
}

/// A question to git with the query deadline.
pub fn git(cwd: &Path, args: &[&str]) -> GitResult {
    run_git(cwd, args, Vec::new(), QUERY)
}

/// A git write that may sign a commit: the fallback identity where git has none.
pub fn git_signed(cwd: &Path, args: &[&str]) -> GitResult {
    run_git(cwd, args, exec::identity_env(cwd), LONG)
}

/// The tables this slice is the one writer of.
pub const OWNED_TABLES: &[&str] = &["worktrees"];

// ---- git: status, diffs, checkpoints ----
#[allow(ambiguous_glob_reexports)]
pub use crate::git::*;

// ---- branches: custody, delivery, what is on main ----
#[allow(ambiguous_glob_reexports)]
pub use crate::branches::*;

// ---- lifecycle: create, register, relocate, delete ----
#[allow(ambiguous_glob_reexports)]
pub use crate::lifecycle::*;

// ---- cleanup: collection, slimming, quarantine ----
#[allow(ambiguous_glob_reexports)]
pub use crate::cleanup::*;
