//! What the automatic merge asks of the rest of the server. Every function may
//! fail the way a Bun call throws ([`Thrown`]): the caller decides what that
//! means, and never reads it as a yes.

use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::{Output, QueuedPullRequest, RequeueFacts};
use crate::conflict::git::BranchHead;
use crate::api::CommitStatus;
use crate::auto_merge::{AutoLandBoard, AutoLandCard, LandSkipCode, StaticGateVerdict, TaskMergeTarget};

/// An exception of the Bun code: its message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Thrown(pub String);

pub type Answer<T> = Result<T, Thrown>;

/// `Got<T>` of `ci-evidence.ts`: what GitHub answered, or why it did not.
pub type Got<T> = Result<T, String>;

#[derive(Clone, Copy, Debug, Default)]
pub struct GitExtra<'a> {
    pub env: &'a [(&'a str, &'a str)],
    pub stdin: Option<&'a str>,
}

/// `defaultRunGit`: git that can sign the commits it makes.
pub trait LandGit: Send + Sync {
    fn git_with(&self, cwd: &str, args: &[&str], extra: GitExtra<'_>) -> Answer<Output>;

    fn git(&self, cwd: &str, args: &[&str]) -> Answer<Output> {
        self.git_with(cwd, args, GitExtra::default())
    }
}

/// `git-identity.ts`: what to add to the environment where the machine has no committer.
pub trait GitIdentity: Send + Sync {
    fn env_for(&self, cwd: &str) -> Vec<(String, String)>;
}

/// What a card says about its own delivery (`declaredDeliveryFor`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DeclaredDelivery {
    pub repo_path: Option<String>,
    pub branch: Option<String>,
    pub own_refs: Vec<String>,
}

/// The card, read by the land.
pub trait MergeCard: Send + Sync {
    /// The live worktree of the card; `None` = nothing resolves.
    fn resolve_task_merge(&self, task_id: &str) -> Answer<Option<TaskMergeTarget>>;
    fn default_branch_of(&self, _repo: &str) -> Answer<String> {
        Ok("main".into())
    }
    fn declared_delivery(&self, _task_id: &str) -> Answer<Option<DeclaredDelivery>> {
        Ok(None)
    }
    fn own_branches(&self, _task_id: &str) -> Answer<Vec<String>> {
        Ok(Vec::new())
    }
    fn approved_at(&self, _task_id: &str) -> Answer<Option<String>> {
        Ok(None)
    }
    fn forced_at(&self, _task_id: &str) -> Answer<Option<String>> {
        Ok(None)
    }
}

/// `resolveLandingBaseFresh`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LandingBase {
    #[serde(rename = "ref")]
    pub reference: String,
    /// The fetch failed while a remote copy exists: nothing may be judged against it.
    pub stale: bool,
    pub fetch_error: Option<String>,
}

/// `worktree-*.ts`, `git-own-root.ts`: the checkouts themselves.
pub trait Checkouts: Send + Sync {
    fn landing_base(&self, repo: &str, main: &str) -> Answer<LandingBase>;
    /// `scratchDir("land" | "realign")`.
    fn scratch_dir(&self, kind: &str) -> Answer<String>;
    fn scratch_id(&self, parts: &[&str]) -> Answer<String>;
    fn discard(&self, repo: &str, path: &str) -> Answer<()>;
    fn registration_lost(&self, path: &str) -> Answer<bool>;
    fn has_no_git(&self, path: &str) -> Answer<bool>;
    fn is_own_git_root(&self, path: &str) -> Answer<bool>;
    /// `realDirtPaths`: the paths of a `git status --porcelain` that are work.
    fn real_dirt_paths(&self, porcelain: &str) -> Answer<Vec<String>>;
}

/// `work-on-main.ts`: is everything a delivery brought still on main.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkOnMain {
    There,
    Gone,
    /// Git could not say: nothing is closed, and nothing is called taken back.
    Unclear,
}

