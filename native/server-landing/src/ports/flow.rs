//! What the request flows (`flow/`) ask of the rest of the server. One trait per
//! owner; a method that answers `None` is a door that is not wired on this host,
//! as a missing optional callback is in Bun.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use topics_server_core::rusqlite::Connection;

use super::{Answer, Card, PersonPath, QueueMode, ThreadComment, WorkOnMain};
use crate::api::{LandRunOpts, LandingTicket};
use crate::auto_merge::{AutoMergeResult, BuildOutcome, DeliverySnapshot, RealignOutcome};
pub use crate::history::carried::OutsideMain;

/// The database of the server. The flows only read it, but for
/// `pending_deliveries`, `scheduled_review_judgments` and
/// `scheduled_review_outcomes`, which nobody else writes.
pub trait FlowStore: Send + Sync {
    fn with(&self, work: &mut dyn FnMut(&Connection));
    /// The same on a connection that writes, where the two are not one.
    fn write(&self, work: &mut dyn FnMut(&Connection)) {
        self.with(work);
    }
}

/// `svc.get`: the card, its thread and its steps.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CardBundle {
    pub task: Value,
    #[serde(default)]
    pub comments: Vec<Value>,
    #[serde(default)]
    pub children: Vec<Value>,
}

impl CardBundle {
    pub fn card(&self) -> Card {
        Card(self.task.clone())
    }
}

/// `svc.addComment`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowNote<'a> {
    pub task_id: &'a str,
    pub author: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<&'a str>,
    pub content: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replaces: Option<&'a str>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub once: bool,
}

/// `svc.update` with `actor: "human"`, signed `system`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Retraction<'a> {
    pub task_id: &'a str,
    pub project_id: &'a str,
    pub status: &'a str,
    pub status_reason: Option<&'a str>,
}

/// One row of a card's bar (`CheckRun` of `shared/board.ts`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CheckRun {
    pub name: String,
    pub cmd: String,
    pub ok: bool,
    pub code: Option<i64>,
    pub ms: i64,
    pub timed_out: bool,
    pub tail: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub not_measured: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub transient: bool,
    /// Fields this crate does not read, kept as they came.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewCheck {
    pub name: String,
    pub cmd: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Progress {
    pub done: usize,
    pub total: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub steps: Vec<CheckStep>,
}

/// What one declared check is doing while the round goes on (`shared/check-steps.ts`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckStep {
    pub name: String,
    /// `waiting`, `queued`, `running`, `frozen`; over: `pass`, `fail`, `unknown`, `skipped`.
    pub state: String,
    /// When the state of a check under way began.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
    /// How long a check that is over ran, its queue apart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ms: Option<i64>,
}

impl CheckStep {
    pub fn is_over(&self) -> bool {
        matches!(self.state.as_str(), "pass" | "fail" | "unknown" | "skipped")
    }

    /// The step a finished run leaves (`stepOfRun`).
    pub fn of_run(run: &CheckRun) -> Self {
        if run.extra.get("skipped").and_then(Value::as_bool) == Some(true) {
            return CheckStep { name: run.name.clone(), state: "skipped".into(), ..CheckStep::default() };
        }
        let spawn_error = run.extra.get("spawnError").and_then(Value::as_str).is_some_and(|e| !e.is_empty());
        let state = match run.ok {
            true => "pass",
            false if run.timed_out || run.not_measured || spawn_error => "unknown",
            false => "fail",
        };
        let queued = run.extra.get("queuedMs").and_then(Value::as_i64).unwrap_or(0);
        CheckStep { name: run.name.clone(), state: state.into(), since: None, ms: Some((run.ms - queued).max(0)) }
    }
}

