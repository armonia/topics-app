//! What the `history` modules need from other cards. All of it reads, except
//! where a method says it writes.

use crate::history::merged_pr_proof::BranchPullRequest;
use serde_json::Value;

use crate::api::{CommitStatus, LandingState};

/// Questions about branches and commits (`branch-status.ts`, `own-commits.ts`,
/// `change-undone.ts`, `git-own-root.ts`: the worktree card; `task-diff-range.ts`:
/// the tasks card). `None` always means "git could not say".
pub trait RepoReads: Send + Sync {
    /// `listOwnCommits`, newest first.
    fn own_commits(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>>;
    fn commit_is_ancestor(&self, repo: &str, commit: &str, main_ref: &str) -> Option<bool>;
    /// `commitStatusFromRepo`.
    fn commit_status(&self, repo: &str, commit: &str, main_ref: &str) -> CommitStatus;
    /// `branchStatusFromRepo(repo, branch) === "merged"`, against the local main.
    fn branch_is_merged(&self, repo: &str, branch: &str) -> bool;
    fn branch_exists(&self, repo: &str, branch: &str) -> bool;
    fn published_main_ref(&self, repo: &str) -> String;
    fn change_undone_on(&self, repo: &str, base: &str, tip: &str, main_ref: &str) -> Option<bool>;
    /// The range of `landedMergeRange`, `<sha>^1..<sha>`.
    fn landed_merge_range(&self, repo: &str, task_id: &str, main_ref: &str) -> Option<String>;
    fn branch_content_is_on_main(&self, repo: &str, branch: &str, main_ref: &str) -> bool;
    fn is_own_git_root(&self, dir: &str) -> bool;
    /// `filterUniqueSourceFiles`: without locks, bundles and version files.
    fn unique_source_files(&self, paths: &[String]) -> Vec<String>;
    /// `excludeStdin`: the `^ref` lines for `--stdin`.
    fn exclude_stdin(&self, refs: &[String]) -> String;
}

/// Pure helpers other cards own: `ci-supersede.ts` (review) and
/// `scheduled-review-inspect.ts` (usage).
pub trait LandText: Send + Sync {
    fn card_tag(&self, task_id: &str) -> String;
    /// The files `git merge-tree --write-tree --name-only` lists as conflicting.
    fn conflicted_files(&self, stdout: &str) -> Vec<String>;
}

/// Pushing a card's branch (`branch-on-origin.ts`, the worktree card). Writes to origin.
pub trait BranchPublisher: Send + Sync {
    fn is_plain_branch_name(&self, name: &str) -> bool;
    fn ensure_on_origin(&self, repo: &str, branch: &str) -> Result<(), PushRefusal>;
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PushRefusal {
    pub reason: String,
    /// Set when the push guard refused, not git.
    pub guard: Option<String>,
}

/// `isNodeMirror` of `node-child-run.ts` (the nodes card).
pub trait NodeMirrors {
    fn is_node_mirror(&self, claude_task_id: Option<&str>) -> bool;
}

/// The part of `GithubPort` a draft pull request needs (`ci-evidence.ts` and
/// `ci-supersede.ts`, the review card).
pub trait DraftPullRequests: Send + Sync {
    fn repo(&self, cwd: &str) -> Result<String, String>;
    fn merged_pull_requests(&self, cwd: &str, repo: &str, branch: &str) -> Result<Vec<BranchPullRequest>, String>;
    /// The tip of origin's branch; `None` when origin does not have it.
    fn remote_head(&self, cwd: &str, branch: &str) -> Result<Option<String>, String>;
    /// Found, or opened as a draft.
    fn draft_pull_request(&self, cwd: &str, repo: &str, branch: &str, title: &str, body: &str) -> Result<DraftRef, String>;
    fn open_pull_requests(&self, cwd: &str, repo: &str) -> Result<Vec<OpenPullRequest>, String>;
    fn set_pull_request_title(&self, cwd: &str, repo: &str, number: i64, title: &str) -> Result<(), String>;
    /// `closeOtherRounds`: its `problems`.
    fn close_other_rounds(&self, rounds: &OtherRounds<'_>) -> Result<Vec<String>, String>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DraftRef {
    pub number: i64,
    pub url: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenPullRequest {
    pub number: i64,
    pub head_ref_name: String,
    pub title: String,
}

pub struct OtherRounds<'a> {
    pub cwd: &'a str,
    pub repo: &'a str,
    pub task_id: &'a str,
    pub branch: &'a str,
    pub base_branch: &'a str,
    pub keep: i64,
    pub comment: &'a str,
}

/// The newest pull request of a branch (`card-pull-request.ts`, the tasks card).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CardPullRequest {
    pub number: Option<i64>,
    pub merged_at: Option<String>,
    pub merge_commit: Option<String>,
    pub head_ref_oid: Option<String>,
}

pub trait CardPullRequests {
    /// `Ok(None)`: the branch has no pull request.
    fn newest(&self, cwd: &str, branch: &str) -> Result<Option<CardPullRequest>, String>;
    /// `mergedOnGithub`: the commit on main when it was merged there.
    fn merged_commit(&self, pull_request: &CardPullRequest) -> Option<String>;
}

/// The doors of the task service that close a landed card. Every one writes `tasks`.
pub trait LandedCards {
    /// The status after closing, `None` when there is no such card.
    fn settle_landed(&self, task_id: &str, by: &str, reason: &str) -> Option<String>;
    fn witness_landed(&self, task_id: &str, checked_at: &str);
    fn add_service_comment(&self, task_id: &str, content: &str);
}

/// A card as the landing audit sees it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AuditCard {
    pub project_id: String,
    pub status: String,
    pub landing_state: Option<LandingState>,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    /// The whole card, for the `task:updated` frame.
    pub frame: Value,
}

/// The board behind the landing audit (`server.ts` and the task service).
pub trait AuditBoard {
    fn get(&self, task_id: &str) -> Option<AuditCard>;
    /// The verdict written on a card. A pass asks it of every candidate: the board
    /// answers from that one column, without building the card.
    fn landing_state_of(&self, task_id: &str) -> Option<LandingState> {
        self.get(task_id).and_then(|card| card.landing_state)
    }
    /// Writes `tasks.landing_state`.
    fn record_landing_state(&self, task_id: &str, state: LandingState, checked_at: &str) -> Result<(), String>;
    /// Writes a comment signed by the system, of kind `service`.
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), String>;
    fn broadcast(&self, frame: Value);
    /// The backfill pass that runs before the audit.
    fn backfill(&self) -> Result<(), String>;
    fn now(&self) -> String;
    fn log(&self, line: &str);
    fn warn(&self, line: &str);
}

/// Board id to checkout (`project-path-resolver.ts`). `candidates` scans the
/// workspace: asked once per pass.
pub trait ProjectPaths {
    fn candidates(&self) -> Box<dyn Fn(&str) -> Option<String> + '_>;
}

/// A file of a delivery (`TaskFile` of `shared/task-labels.ts`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskFile {
    pub path: String,
    pub added: bool,
}