/// `own-commits.ts`, `branch-status.ts`, `task-diff-range.ts`, `realign-collisions.ts`,
/// `migrations-manifest-order.ts`. `None` always means "git could not say".
pub trait CommitFacts: Send + Sync {
    /// `isPlainBranchName` of `branch-on-origin.ts`: safe as a git argument.
    fn is_plain_branch(&self, name: &str) -> Answer<bool>;
    /// `carriedBranch` of `branch-on-origin.ts`.
    fn carried_branch(&self, delivery: Option<&str>, prior: Option<&str>) -> Answer<Option<String>>;
    fn commit_is_in(&self, repo: &str, sha: &str, reference: &str) -> Answer<Option<bool>>;
    fn commit_status(&self, repo: &str, sha: &str, main: &str) -> Answer<CommitStatus>;
    /// `workOnMain` of what `sha` brought.
    fn work_on_main(&self, repo: &str, sha: &str, main: &str) -> Answer<WorkOnMain>;
    fn content_is_on_main(&self, repo: &str, reference: &str, main: &str) -> Answer<bool>;
    fn content_was_on_main(&self, repo: &str, reference: &str, main: &str) -> Answer<bool>;
    fn other_local_branches(&self, repo: &str, branch: &str, main: &str, own_refs: &[String], own_prefixes: &[String]) -> Answer<Option<Vec<String>>>;
    fn count_own_commits(&self, repo: &str, branch: &str, main: &str, others: &[String]) -> Answer<Option<i64>>;
    /// Is there a land merge of this card on `main` (`landedMergeRange`).
    fn landed_merge_exists(&self, repo: &str, task_id: &str, main: &str) -> Answer<bool>;
    /// Why the branch's migrations collide with main's, ready for the card.
    fn migration_collision(&self, repo: &str, branch: &str, main: &str) -> Answer<Option<String>>;
    fn spec_id_collision(&self, cwd: &str, reference: &str, main: &str) -> Answer<Option<String>>;
    fn manifest_out_of_order(&self, manifest: &str) -> Answer<bool>;
}

/// A `### Requirement:` heading. The offsets belong to whoever made them.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RequirementOccurrence {
    pub id: String,
    pub title: String,
    pub id_start: usize,
    pub id_end: usize,
    pub heading_line: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum DuplicatePlan {
    Renumber { id: String, new_id: String, branch_occurrence: RequirementOccurrence },
    Ambiguous { id: String, free_id: String },
}

/// `shared/spec-duplicate-ids.ts`.
pub trait SpecIds: Send + Sync {
    fn plan_duplicate_ids(&self, merged: &str, main: Option<&str>) -> Answer<Vec<DuplicatePlan>>;
    fn apply_renumber(&self, text: &str, occurrence: &RequirementOccurrence, new_id: &str) -> Answer<String>;
    /// The rewritten text, or `None` when a line cannot be told apart from main's own.
    fn rewrite_references(&self, text: &str, old_id: &str, new_id: &str, owned: &[usize], collapsed: &[usize]) -> Answer<Option<String>>;
}

