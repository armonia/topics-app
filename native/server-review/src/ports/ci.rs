//! Ports of the `ci` group: what it calls in files owned by other cards, and the
//! two rows of the board contract it reads and writes.
//!
//! Everything that touches a card is async: the tables behind it have another
//! writer, which today is Bun.

use std::collections::HashMap;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// The answer of a call that can fail: a value, or the words of the error.
pub type Got<T> = Result<T, String>;

// ── shared/board-contract.ts ────────────────────────────────────────────────

pub const E2E_CI_CMD: &str = "github-ci:e2e";
pub const UNIT_CI_CMD: &str = "github-ci:unit";
pub const GATES_CI_CMD: &str = "github-ci:gates";
/// The exit code that says "I did not measure".
pub const NOT_MEASURED_EXIT: i64 = 97;
/// `tasks.stage` of a card in the CI phase (`shared/workflow.ts`).
pub const STAGE_CI: &str = "ci";

/// One declared check of a board.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ReviewCheck {
    pub name: String,
    pub cmd: String,
}

/// The outcome of one check, as `checks_json` stores it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CheckRun {
    pub name: String,
    pub cmd: String,
    pub ok: bool,
    pub code: Option<i64>,
    pub ms: i64,
    pub timed_out: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_measured: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transient: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deferred_to_queue: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ci_run_red: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ci_commit: Option<String>,
    pub tail: String,
    /// The fields only local checks have.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// How a `github-ci:` command names its job and workflow file.
pub trait Contract: Send + Sync {
    /// `isCiEvidenceCheck`.
    fn is_ci_check(&self, cmd: &str) -> bool;
    /// `ciEvidenceJobName`.
    fn job_name(&self, cmd: &str) -> Option<String>;
    /// `ciEvidenceWorkflow`: `None` is the default `ci.yml`.
    fn workflow(&self, cmd: &str) -> Option<String>;
}

/// The checks were stopped with the server (`ChecksInterruptedError` of `checks-gate.ts`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChecksInterrupted;

// ── processes ───────────────────────────────────────────────────────────────

/// `lowPriorityArgv` of `server/lib/low-priority.ts`.
pub trait Priority: Send + Sync {
    fn low(&self, argv: &[String]) -> Vec<String>;
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct GitOutput {
    pub code: i64,
    pub stdout: String,
    pub stderr: String,
}

/// `runGit` of `scripts/lib/git/run-git.ts`: 124 is a timeout, never a verdict.
#[async_trait]
pub trait Git: Send + Sync {
    async fn run(&self, cwd: &str, args: &[&str], timeout_ms: u64, env: &[(&str, &str)]) -> GitOutput;
}

// ── evidence pictures ───────────────────────────────────────────────────────

/// One spec related to the touched files; a lower rank is a stronger link.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SpecPick {
    pub file: String,
    pub text: String,
    pub rank: f64,
}

#[async_trait]
pub trait Pictures: Send + Sync {
    /// `pickPreviewView` of `shared/preview-view.ts`.
    fn preview_view(&self, files: &[String]) -> Option<String>;
    /// `isDurablePreviewEvidence` of `preview-own-evidence.ts`.
    fn is_durable_preview(&self, current: Option<&str>) -> bool;
    /// `selectSpecs` of `scripts/check-e2e-touched.ts` over the specs of the
    /// checkout `cwd`, each with its source; empty when it cannot tell.
    async fn related_specs(&self, cwd: &str, touched: &[String]) -> Vec<SpecPick>;
}

// ── the board ───────────────────────────────────────────────────────────────

/// A card as `TaskService` answers it: the whole object, read by field.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Task(pub Value);

impl Task {
    /// A field that is a string, the empty one included.
    pub fn text(&self, field: &str) -> Option<&str> {
        self.0.get(field).and_then(Value::as_str)
    }
    /// A field that is there and not empty.
    pub fn filled(&self, field: &str) -> Option<&str> {
        self.text(field).filter(|v| !v.is_empty())
    }
    pub fn id(&self) -> &str {
        self.text("id").unwrap_or_default()
    }
    pub fn project_id(&self) -> &str {
        self.text("projectId").unwrap_or_default()
    }
    pub fn status(&self) -> &str {
        self.text("status").unwrap_or_default()
    }
    /// Is there a question for a person on it?
    pub fn asks_a_person(&self) -> bool {
        self.text("humanAsk").is_some_and(|ask| !ask.trim().is_empty())
    }
    pub fn checks(&self) -> Vec<CheckRun> {
        self.0.get("checks").and_then(|v| Vec::deserialize(v).ok()).unwrap_or_default()
    }
}

