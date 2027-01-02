//! The board (`services/tasks/*`, `shared/board*.ts`): other cards. The records
//! ask it to write its tables and to answer what it alone knows.

use serde::Serialize;
use serde_json::Value;

use crate::history::audit_memory::AuditMemory;

/// `STAGE_CI` of `shared/workflow.ts`.
pub const STAGE_CI: &str = "ci";
/// `SAME_TIP_BOUNCE_CAP` and `VISIBLE_PREVIEW_BOUNCE_CAP` of `tasks/shared-constants.ts`.
pub const SAME_TIP_BOUNCE_CAP: i64 = 2;
pub const VISIBLE_PREVIEW_BOUNCE_CAP: i64 = 2;
/// `DEPLOY_ACTION_LABEL` of `shared/board-questions.ts`.
pub const DEPLOY_ACTION_LABEL: &str = "Deploya ora"; // allow-italian: label of a button on the card
/// `GUEST_AUTHOR_PREFIX` of `shared/comment-author.ts`.
pub const GUEST_AUTHOR_PREFIX: &str = "guest:";

/// A change to a table the board owns. Values are final: an expression of the
/// old row is worked out here, and `only_if` carries the condition that must
/// still hold when the owner writes.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "write", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum BoardWrite<'a> {
    /// Columns of one card. `only_if`: column equal to the value, NULL included.
    Card { id: &'a str, set: Vec<(&'static str, Value)>, only_if: Vec<(&'static str, Value)> },
    /// Children of `from` become children of `to`.
    Children { from: &'a str, to: &'a str, at: &'a str },
    /// The whole thread of `from` moves to `to`, dates untouched.
    Thread { from: &'a str, to: &'a str },
    /// Live cards waiting for `from` wait for `to`, but those in `except`.
    Waiting { from: &'a str, to: &'a str, except: Vec<String>, at: &'a str },
    /// The cascade of `archive()`.
    ArchiveSubtree { id: &'a str, at: &'a str },
    CommentKind { id: &'a str, kind: &'a str },
    /// Deletes the `review-note` rows of a card whose text starts with `prefix`.
    DropNotes { task_id: &'a str, prefix: &'a str },
    /// A raw `review-note` row: no dedupe, no attachments, wakes nobody.
    Note { task_id: &'a str, author: &'a str, content: &'a str, at: &'a str },
    /// A pending `review` approval asked by the dispatcher, towards `done`.
    OpenApproval { task_id: &'a str, from_status: &'a str, at: &'a str },
    /// Settles the pending `review` approvals of a card. Best effort, also inside
    /// a batch: a statement that fails changes 0 rows and the batch goes on.
    SettleApprovals { task_id: &'a str, outcome: &'a str, by: &'a str, comment: Option<&'a str>, at: &'a str },
    /// A mark of the landing path in `activity_log`.
    PathMark { task_id: &'a str, event: &'a str, at: &'a str },
}

/// `addComment`. `None` fields are left out.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewComment<'a> {
    pub task_id: &'a str,
    pub author: &'a str,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<&'a str>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub quiet: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub question_options: Vec<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replaces: Option<&'a str>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusEvent<'a> {
    pub task_id: &'a str,
    pub from: &'a str,
    pub to: &'a str,
    pub by: &'a str,
    pub reason: Option<&'a str>,
    pub origin: Option<&'a str>,
}

/// The answer of the cap on bounces out of review.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BounceVerdict {
    /// The card stays in review and waits for a person.
    pub held: bool,
    pub description: Option<String>,
}

/// The task service, seen from the records. Best-effort calls swallow and log
/// their own errors, as they do in Bun.
pub trait TaskBoard: Send + Sync {
    /// All the changes in one transaction, in order: rows touched by each.
    /// An error means nothing was written.
    fn write(&self, changes: &[BoardWrite<'_>]) -> Result<Vec<usize>, String>;
    /// `rowToTask` of the row as it is now.
    fn card(&self, id: &str) -> Option<Value>;
    /// The same, with the counts of its subtasks (`withSubtaskCounts`).
    fn card_with_counts(&self, id: &str) -> Option<Value>;
    /// `get(id)?.task`: what a `task:updated` frame carries.
    fn card_in_full(&self, id: &str) -> Option<Value>;
    fn add_comment(&self, comment: &NewComment<'_>) -> Result<(), String>;
    fn log_status(&self, event: &StatusEvent<'_>);
    /// `askParkedChildren({ by: "dispatcher", evenIfLive: true })`: the card, when it asked.
    fn ask_parked_children(&self, id: &str) -> Option<Value>;
    fn has_active_children(&self, id: &str) -> bool;
    fn child_left_flight(&self, parent: &str, by: &str);
    fn release_waits_on(&self, blocker: &str, at: &str);
    /// `capReviewBounce` for a move out of review signed `by`, on the human door.
    fn cap_review_bounce(&self, id: &str, to: &str, by: &str) -> Result<BounceVerdict, String>;
    fn agent_ask_on_thread(&self, id: &str) -> Option<String>;
    fn write_system_delivery_ask(&self, id: &str, ask: Option<&str>, fallback: Option<&str>);
    fn promote_review_preview(&self, id: &str);
    fn ensure_delivery_sheet(&self, id: &str);
    /// The path of another card's preview with the same content.
    fn duplicate_preview_of(&self, id: &str, preview: &str) -> Option<String>;
    /// `preview_rejected`, read.
    fn rejected_previews(&self, raw: Option<&str>) -> Vec<String>;
    /// `markTargetNotificationsSeen("task", id)`.
    fn notifications_seen(&self, id: &str);
    /// A delivery note that waited on git was written: the host sends the card again.
    fn late_note_written(&self, id: &str, project: Option<&str>);
}

/// The pure rules of `shared/` the records read.
pub trait BoardRules: Send + Sync {
    /// `agentAuthorSql()`: a condition over the column `author`.
    fn agent_author_sql(&self) -> &str;
    /// `statusEventEnters(content, status)`.
    fn status_event_enters(&self, content: &str, status: &str) -> bool;
    /// `recordedActor("human", by)`.
    fn recorded_human(&self, by: &str) -> &'static str;
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool;
    /// `DELIVERY_SNAPSHOT_COLUMNS`.
    fn snapshot_columns(&self) -> &'static [&'static str];
    fn is_delivery_sheet(&self, path: &str) -> bool;
    fn is_auto_preview(&self, path: &str) -> bool;
    fn question_to_prose(&self, content: &str) -> String;
}

/// Where a report's claims are looked up (`ServiceOpts` of the task service).
pub trait ReportRoots: Send + Sync {
    /// The agent's worktree, else the project of the board.
    fn root_for(&self, task: &str, project: Option<&str>, topic: Option<&str>) -> Option<String>;
    fn repo_roots(&self) -> Vec<String>;
    /// Asked only when `repo_roots` has none.
    fn project_dirs(&self) -> Vec<String>;
    /// This server's own checkout, for a card that names no repository.
    fn server_root(&self) -> String;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorktreeRow {
    /// `branch`, `reuse` or `detached`.
    pub mode: String,
    pub branch: Option<String>,
    pub path: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeliveredBranch {
    pub repo: String,
    pub branch: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DiffStat {
    pub files: i64,
    pub insertions: i64,
    pub deletions: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OwnCommit {
    pub branch: String,
    pub commit: Option<String>,
}

/// The questions the backfill asks git (`branch-status.ts`, `own-commits.ts`,
/// `delivery-branch-ref.ts`, `delivery-ref-keep.ts`). `None` = no answer.
pub trait DeliverySources: Send + Sync {
    /// The live worktree, else the branch the card kept. One object serves one
    /// round: the list of projects is read once.
    fn delivered_branch(&self, task: &str) -> Option<DeliveredBranch>;
    fn main_ref(&self, repo: &str) -> Option<String>;
    fn own_commit(&self, repo: &str, branch: &str, main_ref: &str) -> Option<OwnCommit>;
    fn diff_stat(&self, repo: &str, branch: &str) -> Option<DiffStat>;
    fn keep_commit(&self, repo: &str, task: &str, commit: &str);
    /// Where the branch is now, told without a question for each card; `None` = not known.
    fn branch_tip(&self, _repo: &str, _branch: &str) -> Option<String> {
        None
    }
    /// What the rounds before found nothing for.
    fn judged(&self) -> Option<&AuditMemory> {
        None
    }
}

/// How a card stands, for the pruning of its refs.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CardLife {
    pub status: Option<String>,
    pub completed_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UnpushedVerdict {
    OnMain,
    /// The delivery is on main, this commit of its still open branch is not.
    MoreOnBranch(String),
    NotOnMain,
    Unknown,
}

/// (id, delivery commit, delivery branch of a card not done yet).
pub type UnpushedCardAsked = (String, Option<String>, Option<String>);

/// `MergedPrCandidate` of `merged-pr-settle.ts`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedCard {
    pub id: String,
    pub status: String,
    pub landing_state: Option<String>,
    pub branch: String,
    pub repo_path: String,
    pub project_id: String,
    pub delivery_commit: Option<String>,
    pub reopened_at: Option<String>,
}

/// Commits that left with a push of main, for one repository.
pub type OnPushed<'a> = &'a mut dyn FnMut(&str, usize);

/// What the passes at boot run: other groups of the landing (`landing-audit-pass`,
/// `delivery-ref-keep`, `land-carry`, `merged-pr-settle`) and other cards
/// (`main-on-origin`, `unpushed-lands-settle`, `finished-branches-on-origin`, projects, sockets).
pub trait BootPasses: Send + Sync {
    /// `runLandingAudit`.
    fn audit(&self);
    /// Folders of `projectStore.list()`.
    fn projects(&self) -> Vec<String>;
    /// `listSelectableProjectDirs`; empty when it fails.
    fn selectable_projects(&self) -> Vec<String>;
    fn project_id_for_path(&self, path: &str) -> String;
    /// `pruneDeliveryRefs`: refs dropped and kept.
    fn prune_delivery_refs(&self, repo: &str, days: f64, life: &dyn Fn(&str) -> Result<CardLife, String>) -> Result<Option<(usize, usize)>, String>;
    /// `pruneLandCarryRefs`: how many expired.
    fn prune_carry_refs(&self, repo: &str) -> Result<usize, String>;
    /// `sweepFinishedBranchesAcross`, with its lines in the log.
    fn sweep_finished_branches(&self, repos: &[String], pause: std::time::Duration);
    /// `sweepUnpushedMains`: one result per repository pushed, `Err` with the refusal.
    fn push_unpushed_mains(&self, repos: &[String], pause: std::time::Duration, on_pushed: OnPushed<'_>) -> Vec<(String, Result<(), String>)>;
    /// `isOnPublishedMain` for each card, in order, and the whole branch of one not done yet.
    fn judge_unpushed(&self, repo: &str, cards: &[UnpushedCardAsked]) -> Result<Vec<UnpushedVerdict>, String>;
    /// `settleMergedPullRequests` that closes with `closeCardMergedOnGithub`; `closed` after each.
    fn settle_merged(&self, cards: &[MergedCard], closed: &mut dyn FnMut(&MergedCard));
    /// `broadcastToAll`.
    fn broadcast(&self, frame: Value);
}
