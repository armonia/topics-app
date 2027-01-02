//! What this crate needs from parts of the server owned by other cards. The
//! director wires these; tests use [`crate::fake::FakePorts`].
//!
//! One trait per area of the crate, so that each lists only what that area
//! calls. [`Ports`] is all of them together.

use std::collections::HashMap;

use serde_json::Value;
use topics_server_core::rusqlite::Connection;

use crate::side::runs::auto_plan::CodingModel;

/// Who had the reply to a card's question when its asker came to read it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReplyTaken {
    /// Nobody: it is the asker's now.
    Fresh,
    /// The board sent it as a message.
    SentAsMessage,
    /// An asker read it already.
    Before,
}

/// Clock and ids, injected as Bun's `ServiceOpts` injects them.
pub trait Clock: Sync {
    /// `new Date().toISOString()`.
    fn now(&self) -> String {
        topics_server_core::js::iso_time(topics_server_core::js::now_ms())
    }
    /// `crypto.randomUUID()`.
    fn uuid(&self) -> String;
}

// ---------------------------------------------------------------------------
// Reading cards (service/query.rs).
// ---------------------------------------------------------------------------
/// What a signal about a card in review is asked with: its delivery and its bar.
#[derive(Clone, Debug, Default)]
pub struct ReviewedCard {
    pub id: String,
    pub project_id: String,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    pub checks_state: Option<String>,
    pub checks_commit: Option<String>,
    pub human_ask: Option<String>,
    pub claude_task_id: Option<String>,
}

pub trait QueryPorts: Clock {
    // Settings and other core modules.
    /// `resolveOwnerNames()` (app settings).
    fn owner_names(&self) -> Vec<String>;
    /// `waitOnPerson(input, comments, { ownerNames })` (`shared/waits-on-person.ts`).
    fn wait_on_person(&self, input: &Value, comments: &Value, owner_names: &[String]) -> Option<Value>;
    /// `agentAskInThread(comments)` (`shared/workflow.ts`).
    fn agent_ask_in_thread(&self, comments: &Value) -> Option<String>;
    /// `waitsLineAsk(description, ownerNames)` (`shared/waits-on-person.ts`).
    fn waits_line_ask(&self, description: Option<&str>, owner_names: &[String]) -> Option<String>;
    /// `channelPlaceOf(topicName)`: `None` when the bridge says nothing.
    fn channel_place_of(&self, topic_name: &str) -> Option<Value>;
    /// `projectIsPaused(db, projectId)`.
    fn project_is_paused(&self, db: &Connection, project_id: Option<&str>) -> bool;

    // Review slice.
    /// `previewOf`: the card preview of a description (or of its head).
    fn preview_of(&self, description: &str) -> String;
    /// `previewImagesFor(ids)`: the slides of each card that has some.
    fn preview_images_for(&self, db: &Connection, ids: &[String]) -> HashMap<String, Vec<String>>;
    /// `parseChecksJson(checks_json)`: `Null` when there is none.
    fn parse_checks_json(&self, raw: Option<&str>) -> Value;
    /// `parseChecksProgress(checks_json)`.
    fn parse_checks_progress(&self, raw: Option<&str>) -> Option<Value>;
    /// `parseChecksCi(checks_json)`.
    fn parse_checks_ci(&self, raw: Option<&str>) -> Option<Value>;
    /// `parseReviewChecks(review_checks)` of a board: always a list.
    fn parse_review_checks(&self, raw: Option<&str>) -> Value;

    // Landing slice.
    /// `settleReviewApproval`: closes the pending review approval of a card.
    fn settle_review_approval(&self, db: &Connection, task_id: &str, outcome: &str, by: &str, at: &str, comment: Option<&str>);
    /// `markReopened`: who sent a delivered or closed card back.
    fn mark_reopened(&self, db: &Connection, task_id: &str, from: &str, to: &str, actor: &str, by: &str, at: &str);
    /// `hasFreshAgentComment`: the agent spoke in the current turn.
    fn has_fresh_agent_comment(&self, db: &Connection, task_id: &str) -> bool;
    /// `noteDuplicatePreview(taskId, path)` (review slice).
    fn note_duplicate_preview(&self, db: &Connection, task_id: &str, path: &str) -> bool;

