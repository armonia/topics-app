//! What a land takes and answers. In JSON the names are those of Bun.

use serde::{Deserialize, Serialize};

use crate::ports::{BeforeMerge, OnMainProof};

/// Where a card's work lives and where it goes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskMergeTarget {
    /// The project's main checkout.
    pub repo_path: String,
    pub branch: String,
    /// The branch to merge into.
    pub default_branch: String,
}

/// What entered review: the branch and commit a person looked at.
#[derive(Clone, Default)]
pub struct DeliverySnapshot {
    pub branch: Option<String>,
    pub commit: Option<String>,
    /// The automatic land: publish exactly the measured commit, or nothing.
    pub no_realign: bool,
    /// The automatic land's last word, a moment before the merge.
    pub before_merge: Option<BeforeMerge>,
}

/// Why a land landed nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LandSkipCode {
    /// Nothing to land, ever: the only one that leaves the card closed.
    NoBranch,
    /// Git cannot say whether the delivered work is still on main: nothing is closed, the decision stays.
    WorkUnclear,
    BranchMissing,
    RepoUnresolved,
    /// Which commits are the card's cannot be told.
    Unisolable,
    ForeignCommits,
    DirtyCheckout,
    DirtyOverlap,
    UntrackedCollision,
    WorktreeAddFailed,
    BaseDiverged,
    /// The integration branch exists neither locally nor on origin. Not the card's fault.
    MainMissing,
    RealignBlocked,
    RealignNeeded,
    RealignGatesRed,
    /// Pre-review only: the merge stayed in the agent's live worktree.
    RealignGatesRedKept,
    RealignGatesUnmeasured,
    RealignDuplicateIdAmbiguous,
    RealignMigrationCollision,
    RealignSpecIdCollision,
    BranchStale,
    DeliveryAbsent,
    NotAsMeasured,
    AutoLandStopped,
    PullRequestLandFailed,
    /// The local merge failed with no conflicting file.
    MergeFailed,
    PullRequestWaitingCi,
    /// Main changed the card's own files after its checks: they run again on the two together.
    ChecksOnNewBase,
    MergeGroupRed,
    MergeQueueEjectedRed,
    Attribution,
    BaseUnrefreshed,
    NotOnMain,
    InternalError,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RealignConflict {
    pub behind: i64,
    pub files: Vec<String>,
}

/// A land that reached main.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Merged {
    pub commit: String,
    pub branch: String,
    pub repo_path: String,
    pub touched_client: bool,
    pub touched_server: bool,
    pub touched_native: bool,
    /// On main, but the running checkout is on another branch.
    pub landed_not_live: bool,
    pub checkout_branch: String,
    /// What was published is not what was approved: a sentence for the thread.
    pub delivery_drift: Option<String>,
    /// The branch was behind and was realigned: a sentence for the thread.
    pub realigned: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Skipped {
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<LandSkipCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum AutoMergeResult {
    Merged(Merged),
    Conflict {
        branch: String,
        /// GitHub refuses the merge: the files that conflict with main.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        conflict_files: Option<Vec<String>>,
        /// The merge into the local main: the files git left unmerged.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        merge_conflict_files: Option<Vec<String>>,
        /// The conflict came from bringing main into the branch.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        realign_conflict: Option<RealignConflict>,
    },
    Nothing {
        branch: String,
        delivery_drift: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        on_main: Option<OnMainProof>,
        /// The delivered commit, read on the repository, holds nothing main does not.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        empty_against_main: bool,
        /// The delivered commit reached main and its change was taken back.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        undone_on_main: bool,
    },
    Skipped(Skipped),
}

impl AutoMergeResult {
    pub(crate) fn skipped(code: LandSkipCode, reason: impl Into<String>) -> Self {
        Self::Skipped(Skipped { reason: reason.into(), code: Some(code), note: None })
    }

    pub(crate) fn conflict(branch: &str) -> Self {
        Self::Conflict { branch: branch.to_owned(), conflict_files: None, merge_conflict_files: None, realign_conflict: None }
    }
}

/// What bringing main into a branch did, asked by the checks before review.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RealignOutcome {
    /// `note` when a merge happened, `commit` the tip it left.
    Done { note: Option<String>, commit: Option<String> },
    Blocked {
        reason: String,
        /// Set on a conflict.
        files: Option<Vec<String>>,
        /// A gate could not measure the merge: not the branch's fault.
        unmeasured: bool,
        /// The merge stayed in the live worktree, only the gate is red.
        kept: bool,
    },
}

/// `Unmeasured` is never a green and never the tree's fault.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GateKind {
    Red,
    Unmeasured,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StaticGateVerdict {
    pub kind: GateKind,
    pub detail: String,
}

/// A rebuild of the served client, and what is on disk after it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BuildOutcome {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    /// What is missing from `public/`; `None` when it is whole.
    pub artifact: Option<String>,
}

/// Can a worktree be thrown away: `ok: false` reads as dirty.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDirtProbe {
    pub ok: bool,
    pub paths: Vec<String>,
    /// Git lost the registration: no longer a checkout.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unregistered: bool,
    /// No `.git` at all: broken, and never read through a parent repository.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_git: bool,
}