/// `project-scripts.ts`, `client-bundle.ts`, `worktree-install-deps.ts`.
pub trait ProjectTools: Send + Sync {
    /// Why the package manager of `dir` cannot run; `None` when it can.
    fn missing_package_manager(&self, dir: &str) -> Answer<Option<String>>;
    fn run_script_argv(&self, dir: &str, args: &[&str]) -> Answer<Vec<String>>;
    fn install_dependencies(&self, dir: &str) -> Answer<InstallOutcome>;
    /// What keeps `dir` from being a bundle that can be served.
    fn bundle_breakage(&self, dir: &str) -> Answer<Option<String>>;
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InstallOutcome {
    pub timed_out: bool,
    pub ok: Option<i64>,
    pub attempted: Option<i64>,
}

/// The scripts of the repository being landed. The real one is `ProjectScripts`.
pub trait RepoScripts: Send + Sync {
    fn build_client(&self, cwd: &str) -> Answer<Output>;
    fn regenerate_baseline(&self, cwd: &str, file: &str) -> Answer<Output>;
    fn regenerate_manifest(&self, cwd: &str) -> Answer<Output>;
    /// The first gate that is not green, or `None`.
    fn static_gates(&self, cwd: &str) -> Answer<Option<StaticGateVerdict>>;
    fn verify_bundle(&self, public_dir: &str) -> Answer<Option<String>>;
}

/// `land-prepush-message.ts`: the pre-push hook asked about a merge message.
pub trait MergeMessages: Send + Sync {
    fn neutralize_refused(&self, cwd: &str, neutral: &str) -> Answer<bool>;
    fn refused(&self, cwd: &str, parent: &str, message: &str) -> Answer<bool>;
}

/// Why a pull request did not go back in the queue. `later`: GitHub is still computing.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnqueueRefused {
    pub error: String,
    pub later: Option<bool>,
}

pub type Enqueue<'a> = &'a dyn Fn(u64, &str) -> Answer<Result<String, EnqueueRefused>>;

/// The way back into the merge queue after an approval (`card-pull-request.ts`).
pub struct Rearm<'a> {
    pub approved_at: Option<String>,
    pub forced_at: Option<String>,
    pub enqueue: Enqueue<'a>,
}

/// GitHub's merge queue decides for this branch.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueueHold {
    pub code: LandSkipCode,
    pub reason: String,
    #[serde(default)]
    pub note: Option<String>,
}

/// `ci-evidence.ts` and `card-pull-request.ts`.
pub trait QueueDoor: Send + Sync {
    /// `None` = this port cannot re-enqueue, and GitHub was not asked. An origin
    /// whose `owner/name` cannot be read is asked as an empty name.
    fn requeue_state(&self, cwd: &str, pr: u64) -> Answer<Option<Got<RequeueFacts>>>;
    fn enqueue(&self, cwd: &str, id: &str, head: &str) -> Answer<Got<String>>;
    fn merge_queue_hold(&self, repo: &str, branch: &str, tip: Option<&str>, rearm: &Rearm<'_>) -> Answer<Option<QueueHold>>;
    /// Every merged pull request of the branch.
    fn merged_of(&self, cwd: &str, branch: &str) -> Answer<Got<Vec<QueuedPullRequest>>>;
}

#[derive(Clone, Copy, Debug)]
pub struct LandMerge<'a> {
    pub cwd: &'a str,
    pub branch: &'a str,
    pub default_branch: &'a str,
    pub before: &'a str,
    pub live: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttributionViolation {
    pub sha: String,
    pub why: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AttributionReading {
    /// `None` = git could not read the commits.
    pub violations: Option<Vec<AttributionViolation>>,
    pub new_tip: Option<String>,
}

/// The verdict of the automatic land, asked for the commit about to be merged.
pub type BeforeMerge = Arc<dyn Fn(Option<&str>) -> Answer<Option<String>> + Send + Sync>;

#[derive(Clone, Copy)]
pub struct LastLook<'a> {
    pub cwd: &'a str,
    pub branch: &'a str,
    pub pinned: &'a str,
    pub before_merge: Option<&'a BeforeMerge>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LastLookStop {
    pub code: LandSkipCode,
    pub reason: String,
}

/// The main commit that stands as proof of a landing.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnMainProof {
    pub commit: String,
    pub repo_path: String,
}