    // Capacity, dispatcher and nodes.
    /// `deriveQueueReason(card, context)`; `None` is Bun's `null`.
    fn derive_queue_reason(&self, card: &Value, context: &Value) -> std::result::Result<Value, ()>;
    /// What the dispatcher is holding in memory about one card
    /// (`dispatch-block-signal`): `dispatchBlock`, `nodeWaking`, `cloudPaceHold`,
    /// `cloudRefusal`, `memoryWait`, each `null` when silent.
    fn dispatch_signals(&self, task_id: &str, in_queue: bool, held_resume: bool, dispatch_error: Option<&str>) -> Value;
    /// `readQueueCards(db, ids)`.
    fn queue_cards(&self, db: &Connection, ids: &[String]) -> Vec<Value>;
    /// `requiresFromColumn(requires)`.
    fn requires_from_column(&self, raw: Option<&str>) -> Option<Vec<String>>;

    // What only the running process knows about a card in review (`ReviewSignals`).
    // An answer nobody can give is «no»: the card then asks a person.
    /// Is a turn open in this chat session?
    fn session_live(&self, _session_key: &str) -> bool {
        false
    }
    /// Is a measure of the delivery waiting for a slot, or running before its row says so?
    fn checks_queued(&self, _card: &ReviewedCard) -> bool {
        false
    }
    /// Was this delivered commit offered to the automatic land, with no land of it open any more?
    fn land_fell(&self, _card: &ReviewedCard) -> bool {
        false
    }
    /// Was main red the last time this process read its CI?
    fn main_red(&self, _project_id: &str) -> bool {
        false
    }
    /// `delegatedSightOfCard(got) !== null` (review slice): `got` is `{ task, comments }`.
    fn delegated_sight(&self, _got: &Value) -> bool {
        false
    }

    // Answered by this crate: the defaults are the wiring, the fake overrides them.
    /// `readElsewhere(db, rows)` (`side/runs`): cards worked outside this machine,
    /// by id. `rows` carry the columns of the card row.
    fn read_elsewhere(&self, db: &Connection, rows: &[Value]) -> HashMap<String, Value> {
        use crate::side::runs::elsewhere::{read_elsewhere, ElsewhereRow};
        let rows: Vec<ElsewhereRow> = rows.iter().filter_map(|r| serde_json::from_value(r.clone()).ok()).collect();
        read_elsewhere(db, &rows).into_iter().filter_map(|(id, place)| Some((id, serde_json::to_value(place).ok()?))).collect()
    }
    /// `readWorkflowRules(db, projectId).scheduledReviewMinutes` (`side/cards`).
    fn scheduled_review_minutes(&self, db: &Connection, project_id: &str) -> i64 {
        crate::side::cards::workflow::read_workflow_rules(db, project_id).map(|r| r.scheduled_review_minutes).unwrap_or(0)
    }
    /// `checkStage(readWorkflowRules(db, projectId).columns, stage, status)`:
    /// the stage to store, or why it is refused (`side/cards`).
    fn check_stage(&self, _db: &Connection, _project_id: &str, stage: &str, status: Option<&str>) -> std::result::Result<Option<String>, String> {
        use crate::side::cards::workflow::{check_stage, WORKFLOW_COLUMNS};
        check_stage(&WORKFLOW_COLUMNS, stage, status)
    }
}

// ---------------------------------------------------------------------------
// Comments (service/comments.rs).
// ---------------------------------------------------------------------------
pub trait CommentPorts: Clock {
    /// `gateNudge` (`server/services/nudge-gate.ts`): `claim` is
    /// `{ at, fingerprint, repeats }`; answers `{ text, claim }`.
    fn gate_nudge(&self, claim: &Value, text: &str, now: &str, task_id: &str) -> Value;
    /// `promoteReviewPreview(taskId)` (review slice).
    fn promote_review_preview(&self, db: &Connection, task_id: &str);
    /// `annotateDeliveryClaims` (landing slice): deletes the old claim note and
    /// answers the `addComment` arguments to write, if any.
    fn delivery_claim_notes(&self, db: &Connection, task_id: &str, project_id: Option<&str>) -> Vec<Value>;
}