/// A card with its thread. The comments stay as the service gives them: they go
/// back whole to the readers of the thread ([`Rounds`]).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Card {
    pub task: Task,
    pub comments: Vec<Value>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewComment {
    pub task_id: String,
    pub author: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// First words of the comments this one takes the place of.
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub replaces: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub media: Vec<String>,
}

impl NewComment {
    /// A service comment signed by the system.
    pub fn service(task_id: &str, content: impl Into<String>) -> Self {
        Self { task_id: task_id.into(), author: "system".into(), content: content.into(), kind: Some("service".into()), ..Self::default() }
    }
    pub fn replacing(mut self, first_words: &[&str]) -> Self {
        self.replaces = first_words.iter().map(|w| (*w).to_string()).collect();
        self
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub human_ask: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_image: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskUpdate {
    pub task_id: String,
    pub actor: String,
    pub by: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub patch: TaskPatch,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_reason: Option<String>,
}

/// A card the board opens by itself (`TaskService.create`).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewTask {
    pub fingerprint: String,
    pub project_id: String,
    pub text: String,
    pub status: String,
    pub created_by: String,
    pub idempotency_key: String,
    pub model: String,
    pub description: String,
    pub bar: String,
}

/// The settings of a board this group reads.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BoardSettings {
    pub dispatch_auto_merge: bool,
    pub review_checks: Vec<ReviewCheck>,
}

/// The workflow rules of a board this group reads (`board-workflow.ts`).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WorkflowRules {
    /// `before`, `after` or `off`.
    pub ci_phase: String,
    pub person_paths: Vec<Value>,
    pub scheduled_review_minutes: f64,
    pub reviewer_covers: Vec<String>,
}

