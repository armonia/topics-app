//! What this crate asks of the other slices. One trait per module; the fakes live
//! in the tests, the real ones are wired by whoever links the slices.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::api::Worktree;
use crate::branches::{MergedPull, MergedPullsByBranch, ProjectRow};
use crate::cleanup::{BranchState, FolderBranch, GcSettings, Mode, NewRow, OwnedRoots, ProcessRead, TaskStatus, TrashDoor};

/// Needed by [`crate::git`].
pub trait GitPorts: Send + Sync {
    /// Watches a folder and calls `on_event` with the name of what changed, relative
    /// to it, when the platform says it. Dropping the handle stops the events.
    fn watch(&self, dir: &Path, recursive: bool, on_event: OnFsEvent) -> Result<WatchHandle, String>;
    /// `ctx.broadcastToAll`.
    fn broadcast(&self, event: serde_json::Value);
    fn log(&self, message: &str);
}

pub type OnFsEvent = Box<dyn Fn(Option<&str>) + Send + Sync>;
pub type WatchHandle = Box<dyn Send>;

/// Needed by [`crate::branches`].
pub trait BranchPorts: Send + Sync {
    /// Waits for a turn in the single GitHub queue; `Err` when the queue is full.
    fn github_turn(&self) -> Result<(), String>;
    /// `changeUndoneOn`: was the change `base..tip` taken back on `main_ref`?
    /// `None` when it cannot be told.
    fn change_undone_on(&self, repo: &Path, base: &str, tip: &str, main_ref: &str) -> Option<bool>;
    /// `someHunkUndoneOn`: the same question, hunk by hunk, on `paths`.
    fn some_hunk_undone_on(&self, repo: &Path, base: &str, tip: &str, main_ref: &str, paths: &[String]) -> Option<bool>;
    /// `installWorktreeDeps`.
    fn install_deps(&self, checkout: &Path) -> Result<(), String>;
    /// `discardWorktree`: the folder, its moved-aside copies and its registration.
    fn discard_worktree(&self, repo: Option<&Path>, path: &Path);
    /// `dropRegistrationsOf`: only when `path` is gone from the disk.
    fn drop_registrations_of(&self, repo: &Path, path: &Path);
    /// `worktreeRepoOf`: the repository named by the `.git` file of a checkout.
    fn worktree_repo_of(&self, path: &Path) -> Option<PathBuf>;
    /// `scratchDir`: where the throwaway checkouts of a kind live.
    fn scratch_dir(&self, kind: &str) -> PathBuf;
    /// `projectsInsideWorktrees`: the ids of the rows whose path is a worktree.
    fn projects_inside_worktrees(&self, rows: &[ProjectRow], worktree_root: Option<&Path>) -> Vec<String>;
    fn log(&self, message: &str);
}

/// `KnownProject` of `worktree-root-gc.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnownProject {
    pub id: String,
    pub slug: String,
    pub path: String,
}

/// A running process Topics started, and the folder it works in.
#[derive(Debug, Clone)]
pub struct OwnedScript {
    pub pid: u32,
    pub project_path: String,
}

/// `WorktreeBaseRef` of `worktree-base-ref.ts`.
#[derive(Debug, Clone)]
pub struct BaseRef {
    pub base_ref: String,
    pub fallback: bool,
    pub reason: String,
}

/// Needed by [`crate::lifecycle`]. Answers that protect work (`dirt`,
/// `live_inside`, `task_active`, `head_is_merged`) must refuse when they cannot tell.
pub trait LifecyclePorts: Send + Sync {
    // projects
    fn project(&self, id: &str) -> Option<KnownProject>;
    fn projects(&self) -> Vec<KnownProject>;
    /// `canonicalProjectFor`; `row_project` names the project of the row at a path.
    fn canonical_project(&self, path: &Path, row_project: &dyn Fn(&str) -> Option<String>) -> Option<KnownProject>;