// ---------------------------------------------------------------------------
// Creating and editing cards (service/write.rs).
// ---------------------------------------------------------------------------
pub trait WritePorts: Clock {
    /// `serializeReviewChecks(checks)` (review slice): the text to store.
    fn serialize_review_checks(&self, checks: &Value) -> Option<String>;
    /// `opts.onChecksPass`: a card whose checks went green.
    fn on_checks_pass(&self, task: &crate::api::Task);
    /// `knownProjectPaths(db)` (`server/lib/tab-resolver.ts`).
    fn known_project_paths(&self, db: &Connection) -> Vec<String>;
    /// Test hook only, nothing to wire: the parity driver answers the board
    /// action's `resolveParkedChildren` from the fake. The server goes to
    /// [`crate::TaskService::resolve_parked_children`].
    fn resolve_parked_children(&self, _db: &Connection, _task_id: &str, _decision: &str, _by: &str) -> std::result::Result<Option<Value>, String> {
        Err("resolveParkedChildren is a test hook".into())
    }
    /// `gateThenLoadBeforeLand` (landing slice): `{ response: { status, body } }`
    /// to refuse, or `{ task, force, warning? }` to go on.
    fn gate_land_action(&self, db: &Connection, project_id: &str, task_id: &str, force: &Value) -> Value;
    /// `enqueueLand(projectId, taskId, { force, signer })`: the ticket.
    fn enqueue_land(&self, project_id: &str, task_id: &str, force: bool, signer: &str) -> Value;
    /// A frame for every connected client, from a board action.
    fn board_broadcast(&self, frame: Value);
    fn on_enter_todo(&self, project_id: &str, task_id: &str);
    /// The ids of the closed browser tabs (`teardownTaskBrowserState`).
    fn teardown_task_browser_state(&self, task_id: &str) -> Vec<String>;
    fn stop_card_processes(&self, task_id: &str);
}

// ---------------------------------------------------------------------------
// Status changes (service/status.rs).
// ---------------------------------------------------------------------------
pub trait StatusPorts: Clock {
    // Review slice.
    /// `asksSightOk(ask)` (`visual-ok-gate.ts`).
    fn asks_sight_ok(&self, ask: &str) -> bool;
    /// `runZoneCheck(readThreadMedia(db, taskId))` (`visual-zone-check.ts`): `Some` when red.
    fn zone_check(&self, db: &Connection, task_id: &str) -> Option<ZoneRed>;
    /// `openReviewThread(db, card)` (`review-discord-thread.ts`), fire and forget.
    fn open_review_thread(&self, db: &Connection, card: &Value);
    /// `capReviewBounce` (`tasks/review-bounce.ts`) for a root card leaving review:
    /// `None` when the patch stands. It also drops the land intent when it refuses.
    /// `reason`: the sender's words, when the door has them.
    #[allow(clippy::too_many_arguments)]
    fn cap_review_bounce(&self, db: &Connection, task_id: &str, row: &Value, status: &str, description: &str, actor: &str, by: &str, reason: Option<&str>) -> Option<BounceCap>;

    // Other slices.
    /// `unansweredFeedback(collectFeedback(db, taskId), summary)` (landing slice):
    /// how many are missing and `formatFeedbackList` of them.
    fn unanswered_feedback(&self, db: &Connection, task_id: &str, summary: &str) -> Option<(usize, String)>;
    /// `reportClosesItself(db, taskId, ..)` (`server/schedule/recurring-report.ts`).
    fn report_closes_itself(&self, db: &Connection, task_id: &str, has_real_question: bool, summary: Option<&str>) -> bool;
    /// `mailWaitHoldSql(db)` (`server/mail/waits/claim-hold.ts`): a clause of the claim.
    fn mail_wait_hold_sql(&self, db: &Connection) -> String;
    /// `isNodeChildRun(task)` (`node-child-run.ts`).
    fn is_node_child_run(&self, claude_task_id: Option<&str>, base_branch: Option<&str>, dispatch_weight: Option<&str>) -> bool;
    /// `liveAgentCount(db, projectId)` (`agent-census.ts`).
    fn live_agent_count(&self, db: &Connection, project_id: Option<&str>) -> i64;
    /// `readGlobalCap(db)` (`dispatch-capacity.ts`).
    fn read_global_cap(&self, db: &Connection) -> Value;
    /// `readSpendCaps(db)`: per task and per day, in cents.
    fn read_spend_caps(&self, db: &Connection) -> (i64, i64);
    /// `readChecksMemFloorGB(db)`.
    fn read_checks_mem_floor_gb(&self, db: &Connection) -> f64;
    /// `checksMemFloorGB({ checksMemFloorGB: gb })` (`shared/checks-memory-floor.ts`).
    fn clamp_checks_mem_floor(&self, gb: f64) -> f64;
    /// `budgetShare({ budgetShare })` (`shared/machine-budget.ts`).
    fn budget_share(&self, value: Option<f64>) -> f64;
    /// `markTargetNotificationsSeen("task", taskId)` (notification log).
    fn mark_task_notifications_seen(&self, db: &Connection, task_id: &str);
    /// `announceTaskClosed(db, taskId)` (`card-close.ts`): the card became done or was
    /// archived. Said inside the write, so the listener reads the card again later.
    fn card_closed(&self, _task_id: &str) {}
    /// `branchAheadOf(repoRootFor(..))`: the worktree branch, when it has commits.
    /// It runs git: never called with the database in hand.
    fn branch_ahead(&self, task_id: &str, project_id: Option<&str>, topic_id: &str) -> Option<String>;
}