#[derive(Clone, Copy, Debug)]
pub struct LandViaPrRequest<'a> {
    pub cwd: &'a str,
    pub branch: &'a str,
    pub merge_message: &'a str,
    pub expected_head: &'a str,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BaseMoved {
    pub expected: String,
    pub actual: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Requeued {
    pub attempt: i64,
    pub max: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

/// `LandViaPrResult` of `land-via-pull-request.ts`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum LandViaPr {
    Merged {
        #[serde(default)]
        base_moved: Option<BaseMoved>,
    },
    NoPr,
    HeadDiffers,
    MainAhead,
    BaseDiffers,
    WaitingCi {
        pr: u64,
    },
    CiNotGreen {
        pr: u64,
    },
    Queued {
        pr: u64,
        #[serde(default)]
        requeued: Option<Requeued>,
    },
    QueueUnknown {
        reason: String,
    },
    Failed {
        reason: String,
        #[serde(default)]
        no_local_merge: bool,
        #[serde(default)]
        own_red: bool,
        #[serde(default)]
        conflict: bool,
    },
}

/// `AdvanceResult` of `land-carry.ts`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Advance {
    pub ok: bool,
    pub kept: Vec<String>,
    /// Set when `ok` is false: `dirty-overlap`, `untracked-collision` or `dirty-checkout`.
    pub code: Option<LandSkipCode>,
    pub files: Vec<String>,
    pub detail: String,
}

pub type IsAncestor<'a> = &'a dyn Fn(&str, &str) -> Answer<bool>;