    // worktree-root.ts and worktree-root-ledger.ts
    /// The root new worktrees are born in, read at every use.
    fn root(&self) -> PathBuf;
    fn default_root(&self) -> PathBuf;
    /// Every root that is Topics' own, the current one first (`ownedRootsOfStores`).
    fn owned_roots(&self, rows: &[Worktree]) -> Vec<PathBuf>;
    /// Writes the sentinel of the root and the marker of the folder.
    fn claim_folder(&self, root: &Path, path: &Path, worktree_id: Option<&str>, project_id: Option<&str>) -> bool;
    fn forget_folder(&self, root: &Path, path: &Path);
    /// The path is `{root}/{slug}/{name}` (`slugAndName`).
    fn is_worktree_slot(&self, root: &Path, path: &Path) -> bool;
    /// Where a quarantined folder came from.
    fn quarantined_from(&self, root: &Path, path: &Path) -> Option<PathBuf>;
    fn restore_quarantined(&self, root: &Path, path: &Path) -> Option<PathBuf>;
    /// `quarantineGhostFolder` with `requireMarker: false`: a person asked.
    fn quarantine(&self, root: &Path, path: &Path) -> Option<PathBuf>;
    fn name_for_adopted(&self, folder: &str, taken: &HashSet<String>) -> String;

    // what is in a checkout, and who is in it
    fn dirt(&self, path: &Path) -> Dirt;
    fn live_inside(&self, path: &Path) -> bool;
    fn task_active(&self, worktree_id: &str) -> bool;
    /// `headStatusOfCheckout` of a detached checkout is `merged`.
    fn head_is_merged(&self, path: &Path, repo: &Path) -> bool;
    fn abandon_days(&self) -> f64;
    /// `findOwnIgnoredFile`: the ignored files only the checkout has.
    fn own_ignored(&self, path: &Path, repo: &Path) -> OwnIgnored;

    // branches
    /// A card of the board names this branch (`readBranchLives`).
    fn branch_of_a_card(&self, branch: &str) -> bool;
    fn base_ref(&self, repo: Option<&Path>, published_only: bool) -> BaseRef;
    fn carried_ref(&self, branch: &str) -> String;
    /// `fetchRemoteBase`: the remote ref when there is one, and why the fetch failed.
    fn fetch_remote_base(&self, repo: &Path, branch: &str) -> (Option<String>, String);

    // processes
    /// The command that installs the dependencies of a folder, or why there is none.
    fn install_command(&self, dir: &Path) -> Result<Vec<String>, String>;
    fn running_scripts(&self) -> Vec<OwnedScript>;
    fn kill_tree(&self, pid: u32, grace: Duration) -> Result<(), String>;

    // the rest of the server
    /// The user's `worktree-create` hook: an `Err` is the reason of a refusal.
    fn before_create(&self, payload: Value) -> Result<(), String>;
    fn after_create(&self, project_id: &str);
    fn broadcast(&self, message: Value);
    fn notify(&self, title: &str, body: &str, dedupe_key: &str);
    fn log(&self, message: &str);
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
    /// A plain comment, written once.
    Once,
}

/// Needed by [`crate::cleanup`]: the facts and the acts of one collector pass.
/// Every protection is a required method, so that wiring cannot forget one.
/// An `Err` leaves the worktree where it is.
pub trait CleanupPorts: Send + Sync {
    fn resolve_task(&self, worktree_id: &str) -> Result<Option<TaskRef>, String>;
    fn is_busy(&self, task_id: &str) -> bool;
    /// Who is in the folder, as of the pass's read.
    fn live_inside(&self, wt: &GcWorktree) -> Option<String>;
    /// The same question READ AGAIN right before the folder goes.
    fn held_now(&self, wt: &GcWorktree) -> Option<String>;
    /// The other local branch the folder sits on, with commits main lacks.
    fn folder_branch(&self, wt: &GcWorktree) -> Option<FolderBranch>;
    fn foreign(&self, wt: &GcWorktree) -> bool;
    fn locked_by_others(&self, wt: &GcWorktree) -> bool;
    fn disk_present(&self, abs_path: &str) -> bool;
    fn real_dirt(&self, abs_path: &str) -> Result<Dirt, String>;
    fn branch_status(&self, wt: &GcWorktree) -> Result<BranchState, String>;
    /// The files that keep a branch unmerged although its pull request was merged, as
    /// `branch_status` found them.
    fn merged_pr_note(&self, wt: &GcWorktree) -> Option<String>;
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
    /// False in `saved`: a kept worktree stays whole.
    fn can_slim(&self) -> bool;
    /// Bytes given back.
    fn slim(&self, wt: &GcWorktree) -> Result<u64, String>;
    fn can_commit_residue(&self) -> bool;
    fn commit_residue(&self, wt: &GcWorktree) -> Result<bool, String>;
    fn log(&self, message: &str);
}

