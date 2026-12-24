//! What this crate asks of the other slices. One trait per module; the fakes live
//! in the tests, the real ones are wired by whoever links the slices.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::api::Worktree;
use crate::cleanup::{BranchState, Mode, TaskStatus};

/// Needed by [`crate::git`].
pub trait GitPorts: Send + Sync {}

/// Needed by [`crate::branches`].
pub trait BranchPorts: Send + Sync {}

/// The part of a project a worktree needs.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectRef {
    pub id: String,
    pub slug: String,
    pub path: String,
}

/// A row to insert, born `pending`.
#[derive(Debug, Clone)]
pub struct NewWorktree {
    pub project_id: String,
    pub name: String,
    pub branch_name: Option<String>,
    pub base_ref: Option<String>,
    pub mode: String,
    pub abs_path: String,
    /// `None` is Topics.
    pub source: Option<String>,
    pub session_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum InsertError {
    PathTaken,
    Other(String),
}

/// What the person's `worktree-create` hook is told.
#[derive(Debug, Clone, Copy)]
pub struct WorktreeHookAsk<'a> {
    pub cwd: &'a str,
    pub name: &'a str,
    pub path: &'a str,
    pub branch: Option<&'a str>,
    pub base_ref: Option<&'a str>,
}

/// Needed by [`crate::lifecycle`]. An `Err` of a read stops the operation: rows
/// nobody could read are never "no rows".
pub trait LifecyclePorts: Send + Sync {
    fn worktree(&self, id: &str) -> Result<Option<Worktree>, String>;
    fn worktrees(&self) -> Result<Vec<Worktree>, String>;
    fn project(&self, id: &str) -> Result<Option<ProjectRef>, String>;
    fn projects(&self) -> Result<Vec<ProjectRef>, String>;
    /// The root new worktrees are made in, and the one used without a setting.
    fn root(&self) -> Result<PathBuf, String>;
    fn default_root(&self) -> PathBuf;
    fn insert(&self, new: &NewWorktree) -> Result<Worktree, InsertError>;
    fn set_status(&self, id: &str, status: &str, error: Option<&str>) -> Result<Option<Worktree>, String>;
    fn set_path(&self, id: &str, abs_path: &str) -> Result<bool, String>;
    fn remove_row(&self, id: &str) -> Result<bool, String>;
    /// Every branch a card ever named.
    fn card_branches(&self) -> Vec<String>;
    /// Days of silence after which a session is over.
    fn abandon_days(&self) -> f64;
    /// `Err`: the person's hook refused, with its reason.
    fn before_create(&self, ask: &WorktreeHookAsk) -> Result<(), String>;
    fn after_create(&self, project_id: &str);
    fn install_deps(&self, path: &Path);
    /// The preview port of a checkout.
    fn port_of(&self, abs_path: &str) -> u32;
    /// Stops the scripts Topics started inside a folder about to go.
    fn evict_scripts(&self, path: &Path);
    fn notify(&self, title: &str, body: &str, dedupe_key: &str);
    /// A row changed on its own: tell the clients.
    fn updated(&self, row: &Worktree);
}

/// A worktree row as the collector sees it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GcWorktree {
    pub id: String,
    pub project_id: String,
    pub abs_path: String,
    #[serde(default)]
    pub branch_name: Option<String>,
    pub mode: Mode,
    #[serde(default)]
    pub source: Option<String>,
    /// `createdAt` in milliseconds; `None` when it cannot be read.
    #[serde(default)]
    pub created_at_ms: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct TaskRef {
    pub task_id: String,
    pub status: TaskStatus,
    pub archived: bool,
}

/// What the probe of a checkout answered. The default is "cannot tell".
#[derive(Debug, Clone, Default)]
pub struct Dirt {
    pub ok: bool,
    pub paths: Vec<String>,
    pub unregistered: bool,
    pub no_git: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoteKind {
    Plain,
    /// A service note, written once.
    ServiceOnce,
}

/// Needed by [`crate::cleanup`]: the facts and the acts of one collector pass.
/// Every protection is a required method, so that wiring cannot forget one.
/// An `Err` leaves the worktree where it is.
pub trait CleanupPorts: Send + Sync {
    fn resolve_task(&self, worktree_id: &str) -> Result<Option<TaskRef>, String>;
    /// A turn is running for the card. `Err`: nobody can tell, and the folder stays.
    fn is_busy(&self, task_id: &str) -> Result<bool, String>;
    /// Somebody works in the folder. `Err` as above.
    fn live_inside(&self, wt: &GcWorktree) -> Result<bool, String>;
    fn foreign(&self, wt: &GcWorktree) -> bool;
    fn locked_by_others(&self, wt: &GcWorktree) -> bool;
    fn disk_present(&self, abs_path: &str) -> bool;
    fn real_dirt(&self, abs_path: &str) -> Result<Dirt, String>;
    fn branch_status(&self, wt: &GcWorktree) -> Result<BranchState, String>;
    /// For a checkout with no branch of its own.
    fn head_status(&self, wt: &GcWorktree) -> Result<BranchState, String>;
    fn idle_days(&self, task_id: &str) -> Option<f64>;
    fn abandon_after_days(&self) -> f64;
    fn can_abandon(&self) -> bool;
    fn abandon(&self, task_id: &str, wt: &GcWorktree, reason: &str) -> Result<bool, String>;
    fn can_unbind(&self) -> bool;
    fn unbind(&self, task_id: &str, wt: &GcWorktree, reason: &str, delivery_landed: bool) -> Result<bool, String>;
    fn delivery_landed(&self, task_id: &str, wt: &GcWorktree) -> Result<Option<bool>, String>;
    fn archive_branch(&self, task_id: &str, wt: &GcWorktree) -> Result<bool, String>;
    fn reap(&self, worktree_id: &str) -> Result<bool, String>;
    fn can_free_checkout(&self) -> bool;
    fn free_checkout(&self, worktree_id: &str) -> Result<bool, String>;
    /// Why the ignored files of the checkout forbid freeing it; `None` when they do not.
    fn own_ignored(&self, wt: &GcWorktree) -> Result<Option<String>, String>;
    fn note_on_task(&self, task_id: &str, message: &str, kind: NoteKind);
    fn stamp_delivery_branch(&self, task_id: &str, branch: &str) -> Result<(), String>;
    /// Bytes given back.
    fn slim(&self, wt: &GcWorktree) -> Result<u64, String>;
    fn can_commit_residue(&self) -> bool;
    fn commit_residue(&self, wt: &GcWorktree) -> Result<bool, String>;
    fn log(&self, message: &str);
}