/// Steps of a land written by the other groups of this crate.
pub trait LandingSteps: Send + Sync {
    /// `land-merge-undo.ts`: `None` = undone, otherwise why the merge stayed.
    fn undo_merge(&self, merge: LandMerge<'_>) -> Answer<Option<String>>;
    /// `land-attribution-gate.ts`.
    fn attribution(&self, repo: &str, branch: &str, base: &str, exclude: &[String]) -> Answer<AttributionReading>;
    /// `landing-last-look.ts`.
    fn last_look(&self, look: LastLook<'_>) -> Answer<Option<LastLookStop>>;
    /// `task-landing-content-proof.ts`.
    fn content_proof(&self, repo: &str, sha: &str, main: &str, task_id: &str) -> Answer<Option<OnMainProof>>;
    /// `merged-pr-proof.ts`.
    fn merged_pull_request_carries(&self, got: &Got<Vec<QueuedPullRequest>>, sha: &str, is_ancestor: IsAncestor<'_>) -> Answer<bool>;
    /// `land-via-pull-request.ts`.
    fn land_via_pull_request(&self, request: LandViaPrRequest<'_>) -> Answer<LandViaPr>;
    /// `tip`, when the branch's open pull request points at exactly it and its checks
    /// concluded green.
    fn green_pull_request_head(&self, _repo: &str, _branch: &str, _tip: &str) -> Answer<Option<String>> {
        Ok(None)
    }
    /// Sends `tip` back to the checks of the branch's pull request. `None`: it has none to run.
    fn measure_again(&self, _repo: &str, _branch: &str, _tip: &str) -> Answer<Option<Result<(), String>>> {
        Ok(None)
    }
    fn requeue_note(&self, pr: u64, requeued: &Requeued) -> Answer<String>;
    /// `land-carry.ts`: the ref that keeps the work, or `None`.
    fn photograph_work(&self, cwd: &str, task_id: &str) -> Answer<Option<String>>;
    fn precheck_live_checkout(&self, cwd: &str, theirs: &str) -> Answer<Advance>;
    fn advance_live_checkout(&self, cwd: &str, target: &str) -> Answer<Advance>;
}

/// `shared/workflow.ts`, `shared/task-labels.ts`, `shared/comment-author.ts`,
/// `shared/board-*.ts`, `tasks/review-bounce.ts`: how a card's thread is read.
pub trait ThreadRules: Send + Sync {
    fn ask_needs_person(&self, text: &str, class: Option<&str>) -> bool;
    /// Is the agent's last word a question for a person.
    fn agent_asks(&self, thread: &[ThreadComment]) -> bool;
    fn held_by_bounce_cap(&self, description: Option<&str>) -> bool;
    /// Does a waits line of the description name an owner of this install.
    fn waits_on_owner(&self, description: Option<&str>) -> bool;
    /// `whoCloses(...) === "conductor"`.
    fn closes_alone(&self, labels: &[String], checks_state: Option<&str>) -> bool;
    fn is_ci_evidence(&self, cmd: &str) -> bool;
    fn is_thread_speech(&self, comment: &ThreadComment) -> bool;
    fn is_person_speech(&self, comment: &ThreadComment) -> bool;
    /// `commentAuthorLabel(author).kind`.
    fn author_kind(&self, author: Option<&str>) -> String;
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ThreadComment {
    pub author: Option<String>,
    pub content: String,
    pub kind: Option<String>,
    pub created_at: Option<String>,
    pub quiet: Option<bool>,
}

/// A path of the board a person must look at (its workflow rules).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersonPath {
    pub pattern: String,
    pub why: String,
}

/// `StallRound` of `land-stall.ts`; `rounds` and `since` when it gives up.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StallRound {
    pub retry: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rounds: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
}

/// `createLandStall`.
pub trait StallCounter: Send + Sync {
    fn round(&self, task_id: &str, stalled: bool, now_ms: i64) -> StallRound;
    fn keep_only(&self, in_review: &[String]);
}

/// A card and its thread in one snapshot.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CardReading {
    pub task: AutoLandCard,
    pub comments: Vec<ThreadComment>,
}

/// What the automatic land needs from the board (`AutoLanderDeps`). The default
/// of an optional door is the careful answer Bun gives when it is missing.
pub trait AutoLandDeps: Send + Sync {
    fn read(&self, task_id: &str, project_id: &str) -> Answer<Option<CardReading>>;
    fn board(&self, project_id: &str) -> Answer<AutoLandBoard>;
    /// Queue the land without a realign; `recheck` runs inside the repository's queue.
    fn land(&self, project_id: &str, task_id: &str, recheck: BeforeMerge) -> Answer<()>;
    fn note(&self, task_id: &str, text: &str) -> Answer<()>;
    fn note_stale_checks(&self, _task_id: &str, _checks_commit: Option<&str>, _delivery_commit: &str) -> Answer<()> {
        Ok(())
    }
    /// The current head of the delivered branch: a verdict speaks of one commit only.
    fn head(&self, _task_id: &str) -> Answer<BranchHead> {
        Ok(BranchHead::Unknown)
    }
    /// The branch moved past the delivery: it is read again, to be measured and reviewed.
    fn head_moved(&self, _task_id: &str) {}
    /// This commit passed the card's own rules but touches what a person must look at.
    fn left_to_person(&self, _task_id: &str, _commit: &str) {}
    /// What the delivery changes at `commit`; `None` = unknown, and nothing lands.
    fn files(&self, _task_id: &str, _commit: &str) -> Answer<Option<Vec<String>>> {
        Ok(None)
    }
    /// Which of `files` the bar's own configuration names; `None` = unknown, and nothing lands.
    fn referenced(&self, _task_id: &str, _commit: &str, _files: &[String]) -> Answer<Option<Vec<String>>> {
        Ok(None)
    }
    /// Turns open right now; `None` = nobody counts them here.
    fn live_turns(&self, _inside_land: bool) -> Answer<Option<u64>> {
        Ok(None)
    }
    fn card_turn_live(&self, _task_id: &str) -> Answer<bool> {
        Ok(false)
    }
    fn sight_delegated(&self, _task_id: &str, _project_id: &str) -> Answer<bool> {
        Ok(false)
    }
    fn person_paths(&self, _project_id: &str) -> Answer<Vec<PersonPath>> {
        Ok(Vec::new())
    }
    fn waits_for_turns(&self, _task_id: &str) -> Answer<bool> {
        Ok(true)
    }
    fn log(&self, _line: &str) {}
}