// ---- what the cleanup asks of its neighbours in this crate ----

/// Prefixes of the keep reasons that name a file.
pub const OWN_FILE_REASON: &str = "file ignorato suo: ";
pub const HIDDEN_FILE_REASON: &str = "file nascosto a git: ";

/// `findOwnIgnoredFile` of `own-ignored-file.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OwnIgnored {
    None,
    File(String),
    /// Git did not answer: never "nothing inside".
    Unreadable,
}

impl OwnIgnored {
    pub fn reason(&self) -> Option<String> {
        match self {
            OwnIgnored::None => None,
            OwnIgnored::File(path) => Some(format!("{OWN_FILE_REASON}{path}")),
            OwnIgnored::Unreadable => Some("file ignorati illeggibili: git non ha risposto".into()),
        }
    }
}

/// Facts and acts on one checkout that belong to modules outside the cleanup:
/// ignored files, archive refs, discard, the task of a row.
pub trait WorktreePorts: Send + Sync {
    /// `isPrecious`: a name nobody can make again (`.env`, a local database, a key).
    fn is_precious(&self, name: &str) -> bool;
    fn own_ignored(&self, worktree: &Path, main: Option<&Path>) -> OwnIgnored;
    fn already_archived(&self, repo: &Path, sha: &str) -> bool;
    /// `archiveBranchRef`: true only when the ref reads back as the tip.
    fn archive_branch(&self, repo: &Path, branch: &str, id: &str) -> bool;
    fn discard(&self, repo: Option<&Path>, path: &Path) -> Result<(), String>;
    /// `worktreeRepoOf`.
    fn repo_of(&self, path: &Path) -> Option<PathBuf>;
    fn task_of(&self, worktree_id: &str) -> Result<Option<TaskRef>, String>;
}

/// A row of the `worktrees` table as the passes read it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredRow {
    pub id: String,
    pub project_id: String,
    pub abs_path: String,
    #[serde(default)]
    pub branch_name: Option<String>,
    pub mode: Mode,
    /// `pending`, `ready` or `error`.
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub created_at_ms: Option<i64>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub archived_checkout_ref: Option<String>,
}