/// What a round says of the check at one place of its list.
pub enum CheckNews {
    /// `running`, `queued` or `frozen`.
    Doing(&'static str),
    Over(CheckRun),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CiLinks {
    pub pr_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_url: Option<String>,
}

/// `svc.recordChecks`.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChecksRecord<'a> {
    pub task_id: &'a str,
    pub state: Option<&'a str>,
    pub commit: Option<&'a str>,
    /// Rows as the card keeps them: fields this crate does not read survive.
    pub runs: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<Progress>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ci: Option<CiLinks>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BoardSettings {
    pub review_checks: Vec<ReviewCheck>,
    pub dispatch_auto_merge: bool,
    pub dispatch_model: Option<String>,
}

/// The reviewer models a board chose; `None` = the default of the server.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ReviewerModels {
    pub primary: Option<String>,
    pub fallback: Option<String>,
}

/// `readWorkflowRules`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkflowRules {
    pub person_paths: Vec<PersonPath>,
    pub reviewer_covers: Vec<String>,
    pub reviewer_models: ReviewerModels,
    pub scheduled_review_minutes: i64,
}

/// The task service and the board rules (the tasks card). `Err` is the message
/// of what Bun throws.
pub trait FlowCards: Send + Sync {
    fn get(&self, task_id: &str, project_id: Option<&str>) -> Option<CardBundle>;
    fn retract(&self, change: &Retraction<'_>) -> Result<Value, String>;
    fn add_comment(&self, note: &FlowNote<'_>) -> Result<(), String>;
    fn set_land_intent(&self, task_id: &str, who: Option<&str>) -> Result<(), String>;
    /// The `humanAsk` a stuck land leaves on the card; the card as it is now.
    fn ask_person(&self, project_id: &str, task_id: &str, human_ask: &str) -> Result<Value, String>;
    fn settle_landed(&self, task_id: &str, reason: &str) -> Result<Option<Value>, String>;
    /// `reviewDecision({ decision: "approve" })`.
    fn approve(&self, task_id: &str, project_id: &str, by: &str) -> Result<Value, String>;
    fn clear_checks_commit(&self, task_id: &str) -> Result<(), String>;
    fn record_checks(&self, record: &ChecksRecord<'_>) -> Result<Value, String>;
    fn board_settings(&self, project_id: &str) -> Result<BoardSettings, String>;
    fn workflow_rules(&self, project_id: &str) -> Result<WorkflowRules, String>;
    /// `svc.list({ scope: "all", status: "review", rootsOnly: true })`.
    fn list_review(&self) -> Vec<Value>;
    fn clear_stale_checks_runs(&self) -> Result<Vec<String>, String>;
    /// The reviewer handed this commit to a person: `tasks.ai_review_person_commit`
    /// and the `person_look` line of the card (`leftToPerson`).
    fn mark_review_person(&self, task_id: &str, commit: &str) -> Result<(), String>;
    /// `tasks.ai_review_reminded_at`.
    fn stamp_review_pass(&self, task_id: &str, at: &str) -> Result<(), String>;
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attempt {
    pub id: String,
    pub state: String,
    #[serde(default)]
    pub topic_id: Option<String>,
}

/// `task-attempts.ts` (the tasks card).
pub trait FlowAttempts: Send + Sync {
    /// `Err`: the table is missing on a degraded host.
    fn list(&self, task_id: &str) -> Result<Vec<Attempt>, String>;
    fn finish(&self, id: &str, state: &str, commit: Option<&str>, error: &str) -> Result<(), String>;
}

/// The dispatcher (another card). Absent on a host without one.
pub trait FlowDispatcher: Send + Sync {
    fn resume(&self, task_id: &str, message: &str) -> Result<(), String>;
    fn on_enter_todo(&self, project_id: &str, task_id: &str);
    fn on_leave_todo(&self, task_id: &str);
    fn on_blocker_done(&self, task_id: &str);
}

/// The automatic merge, as the flows see it (`TaskAutoMerge` implements it).
pub trait Merger: Send + Sync {
    fn try_merge(&self, task_id: &str, title: &str, delivery: &DeliverySnapshot) -> Answer<AutoMergeResult>;
    fn build_client(&self, repo: &str) -> Answer<BuildOutcome>;
    fn land_repo_path(&self, task_id: &str) -> Answer<Option<String>>;
    /// `None`: this merger cannot tell (no `landedPullRequestProof`).
    fn landed_pull_request_proof(&self, task_id: &str, sha: &str) -> Option<Answer<Option<String>>>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Release {
    Started,
    Already,
    Off,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CheckoutRef {
    pub cwd: String,
    pub commit: Option<String>,
}

pub type Job = Box<dyn FnOnce() + Send>;

/// What `server.ts` wires into the router (`TasksRouterOpts`) and the other
/// routers' doors (`TasksLate`).
pub trait FlowHost: Send + Sync {
    fn auto_merge(&self) -> Option<std::sync::Arc<dyn Merger>>;
    fn broadcast(&self, frame: Value);
    fn broadcast_topic(&self, topic_id: &str, frame: Value);
    fn log(&self, line: &str);
    fn hostname(&self) -> String;
    /// `void promise` of Bun: run it, nobody waits.
    fn spawn(&self, job: Job);
    /// `setTimeout`.
    fn after(&self, delay: Duration, job: Job);

    /// `hasLiveTurn` is wired: without it an attempt row is believed.
    fn sees_streams(&self) -> bool {
        false
    }
    fn has_live_turn(&self, _session_key: &str) -> bool {
        false
    }
    fn can_node_checkout(&self) -> bool {
        false
    }
    /// A throwaway checkout of a delivery planted from another machine.
    fn node_checkout(&self, _task_id: &str) -> Result<Option<std::sync::Arc<dyn crate::github::node_delivery_meter::NodeDeliveryCheckout>>, String> {
        Ok(None)
    }
    /// GitHub's CI of a node delivery, asked before a measuring place is taken.
    fn node_ci(&self) -> Option<std::sync::Arc<dyn crate::github::node_delivery_meter::CiFirst>> {
        None
    }
    /// The pull request CI of a node delivery on a board with no commands, waited for. `Some`: the
    /// red the agent has to read.
    fn node_entry_ci(&self, _task_id: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    /// `integrationRepo`: the checkout the card's commit lives in.
    fn integration_repo(&self, _task_id: &str) -> Option<String> {
        None
    }
    /// `capturaConsegna`: snapshots the delivery again.
    fn capture_delivery(&self, task_id: &str) -> Result<(), String>;
    /// The running tool call of the live stream of a session: (topic, id).
    fn running_tool_call(&self, _session_key: &str) -> Option<String> {
        None
    }
    fn kill_agent_tree(&self, _session_key: &str) {}
    fn abort_turn(&self, _session_key: &str, _cause: &str) {}
    fn stop_card_processes(&self, _card_id: &str) -> Result<(), String> {
        Ok(())
    }
    fn mark_land_pending(&self, _task_id: &str) -> Result<(), String> {
        Ok(())
    }
    fn teardown_preview(&self, _task_id: &str) -> Result<(), String> {
        Ok(())
    }
    fn reap_after_land(&self, task_id: &str, outcome: &str) -> Result<(), String>;
    fn sweep_remote_delivery(&self, project_id: &str, task_id: &str, comment: &str, cwd: &str, landed: Option<&str>) -> Result<(), String>;
    /// `verdict` is a landing state or `ask`.
    fn stamp_landing(&self, _task_id: &str, _verdict: &str) -> Result<(), String> {
        Ok(())
    }
    fn confirm_landed_on_main(&self, _repo: &str, _commit: &str) -> Option<Result<Option<bool>, String>> {
        None
    }
    fn already_landed_proof(&self, _repo: &str, _task_id: &str, _commit: &str) -> Option<Result<Option<String>, String>> {
        None
    }
    /// `branchOutsideMain`: what of the delivered branch main does not have. `None`: not wired.
    fn branch_outside_main(&self, _repo: &str, _branch: &str, _commit: &str) -> Option<OutsideMain> {
        None
    }
    /// `workOnPublishedMain`: whether the work behind a proof is all on main now.
    /// `None`: not wired.
    fn work_still_on_main(&self, _repo: &str, _commit: &str) -> Option<WorkOnMain> {
        None
    }
    /// `None`: not wired.
    fn delivery_files(&self, _task_id: &str, _commit: &str) -> Option<Result<Option<Vec<String>>, String>> {
        None
    }
    fn delivery_referenced(&self, _task_id: &str, _commit: &str, _files: &[String]) -> Option<Result<Option<Vec<String>>, String>> {
        None
    }
    /// Turns open right now; `None`: nobody counts them here.
    /// Why this host must not merge the card on its own, asked at the last look
    /// before an automatic merge. `None`: nothing stands in the way.
    fn land_refusal(&self, _task_id: &str) -> Option<String> {
        None
    }
    fn live_turns(&self, _inside_land: bool) -> Option<Result<u64, String>> {
        None
    }
    /// `taskCheckoutRef` is wired.
    fn sees_checkouts(&self) -> bool {
        false
    }
    /// `None`: no checkout door on this host.
    fn task_checkout(&self, _task_id: &str) -> Option<Result<Option<CheckoutRef>, String>> {
        None
    }
    /// `ownCommitFiles` (`tasks-git.ts`): how many files the branch changed itself.
    fn own_commit_files(&self, cwd: &str) -> Result<Option<usize>, String>;
    fn release_after_land(&self, _repo: &str, _commit: &str) {}
    /// `requestMainRelease` (`lib/release-deploy.ts`, the system card).
    fn release_main(&self, repo: &str, commit: Option<&str>) -> Result<Release, String>;
    /// `Ok(Some(reason))`: the push failed.
    fn push_main_after_land(&self, _repo: &str) -> Option<Option<String>> {
        None
    }
    /// `isServerRepo` of `tasks-shared.ts`.
    fn is_server_repo(&self, repo: &str) -> bool;
    fn queue_mode(&self, _task_id: &str) -> QueueMode {
        QueueMode::Unknown
    }
    /// `mainCiPort` + `mainRedStop` (`main-ci-watch.ts`, the review card).
    fn main_red_stop(&self, _project_id: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    /// `sightOkHoldOf` (`visual-ok-gate.ts`, the review card).
    fn sight_ok_hold(&self, card: Option<&CardBundle>, task_id: &str, project_id: &str) -> Result<Option<String>, String>;
    fn sight_delegated(&self, task_id: &str, project_id: &str) -> bool;
    /// `mergeVerdictStands` (`visual-ok-gate.ts`): independent reviewers said "unire" on the delivery in review.
    fn merge_verdict_stands(&self, task_id: &str, project_id: &str) -> bool;
    fn realign_for_checks(&self, _task_id: &str) -> Option<Result<RealignOutcome, String>> {
        None
    }
    /// `ownCommitsSince`: non-merge commits since `since`, with their files.
    fn commits_since(&self, cwd: &str, since: &str) -> Option<Vec<crate::github::same_red_redelivery::CommitFiles>>;
}

/// What became of a decided land that goes back to the CI phase.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CiReturn {
    /// In the phase, with the automatic land, with a person or already closed.
    Taken,
    /// The guards passed and the board has no phase: the caller lands.
    Land,
    No,
}

/// `tasks-ci-phase.ts` (the review card).
pub trait FlowCiPhase: Send + Sync {
    /// The ticket of a board that lands first and measures after.
    fn land_then_measure(&self, project_id: &str, task_id: &str, opts: &LandRunOpts) -> Option<LandingTicket>;
    /// `true`: the CI phase took the land, the caller does not.
    fn enter(&self, project_id: &str, task_id: &str, forced: bool, automatic: bool) -> bool;
    fn pending(&self, project_id: &str) -> Vec<String>;
    /// `off`, `before` or `after`.
    fn board_mode(&self, project_id: &str) -> String;
    fn bounce_red(&self, project_id: &str, task_id: &str) -> Result<bool, String>;
    fn after_delivery(&self, project_id: &str, task_id: &str) -> Result<(), String>;
    /// `landedOnMain`: a land witnessed it.
    fn landed_on_main(&self, card: &Card) -> bool;
    fn bounce_with_reason(&self, project_id: &str, task_id: &str, reason: &str, as_what: &str) -> bool;
    fn return_to_ci_phase(&self, project_id: &str, task_id: &str);
    /// The same, for a caller that lands by itself on a board with no CI phase.
    fn return_or_land(&self, project_id: &str, task_id: &str) -> Result<CiReturn, String>;
    fn red_comment_of(&self, task_id: &str) -> Result<Option<String>, String>;
    fn sweep_after_land(&self);
}

/// The review sweep, the CI rerun ask and the question sorter (the review card).
pub trait FlowReview: Send + Sync {
    fn unmeasured_in_review(&self, card: &Value) -> bool;
    /// Starts the measure; nobody waits.
    fn remeasure_in_review(&self, card: &Value);
    fn is_measuring(&self, task_id: &str) -> bool;
    fn has_free_slot(&self) -> bool;
    fn probe_conflict(&self, card: &Value) -> bool;
    fn order_for_sweep(&self, rows: Vec<Value>) -> Vec<Value>;
    fn ask_ci_to_run_again(&self, card: &Value);
    /// `ciVerdictMissing` of `shared/board.ts`.
    fn ci_verdict_missing(&self, card: &Value) -> bool;
    /// `isAgentWorking` of `shared/board.ts`.
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool;
    fn memory_brake_holds(&self) -> bool;
    /// `createStaleChecksNoter` (`stale-checks-note.ts`).
    fn note_stale_checks(&self, task_id: &str, checks_commit: Option<&str>, delivery_commit: &str);
    fn open_question(&self, human_ask: Option<&str>, last_agent: Option<&str>) -> Option<String>;
    fn ask_is_agents_own(&self, human_ask: Option<&str>, by: Option<&str>) -> bool;
    /// `agent` or `person`.
    fn classify_ask(&self, question: &str, class: Option<&str>) -> String;
    fn technical_ask_note(&self, question: &str) -> String;
}

/// What the scheduled review reads of a card (`ScheduledReviewCard`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ScheduledCard {
    pub id: String,
    pub project_id: String,
    pub status: String,
    pub human_ask: Option<String>,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    pub checks_state: Option<String>,
    pub checks_commit: Option<String>,
    pub last_pass_at: Option<String>,
    pub review_at: Option<String>,
    pub sent_back_on_commit: bool,
    pub judged_commit: bool,
    pub human_ask_class: Option<String>,
    pub title: String,
    pub description: String,
    pub board_has_bar: bool,
    pub land_intent: Option<String>,
    pub stage: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutcomeRecord {
    pub task_id: String,
    pub commit: Option<String>,
    pub outcome: String,
    pub reason: String,
    pub at: String,
}

/// What the hourly pass hears of a delivery and main.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScheduledOnMain {
    No,
    Yes,
    /// In main's history, and the work was taken back since.
    Undone,
    /// In main's history, and git cannot say whether the work is still there.
    Unclear,
}

/// The doors `reviewScheduled` (the usage card) opens, implemented by the flow.
pub trait ScheduledDoors {
    fn files(&self) -> Result<Option<Vec<String>>, String>;
    fn person_paths(&self) -> Result<Vec<PersonPath>, String>;
    fn inspect(&self, files: &[String], unit_ran_in_ci: bool) -> Result<Value, String>;
    fn false_main_claims(&self) -> Result<Option<Vec<String>>, String>;
    fn on_main(&self) -> Result<Option<ScheduledOnMain>, String>;
    /// What of the delivery's whole branch main does not have.
    fn outside_main(&self) -> OutsideMain;
    fn bounced_before(&self) -> Option<String>;
    /// `options` is `SenseOptions`; `options.chunk` is `{index, total}`.
    fn sense(&self, files: &[String], options: Option<&Value>) -> Result<Value, String>;
    fn covers(&self) -> Vec<String>;
    fn diff_chunks(&self) -> Result<Option<usize>, String>;
    fn thread(&self) -> Value;
    fn record(&self, entry: &OutcomeRecord);
    fn turn_is_live(&self) -> bool;
    fn decided_since(&self) -> bool;
    fn bounce(&self, why: &str) -> bool;
    fn answer(&self, text: &str) -> bool;
    /// Has the card used all its automatic send-backs?
    fn rounds_spent(&self) -> bool {
        false
    }
    /// Left to a person on this very commit with no send-back left, and nobody spoke since.
    fn left_at_cap(&self) -> bool {
        false
    }
    /// The line of a card that now waits for a person, once per commit.
    fn say_capped(&self, _why: &str) {}
    fn close(&self, proof: &str) -> bool;
    fn close_with_proof(&self, proof: &str) -> bool;
    fn clear(&self, note: &str);
    fn land(&self) -> Result<bool, String>;
    fn stamp(&self, at: &str);
    fn log(&self, line: &str);
}

/// `scheduled-review*.ts` (the usage card).
pub trait FlowScheduled: Send + Sync {
    fn due(&self, card: &ScheduledCard, now_ms: i64, minutes: i64, immediate: bool, no_delivery: bool) -> bool;
    /// The outcome word of `ScheduledReviewOutcome`.
    fn review(&self, card: &ScheduledCard, doors: &dyn ScheduledDoors) -> Result<String, String>;
    fn in_ci_phase(&self, card: &Value) -> bool;
    fn inspect(&self, repo: &str, task_id: &str, commit: &str, files: &[String], unit_ran_in_ci: bool) -> Result<Value, String>;
    fn false_main_claims(&self, repo: &str, thread: &[Value]) -> Result<Option<Vec<String>>, String>;
    /// `earlierSendBack`: what a send-back of this commit still says, the PR body read only when it matters.
    fn earlier_send_back(&self, thread: &[Value], marker: &str, repo: &str, branch: &str) -> Option<String>;
    fn on_main(&self, repo: &str, commit: &str) -> Result<Option<bool>, String>;
    fn delivery_diff(&self, repo: &str, commit: &str) -> Option<String>;
    fn split_diff(&self, diff: &str) -> Option<Vec<String>>;
    fn diff_is_clipped(&self, diff: &str) -> bool;
    /// `buildSensePrompt` then `runSense` in `cwd`.
    fn run_sense(&self, ask: &SenseAsk<'_>) -> Result<Value, String>;
    fn thread_lines(&self, thread: &[Value]) -> Value;
    fn thread_as_text(&self, thread: &[Value]) -> String;
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SenseAsk<'a> {
    pub task_id: &'a str,
    pub repo: &'a str,
    pub branch: &'a str,
    pub title: &'a str,
    pub description: &'a str,
    pub thread: &'a str,
    pub human_ask: &'a str,
    pub diff: &'a str,
    pub options: Option<&'a Value>,
    pub card_model: Option<&'a str>,
    pub reviewer_models: &'a ReviewerModels,
    pub cwd: &'a str,
}

/// A verdict of the pre-review checks.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChecksVerdict {
    pub ok: bool,
    pub comment: String,
}

/// Why a run ended with no verdict.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Interrupt {
    Shutdown,
    Swap,
    Cancelled,
}

/// One leg of the gate. `Ok(None)` is the `null` of Bun: no gate applies.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChecksLeg {
    Verdict(ChecksVerdict),
    Pending,
    Interrupted(Option<Interrupt>),
}

/// The lane a run holds (`ChecksLane`).
pub trait Lane {
    fn release(&self);
    /// `Some` once the run was told to stop.
    fn interrupted(&self) -> Option<Interrupt>;
}

pub type GateRun = Box<dyn FnOnce(&dyn Lane) -> Result<ChecksVerdict, Interrupt> + Send>;

/// `checks-gate.ts` (the review card).
pub trait FlowGate: Send + Sync {
    fn forget(&self, task_id: &str);
    fn is_running(&self, task_id: &str) -> bool;
    fn has_verdict_for(&self, task_id: &str, commit: Option<&str>) -> bool;
    fn leg(&self, task_id: &str, commit: Option<&str>, leg_ms: u64, run: GateRun) -> ChecksLeg;
    fn running_count(&self) -> usize;
    fn cancel(&self, task_id: &str) -> bool;
}

/// One batch of local commands.
pub struct LocalRun<'a> {
    pub checks: &'a [ReviewCheck],
    pub cwd: &'a str,
    pub task_id: &'a str,
    pub commit: Option<&'a str>,
}

/// `review-checks*.ts`, `ci-evidence.ts`, `ci-card-evidence.ts`, `free-gate.ts`
/// (the review and agents cards).
pub trait FlowChecks: Send + Sync {
    fn stopping(&self) -> bool;
    fn own_checks(&self, cwd: &str) -> Vec<ReviewCheck>;
    fn has_touched_tests(&self, cwd: &str) -> bool;
    fn is_mac_only_diff(&self, cwd: &str) -> bool;
    fn run(&self, batch: &LocalRun<'_>, lane: &dyn Lane, news: &mut dyn FnMut(usize, CheckNews)) -> Result<Vec<CheckRun>, Interrupt>;
    fn swap_interrupted(&self, task_id: &str, commit: Option<&str>) -> bool;
    fn interruption_count(&self, task_id: &str, commit: Option<&str>) -> usize;
    fn forget_delivery(&self, task_id: &str);
    fn verdict_of(&self, runs: &[CheckRun], expected: usize) -> String;
    fn queue_skips_realign(&self, mode: QueueMode) -> bool;
    fn delegated_to_queue(&self, runs: &[CheckRun], expected: usize, mode: QueueMode) -> bool;
    fn format_comment(&self, runs: &[CheckRun], commit: Option<&str>) -> String;
    fn format_thread_summary(&self, runs: &[CheckRun], commit: Option<&str>) -> String;
    fn format_wait(&self, progress: Option<&Progress>, total: usize, checks: &[ReviewCheck], elapsed_ms: i64) -> String;
    fn supersede_earlier_rounds(&self, cwd: &str, task_id: &str);
    fn ci_not_measured(&self, check: &ReviewCheck, reason: &str, transient: bool) -> CheckRun;
    fn ci_remeasurable(&self, rows: &[CheckRun]) -> bool;
    fn ci_row_of_this_head(&self, row: CheckRun, check: &ReviewCheck, commit: &str) -> CheckRun;
    /// `None`: no CI evidence reader on this server. `on_wait` gets the links.
    fn ci_evidence(&self, ask: &CiAsk<'_>, lane: &dyn Lane, on_wait: &mut dyn FnMut(CiLinks)) -> Option<Result<Vec<CheckRun>, CiFailure>>;
    fn attach_card_evidence(&self, task_id: &str, sha: &str, cwd: &str);
    /// `gateFreeDelivery`: `None` when no verifier is wired.
    fn gate_free_delivery(&self, task_id: &str, project_id: &str, cwd: &str, runs: &mut Vec<CheckRun>) -> Option<bool>;
}

pub struct CiAsk<'a> {
    pub cwd: &'a str,
    pub sha: &'a str,
    pub task_id: &'a str,
    pub checks: &'a [ReviewCheck],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CiFailure {
    Interrupted(Interrupt),
    Error(String),
}

/// The router itself, for a delivery the server sends again (`tasks.ts`, `session-token.ts`).
pub trait FlowRouter: Send + Sync {
    /// The PATCH through the front door; the answer's status, `None` for no answer.
    /// `task_id` is the card the PATCH delivers: a refusal is its to hear.
    fn patch(&self, task_id: &str, pathname: &str, body: &Value, headers: &[(&str, String)]) -> Result<Option<u16>, String>;
    /// `mintSessionToken(topicsHome(), session)`.
    fn session_token(&self, session: &str) -> String;
}

/// The words of a comment thread the flows read (`ThreadComment` for the lander).
pub fn thread_comment(value: &Value) -> ThreadComment {
    serde_json::from_value(value.clone()).unwrap_or_default()
}