pub struct ZoneRed {
    pub reason: String,
    /// Before, after and the map of what changed outside the zone.
    pub files: Vec<String>,
}

pub struct BounceCap {
    /// The description to store instead.
    pub description: Option<String>,
    /// The move is refused: the card stays in review.
    pub refused: bool,
    /// A service note for the thread.
    pub note: Option<String>,
}

// ---------------------------------------------------------------------------
// Sessions and worktrees of a card (service/worktree.rs).
// ---------------------------------------------------------------------------
pub trait WorktreePorts: Clock {
    /// `markSystemChat(db, topicId, origin)` (`server/lib/wake-adoption.ts`).
    fn mark_system_chat(&self, db: &Connection, topic_id: &str, origin: &str);
}

// ---------------------------------------------------------------------------
// Card news, approvals, pull requests, spend caps and the other services
// around one card (side/cards/).
// ---------------------------------------------------------------------------
pub trait CardPorts: Clock {
    /// A frame for every connected client.
    fn broadcast(&self, frame: serde_json::Value);
    fn record_activity(&self, entry: serde_json::Value);
    /// Inserts one `messages` row (the chat slice is the writer of that table).
    fn insert_chat_message(&self, row: serde_json::Value) -> Result<(), String>;
    /// `machineStore.upsertLocal().id`; `None` without a store.
    fn local_machine_id(&self) -> Result<Option<String>, String>;
    fn machine_base_url(&self, machine_id: &str) -> Result<Option<String>, String>;
    /// `effectiveSlots(machine, running)` of the overflow.
    fn machine_seats(&self, machine: &serde_json::Value, running: i64) -> i64;
    /// `MODEL_SKIP_MS` of the overflow.
    fn model_skip_ms(&self) -> i64;
    /// Brings an archived chat back among the open ones; nothing for an open one.
    fn reopen_chat(&self, _session_key: &str) {}
    /// The measured share of an account's week per dollar, when there is a quota history.
    fn points_per_usd(&self) -> Option<f64> {
        None
    }
    /// The internal `DELETE` on the tasks router, marked with the stop cause `superseded`.
    fn delegated_delete(&self, path: &str) -> serde_json::Value;
    /// The launches of a card, oldest first: `{ error, summary }`.
    fn attempts_of(&self, task_id: &str) -> Result<Vec<serde_json::Value>, String>;
    fn is_chat_busy(&self, session_key: &str) -> bool;
    fn session_key_of_topic(&self, topic_id: &str) -> Option<String>;
    /// `"wake"`, `"wait"` or `"row"`.
    fn can_wake(&self, session_key: &str, task_id: &str) -> String;
    fn paused_project(&self, session_key: &str) -> Option<String>;
    /// The holder calls `CardOutcomeWake::resume(session_key)` when the project resumes.
    fn hold_until_resumed(&self, project_id: &str, session_key: &str);
    /// `POST /api/chat`: the status answered, `None` when the call failed.
    fn post_chat(&self, body: serde_json::Value, sender: serde_json::Value) -> Option<u16>;
    /// `owner/name` of the repository at `cwd`.
    fn github_repo(&self, cwd: &str) -> Result<String, String>;
    fn run_command(&self, argv: &[String], cwd: &str) -> crate::side::cards::pull_request::Ran;
    /// Repository slug, ejection evidence and `decideEjection` of the landing slice.
    fn queue_ejection(&self, request: serde_json::Value) -> serde_json::Value;
    fn enqueue_pull_request(&self, number: i64, head: &str) -> Result<String, String>;
    /// `{ repoPath, branch }` of a card's delivery.
    fn delivery_ref(&self, task_id: &str) -> Option<(String, String)>;
    fn publish_mode_of(&self, repo_path: &str) -> Option<String>;
    fn published_by_origin(&self, card: &serde_json::Value) -> bool;
    /// `publishDeliveryBranch`: `{ refusal, prUrl }`.
    fn publish_delivery_branch(&self, request: serde_json::Value) -> serde_json::Value;
    /// The transcript file of a session (`resolveTopicCwd` and `claudeTranscriptPath`).
    fn transcript_file(&self, session_key: &str, claude_session_id: &str) -> Option<String>;
}