/// `TaskService`, plus the columns of `tasks` this group used to write by hand:
/// the table has one writer and it is not this crate.
#[async_trait]
pub trait Board: Send + Sync {
    /// `Ok(None)`: no such card.
    async fn get(&self, task_id: &str, project_id: Option<&str>) -> Got<Option<Card>>;
    async fn add_comment(&self, comment: NewComment) -> Got<()>;
    async fn update(&self, update: TaskUpdate) -> Got<Task>;
    /// `who` = `None` drops the decision to land.
    async fn set_land_intent(&self, task_id: &str, who: Option<&str>, in_ci: bool) -> Got<Task>;
    async fn review_decision(&self, task_id: &str, decision: &str, comment: Option<&str>, project_id: &str) -> Got<Task>;
    async fn settings(&self, project_id: &str) -> Got<BoardSettings>;
    async fn rules(&self, project_id: &str) -> Got<WorkflowRules>;
    async fn create(&self, task: NewTask) -> Got<Task>;
    /// Closes a card the board opened itself, on the proof that its cause is gone.
    async fn close_by_system(&self, project_id: &str, task_id: &str, proof: &str) -> Got<Task>;
    /// `gateAutomationCard` of `card-dedupe.ts`: `true` = merged into a card already there.
    async fn merged_into_twin(&self, project_id: &str, text: &str, description: &str, created_by: &str, fingerprint: &str) -> Got<bool>;
    /// `wait_reason`, `wait_since`, `wait_streak = 0`.
    async fn set_wait(&self, task_id: &str, reason: &str, since: &str) -> Got<()>;
    /// Drops the wait and the verdict of the checks, so the card is measured again.
    async fn clear_wait_and_checks(&self, task_id: &str) -> Got<()>;
    /// `ci_after`, the mark of the `after` rule.
    async fn write_ci_after(&self, task_id: &str, mark: Option<&str>) -> Got<()>;
    /// `stage` back to null, only when it is `ci`.
    async fn leave_ci_stage(&self, task_id: &str) -> Got<()>;
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct BounceVerdict {
    pub bounce: bool,
    pub round: i64,
    pub exhausted: bool,
}

/// `red-bounce.ts`, `review-checks.ts`, `same-red-redelivery.ts`, `auto-land.ts`
/// and `stale-checks-note.ts`: how a red and a thread are read, and the words
/// written about them.
#[async_trait]
pub trait Rounds: Send + Sync {
    fn max_auto_bounces(&self) -> i64;
    fn is_person_word(&self, comment: &Value) -> bool;
    fn bounces_since_human(&self, comments: &[Value]) -> i64;
    /// `card` is the `RedBounceCard` object.
    fn verdict(&self, card: &Value, comments: &[Value], turn_live: bool) -> BounceVerdict;
    fn bounce_message(&self, round: i64, why: &str, fail_lines: &[String]) -> String;
    fn exhausted_message(&self, round: i64, why: &str) -> String;
    fn scheduled_message(&self, round: i64, why: &str) -> String;
    /// `MAIN_RED_NOTE`.
    fn main_red_note(&self) -> String;
    /// `FRESH_SESSION_NOTE`.
    fn fresh_session_note(&self) -> String;
    /// `INHERITED_RED_WAIT`: how the reason of an inherited red begins.
    fn inherited_wait(&self) -> String;
    fn inherited_window_ms(&self) -> i64;
    fn inherited_check(&self, wait_reason: Option<&str>) -> Option<String>;
    fn main_shows_red(&self, check: &str, main_failed: &[String]) -> bool;
    /// `inheritedRed`; `others` says how many other cards are red on each failed check.
    fn inherited_red(&self, failed: &[String], main_failed: &[String], others: &HashMap<String, i64>) -> Option<String>;
    /// `formatChecksComment`.
    fn checks_comment(&self, checks: &[CheckRun], commit: Option<&str>) -> String;
    /// `failLinesOf`.
    fn fail_lines(&self, checks: &[CheckRun]) -> Vec<String>;
    /// `personPlace(file, extra) !== null`.
    fn is_person_place(&self, file: &str, extra: &[Value]) -> bool;
    /// `scheduledReviewCmd`.
    fn scheduled_review_cmd(&self, commit: &str) -> String;
    /// `createStaleChecksNoter`: one note per pair of commits.
    async fn note_stale_checks(&self, task_id: &str, checks_commit: Option<&str>, delivery_commit: &str);
}

/// `scheduled-review-sense.ts`: what the last words of a delivery claim about main.
#[async_trait]
pub trait Claims: Send + Sync {
    /// `deliveryClaimWords`.
    fn words(&self, comments: &[Value]) -> String;
    /// `claimedMainShas`.
    fn claimed_shas(&self, words: &str) -> Vec<String>;
    /// `landIsDeniedInWords`.
    fn denies_the_land(&self, words: &str) -> bool;
    /// `falseMainClaims`; `None`: git could not tell.
    async fn false_claims(&self, repo: &str, words: &str) -> Option<Vec<String>>;
    /// `commitsSinceMain`: `(commits, files)`; `None`: git could not tell.
    async fn since_main(&self, repo: &str, commit: &str) -> Option<(i64, i64)>;
    /// `mainClaimReviewNote`.
    fn note(&self, claims: &[String], commits: i64, files: i64) -> String;
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StalledCard {
    pub task_id: String,
    pub project_id: String,
    pub silent_minutes: i64,
    pub cause: String,
}

/// A stall question already on a card, with its words.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StallAsk {
    pub project_id: String,
    pub task_id: String,
    pub ask: String,
}

/// `landing-path.ts`.
#[async_trait]
pub trait LandingPath: Send + Sync {
    fn stall_minutes(&self) -> i64;
    /// Best-effort by contract.
    async fn record(&self, task_id: &str, event: &str);
    /// `queued`: the `(project, card)` pairs the CI queue still holds.
    /// GitHub's merge queue is asked first: a card it holds is not stalled.
    async fn stalled(&self, now_ms: i64, queued: &[(String, String)]) -> Got<Vec<StalledCard>>;
    /// The stall questions of the cards GitHub's merge queue holds.
    async fn queued_stall_asks(&self) -> Got<Vec<StallAsk>>;
    /// Writes `to` only while the card's question is still `from` (`None`: no
    /// question): GitHub took a while, and a person may have moved it. `None`: it changed.
    async fn swap_ask(&self, project_id: &str, task_id: &str, from: Option<&str>, to: &str) -> Got<Option<Task>>;
}

// ── the integration queue ───────────────────────────────────────────────────

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Conflict {
    pub task_id: String,
    pub why: String,
}

/// `IntegrationMeasure` of `integration-queue.ts`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Measure {
    pub measured: Vec<String>,
    pub conflicts: Vec<Conflict>,
    /// `pass`, `fail`, `unmeasured` or `empty`.
    pub verdict: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fault: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Culprits {
    pub guilty: Vec<String>,
    pub why: HashMap<String, String>,
}

/// What the queue asks of whoever makes it (`IntegrationQueueDeps`, without
/// `log`: the queue writes its own lines in the server log).
#[async_trait]
pub trait QueueHooks: Send + Sync {
    /// The batch is already on main: no split, no merge-queue shortcut.
    fn landed(&self) -> bool;
    fn collect_ms(&self) -> Option<u64>;
    async fn measure(&self, project_id: &str, task_ids: &[String]) -> Got<Measure>;
    async fn land(&self, project_id: &str, task_id: &str) -> Got<()>;
    async fn bounce(&self, project_id: &str, task_id: &str, why: &str) -> Got<()>;
    async fn give_up(&self, project_id: &str, task_id: &str, why: &str);
    async fn still_wanted(&self, project_id: &str, task_id: &str) -> bool;
    async fn note(&self, task_id: &str, text: &str);
    async fn solo(&self, _project_id: &str, _task_id: &str) -> bool {
        false
    }
    async fn dropped(&self, _project_id: &str, _task_id: &str) {}
    async fn on_green(&self, _task_id: &str) {}
    async fn already_merged(&self, _project_id: &str, _task_id: &str) -> bool {
        false
    }
    async fn via_merge_queue(&self, _project_id: &str, _task_id: &str) -> bool {
        false
    }
    /// `None`: this queue closes no mark, the card is noted and asked again.
    /// `Some(Err)`: closing it failed, and the round of the queue fails with it.
    async fn abandon(&self, _project_id: &str, _task_id: &str, _why: &str) -> Option<Got<()>> {
        None
    }
    async fn bisect(&self, _project_id: &str, _task_ids: &[String]) -> Option<Culprits> {
        None
    }
}

/// `createIntegrationQueue`, already built on its hooks.
#[async_trait]
pub trait IntegrationQueue: Send + Sync {
    fn request(&self, project_id: &str, task_id: &str);
    fn pending(&self, project_id: &str) -> Vec<String>;
    async fn idle(&self, project_id: &str);
}

/// `measureIntegration` of `integration-measure.ts`. It calls back into this
/// group with `await_ci_evidence`, `close_ci_draft` and `rerun_failed`.
#[async_trait]
pub trait Integration: Send + Sync {
    /// `cards`: `(card, commit)`, in order.
    async fn measure(&self, repo: &str, cards: &[(String, String)], checks: &[ReviewCheck]) -> Measure;
}

// ── the land and the dispatcher ─────────────────────────────────────────────

/// Which of the optional doors this board has. A missing one changes what the
/// phase does, as an absent field of `CiPhaseDeps` does in Bun.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Offers {
    pub integration_repo: bool,
    pub merge_queue_mode: bool,
    pub landed_by_pull_request: bool,
    pub main_ci: bool,
    pub files_between: bool,
    pub dispatcher: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct LandStatus {
    pub phase: String,
    pub outcome: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct LandOptions {
    /// The automatic land comes with its last look; a person's gesture does not.
    pub recheck: bool,
    /// The explicit gesture that merges with the CI silent.
    pub force: bool,
}

#[async_trait]
pub trait Lands: Send + Sync {
    fn offers(&self) -> Offers;
    async fn turn_is_live(&self, task: &Task) -> bool;
    /// Merge, confirm on main, close. Returns the queue ticket.
    async fn land_direct(&self, project_id: &str, task_id: &str, options: &LandOptions) -> Value;
    async fn mark_land_pending(&self, task_id: &str);
    /// Waits for the land in flight; `None` when there is none, else its outcome.
    async fn when_landed(&self, task_id: &str) -> Option<Got<Value>>;
    async fn land_status(&self, task_id: &str) -> Option<LandStatus>;
    async fn try_auto_land(&self, project_id: &str, task_id: &str) -> Got<()>;
    async fn integration_repo(&self, task_id: &str) -> Option<String>;
    /// `on`, `off` or `unknown`.
    async fn merge_queue_mode(&self, task_id: &str) -> Got<String>;
    async fn landed_by_pull_request(&self, task_id: &str, commit: &str) -> Got<bool>;
    /// `None`: git could not say.
    async fn files_between(&self, task_id: &str, from: &str, to: &str) -> Option<Vec<String>>;
    /// `TaskDispatcher.resume`, not awaited by the caller.
    async fn resume(&self, task_id: &str, message: &str) -> Got<()>;
    async fn enter_todo(&self, project_id: &str, task_id: &str);
}

/// `newestClaudeId` of the model catalog.
pub trait Models: Send + Sync {
    fn newest(&self, family: &str) -> String;
}

/// The `ci_rerun_*` columns of `tasks` (`retry-ceiling-store.ts`).
#[async_trait]
pub trait RerunStore: Send + Sync {
    async fn get(&self, task_id: &str) -> Option<RerunRecord>;
    async fn set(&self, task_id: &str, record: RerunRecord);
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct RerunRecord {
    pub commit: String,
    pub at: i64,
    pub tries: i64,
}

/// `chatWake` and `chatOpen` of the chat routes.
#[async_trait]
pub trait Chats: Send + Sync {
    async fn is_open(&self, session_key: &str) -> bool;
    /// `Err`: the wake failed and is tried again.
    async fn wake(&self, wait_id: &str, session_key: &str, text: Option<&str>) -> Got<Wake>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Wake {
    Done,
    Retry,
    Gone,
}