impl StoredRow {
    pub fn as_gc(&self) -> GcWorktree {
        GcWorktree {
            id: self.id.clone(),
            project_id: self.project_id.clone(),
            abs_path: self.abs_path.clone(),
            branch_name: self.branch_name.clone(),
            mode: self.mode,
            source: self.source.clone(),
            created_at_ms: self.created_at_ms,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCheckout {
    pub id: String,
    pub abs_path: String,
    #[serde(default)]
    pub name: String,
}

/// What happens to a task whose worktree goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Release {
    /// Parked as failed: nobody is on it any more.
    Park,
    /// Unbound, in the column where it is.
    KeepStatus,
}

pub type MergedPullsOfEach = std::collections::HashMap<String, Result<Vec<MergedPull>, String>>;

/// GitHub, for the branches a squash merge left behind. A lookup that fails is an
/// `Err`: it proves nothing.
pub trait MergedPullPorts: Send + Sync {
    /// The merged pull requests of one branch, newest first.
    fn merged_pulls_of(&self, repo: &Path, branch: &str) -> Result<Vec<MergedPull>, String>;
    /// `merged_pulls_of` for many branches in one lookup, each answer as if asked
    /// alone. A branch the map lacks is asked on its own.
    fn merged_pulls_of_each(&self, _repo: &Path, _branches: &[String]) -> MergedPullsOfEach {
        MergedPullsOfEach::new()
    }
    /// Every merged pull request of the repository, by head branch.
    fn merged_pulls(&self, repo: &Path) -> Result<MergedPullsByBranch, String>;
    /// `git fetch origin`, best effort: the clone may lack a merge commit.
    fn fetch_origin(&self, repo: &Path);
}

/// Needed by the collector runner: the rest of the server.
pub trait RunnerPorts: MergedPullPorts {
    fn settings(&self) -> GcSettings;
    fn rows(&self) -> Result<Vec<StoredRow>, String>;
    /// Puts a `pending` row back to `ready` and tells the windows.
    fn repair_row(&self, id: &str) -> Result<(), String>;
    /// Creates a `ready` row and answers its id.
    fn register_row(&self, row: &NewRow) -> Result<String, String>;
    fn names_of_project(&self, project_id: &str) -> Result<Vec<String>, String>;
    /// The manager asks `held_now` again inside its queue, where a removal can
    /// wait; `take` is the gate taking the folder itself (`null`: it is gone,
    /// else why it stayed).
    fn delete_worktree(
        &self,
        id: &str,
        delete_branch: bool,
        include_foreign: bool,
        held_now: &dyn Fn() -> Option<String>,
        take: Option<&dyn Fn() -> Option<String>>,
    ) -> Result<bool, String>;
    /// Where every process of the machine works.
    fn read_processes(&self) -> ProcessRead;
    /// The same, with every file a process holds open (`read_open_paths`).
    fn read_open_paths(&self) -> ProcessRead;
    /// `None`: this system has no Trash, and no folder goes.
    fn trash(&self) -> Option<TrashDoor>;
    /// Why a folder stays because a person has just taken it back from Topics' own Trash.
    fn given_back(&self, path: &Path) -> Option<String>;
    /// Where the cleanup leaves its reports and the trace of what it removes;
    /// `None`: nowhere.
    fn report_dir(&self) -> Option<PathBuf>;
    /// Tells the person, once, what the cleanup will take from the next round.
    fn announce(&self, paths: &[String]);
    fn is_materialising(&self, id: &str) -> bool;
    fn roots(&self) -> Option<OwnedRoots>;
    fn external_active(&self, path: &str) -> bool;
    fn projects(&self) -> Vec<KnownProject>;
    fn live_cwds(&self) -> Vec<String>;
    fn chat_active(&self, session_key: &str) -> bool;
    fn is_in_flight(&self, task_id: &str) -> bool;
    /// The same question for whoever writes down the answer: `None` when nobody
    /// answered, which [`Self::is_in_flight`] counts as a turn.
    fn in_flight_answer(&self, task_id: &str) -> Option<bool> {
        Some(self.is_in_flight(task_id))
    }
    /// A turn runs in this chat right now, whoever started it. Unknown is yes.
    fn turn_running(&self, session_key: &str) -> bool;
    /// A land of this card is queued or running: it uses the checkout.
    fn land_pending(&self, _task_id: &str) -> bool {
        false
    }
    fn checkout_of_task(&self, task_id: &str) -> Option<TaskCheckout>;
    fn delivery_commit(&self, task_id: &str) -> Option<String>;
    fn delivery_is_on_main(&self, repo: &Path, commit: &str) -> Result<Option<bool>, String>;
    fn idle_days(&self, task_id: &str) -> Option<f64>;
    fn release_task(&self, task_id: &str, how: Release, reason: &str) -> Result<(), String>;
    fn comment(&self, task_id: &str, message: &str, kind: NoteKind) -> Result<(), String>;
    fn set_delivery_branch(&self, task_id: &str, branch: &str) -> Result<(), String>;
    /// Sends the card as it is now to every window.
    fn announce_task(&self, task_id: &str);
    /// The tasks with a live preview.
    fn previews(&self) -> Vec<String>;
    fn teardown_preview(&self, task_id: &str) -> Result<(), String>;
    /// Only what Topics itself started and is still running (`isTopicsSpawned`).
    fn owned_scripts(&self) -> Vec<OwnedScript>;
    /// `worktreeDirtProbe`.
    fn real_dirt(&self, path: &str) -> Result<Dirt, String>;
    fn log(&self, message: &str);
    fn warn(&self, message: &str);
}

/// Needed by the reaper of finished sessions.
pub trait SessionPorts: Send + Sync {
    /// The cleanup only lists: nothing is removed and no process is stopped.
    fn list_only(&self) -> bool;
    fn chat_active(&self, session_key: &str) -> bool;
    /// `beginArchivedWorktreeRemoval`: stamps the checkout ref before the folder goes.
    fn begin_removal(&self, row_id: &str, checkout_ref: &str) -> Result<(), String>;
    fn finish_removal(&self, row_id: &str, removed: bool);
    /// Deletes the row of a folder that is gone.
    fn forget_row(&self, row_id: &str);
    /// A merged pull request with this very tip.
    fn landed_by_pr(&self, _branch: &str, _tip: &str, _repo: &str) -> bool {
        false
    }
    fn log(&self, _message: &str) {}
}