// ---------------------------------------------------------------------------
// Attempts, models, diffs, browser tabs and intake of a run (side/runs/).
// ---------------------------------------------------------------------------
pub trait RunPorts: Clock {
    /// `Date.now()`.
    fn now_ms(&self) -> i64 {
        topics_server_core::js::now_ms()
    }

    // git (worktree card: `run-git.ts`, `own-commits.ts`).
    /// `git -C <cwd> <args>` without a shell, with the read deadline of Bun.
    fn run_git(&self, cwd: &str, args: &[&str], stdin: Option<&str>) -> GitRun;
    fn list_own_commits(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>>;
    fn other_local_branches(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>>;

    // Other cards' pure rules.
    /// MIME type of a previewable path (`shared/preview-kind.ts`).
    fn preview_mime(&self, path: &str) -> Option<String>;
    /// `shared/task-tab-context.ts`.
    fn workspace_twin_context_id(&self, context_id: &str) -> String;
    fn task_tab_context_id_of(&self, context_id: &str) -> String;
    /// `isProviderError` of `lib/commit-message.ts`.
    fn is_provider_error(&self, text: &str) -> bool;
    /// `askImagePath` of `shared/ask-images.ts`.
    fn ask_image_path(&self, image: &str) -> String;

    // Providers.
    /// The live `ProvidersSnapshot`, `Null` when there is none.
    fn provider_snapshot(&self) -> Value;
    /// `readCodexModels()`.
    fn codex_models(&self) -> Vec<CodingModel>;
    fn is_provider_held(&self, provider: &str) -> bool;
    fn provider_hold_key(&self, provider: &str) -> String;
    fn claude_early_stop(&self) -> bool;
    /// `claudeModelGenerations(models)`: for each id it can read, whether it is current.
    fn claude_model_generations(&self, models: &[String]) -> HashMap<String, bool>;
    /// `familyOf` of `providers/claude-models.ts`.
    fn claude_family(&self, model: &str) -> Option<String>;
    /// One completion on a runtime. `Err` when it is disconnected or fails.
    fn complete(&self, request: &Completion) -> Result<String, String>;
    /// `askLocalFilesVerdict` with the judge already chosen (review card).
    fn local_files_verdict(&self, text: &str, description: Option<&str>, judge: &Completion) -> Option<bool>;

    // Sessions and board (other cards).
    /// `markSystemChat` of `lib/wake-adoption.ts`.
    fn mark_system_chat(&self, db: &Connection, topic_id: &str, kind: &str);
    /// The listener told when an attempt ends.
    fn attempt_finished(&self, attempt: &Value);
    /// `boardTaskForSession` of `services/agent-census.ts`.
    fn board_task_for_session(&self, db: &Connection, session_key: &str) -> Option<BoardOwner>;
    /// `lib/ask-user-bridge.ts`.
    fn has_pending_ask(&self, session_key: &str) -> bool;
    fn cancel_ask(&self, session_key: &str, reason: &str);
    /// Writes `{taskId, projectId, content, options, sessionKey?, media?}` in the
    /// thread and returns the comment id.
    fn ask_comment(&self, comment: Value) -> Option<String>;
    fn ask_deliver(&self, session_key: &str, answers: Value) -> Result<bool, String>;
    /// Claims the reply comment an asker reads back from the thread.
    fn take_reply(&self, comment_id: &str) -> ReplyTaken;
    /// An answer delivered to this session still waits for its next leg.
    fn holds_answer(&self, session_key: &str) -> bool;
    /// `broadcastToAll`.
    fn broadcast(&self, frame: Value);
    fn destroy_browser_context(&self, context_id: &str);
    fn log(&self, message: &str);
}

pub struct GitRun {
    pub code: i32,
    pub stdout: String,
}

pub struct Completion {
    pub provider: String,
    pub model: String,
    pub prompt: String,
    pub reasoning_effort: Option<String>,
    pub purpose: &'static str,
    pub timeout_ms: Option<u64>,
    pub isolated: bool,
}

pub struct BoardOwner {
    pub task_id: String,
    pub project_id: String,
    pub is_child: bool,
}

// ---------------------------------------------------------------------------
// All of them.
// ---------------------------------------------------------------------------
pub trait Ports: QueryPorts + CommentPorts + WritePorts + StatusPorts + WorktreePorts + CardPorts + RunPorts {}

impl<T: QueryPorts + CommentPorts + WritePorts + StatusPorts + WorktreePorts + CardPorts + RunPorts> Ports for T {}

#[cfg(test)]
mod tests {
    use super::QueryPorts;
    use crate::fake::FakePorts;
    use serde_json::json;
    use topics_server_core::rusqlite::Connection;

    /// The ports as the server has them: the defaults, not the fake's overrides.
    struct Wired(FakePorts);

    impl super::Clock for Wired {
        fn uuid(&self) -> String {
            super::Clock::uuid(&self.0)
        }
    }

    macro_rules! forward {
        ($($name:ident($($arg:ident: $ty:ty),*) -> $ret:ty;)*) => {
            impl QueryPorts for Wired {
                $(fn $name(&self, $($arg: $ty),*) -> $ret { QueryPorts::$name(&self.0, $($arg),*) })*
            }
        };
    }

    forward! {
        owner_names() -> Vec<String>;
        wait_on_person(a: &serde_json::Value, b: &serde_json::Value, c: &[String]) -> Option<serde_json::Value>;
        agent_ask_in_thread(a: &serde_json::Value) -> Option<String>;
        waits_line_ask(a: Option<&str>, b: &[String]) -> Option<String>;
        channel_place_of(a: &str) -> Option<serde_json::Value>;
        project_is_paused(a: &Connection, b: Option<&str>) -> bool;
        preview_of(a: &str) -> String;
        preview_images_for(a: &Connection, b: &[String]) -> std::collections::HashMap<String, Vec<String>>;
        parse_checks_json(a: Option<&str>) -> serde_json::Value;
        parse_checks_progress(a: Option<&str>) -> Option<serde_json::Value>;
        parse_checks_ci(a: Option<&str>) -> Option<serde_json::Value>;
        parse_review_checks(a: Option<&str>) -> serde_json::Value;
        settle_review_approval(a: &Connection, b: &str, c: &str, d: &str, e: &str, f: Option<&str>) -> ();
        mark_reopened(a: &Connection, b: &str, c: &str, d: &str, e: &str, f: &str, g: &str) -> ();
        has_fresh_agent_comment(a: &Connection, b: &str) -> bool;
        note_duplicate_preview(a: &Connection, b: &str, c: &str) -> bool;
        derive_queue_reason(a: &serde_json::Value, b: &serde_json::Value) -> std::result::Result<serde_json::Value, ()>;
        dispatch_signals(a: &str, b: bool, c: bool, d: Option<&str>) -> serde_json::Value;
        queue_cards(a: &Connection, b: &[String]) -> Vec<serde_json::Value>;
        requires_from_column(a: Option<&str>) -> Option<Vec<String>>;
    }

    #[test]
    fn the_reads_the_crate_answers_itself() {
        let db = Connection::open_in_memory().unwrap();
        let wired = Wired(FakePorts::default());
        assert_eq!(wired.check_stage(&db, "p", "review", Some("review")), Ok(None));
        assert!(wired.check_stage(&db, "p", "nowhere", None).unwrap_err().contains("not a column"));
        // No rules table: no timed review.
        assert_eq!(wired.scheduled_review_minutes(&db, "p"), 0);
        let rows = [json!({ "id": "a", "status": "in_progress", "output_url": "https://github.com/o/r/pull/7", "extra": 1 })];
        let places = wired.read_elsewhere(&db, &rows);
        assert_eq!(places["a"]["where"], "pr");
    }
}
