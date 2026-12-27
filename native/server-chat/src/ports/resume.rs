//! What the `resume` modules need from files owned by other crates.

use std::sync::mpsc::Receiver;

use serde_json::Value;
use topics_server_core::rusqlite::{types::Value as SqlValue, Connection, Result as SqlResult};

/// The codec of the heavy columns of `messages` (`shared/message-blob.ts`).
pub trait Blobs {
    /// `decodeCol`: `None` for NULL.
    fn decode_col(&self, value: &SqlValue) -> Option<String>;
    /// `encodeCol`.
    fn encode_col(&self, text: &str) -> SqlValue;
}

/// The notices of a cut turn (`lib/cancelled-notice.ts`).
pub trait Notices {
    fn is_interruption_text(&self, text: &str) -> bool;
    fn is_restart_notice(&self, text: Option<&str>) -> bool;
    fn is_resumable_cause(&self, cause: Option<&Value>) -> bool;
    fn is_outage(&self, cause: Option<&Value>) -> bool;
    fn is_outside_cause(&self, cause: Option<&Value>) -> bool;
    fn outage_cut_not_resent(&self, cause: Option<&Value>, blocks: &[Value], direct_answer: &dyn Fn() -> bool) -> bool;
    /// `cancelledNotice(end)`, `end` being the recorded `TurnEndInfo`.
    fn cancelled_notice(&self, end: &Value) -> Option<String>;
    /// `USER_ABORT_LOG_TITLE` and `STOP_PRESSED_LOG_TITLE`.
    fn stop_log_titles(&self) -> (String, String);
}

/// The last turn end recorded for a session.
#[derive(Debug, Clone, PartialEq)]
pub struct RecordedEnd {
    /// The `TurnEndInfo` as JSON (`end`, `cause`, ...).
    pub info: Value,
    pub at_ms: f64,
}

#[derive(Debug, Clone, Default)]
pub struct TopicRef {
    pub id: Option<String>,
    pub archived: bool,
    pub provider: Option<String>,
    /// The whole topic as the app holds it: frames carry it.
    pub json: Value,
}

/// A row of a chat that is more than a background notice (`lib/background-notice.ts`).
#[derive(Debug, Clone)]
pub struct ConversationRow {
    pub id: String,
    pub role: String,
    pub blocks: SqlValue,
    pub timestamp: String,
}

/// The count of the resends of one message (`lib/resend-count.ts`).
#[derive(Debug, Clone, PartialEq)]
pub struct ResendChain {
    pub message_id: String,
    pub attempts: i64,
    pub free_probes: i64,
}

#[derive(Debug, Clone)]
pub struct ProviderHoldNow {
    pub window: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct BackgroundCommand {
    pub description: String,
    pub process_id: String,
}

/// What the chat route answered to a resend.
#[derive(Debug)]
pub enum RouteHead {
    /// No response at all (`router` returned nothing).
    None,
    /// The handler failed before answering.
    Failed(String),
    /// A status that is not 2xx, with `error` and `code` of its JSON body.
    Refused { status: u16, error: Option<String>, code: Option<String> },
    /// 2xx. `drained` is signalled once the body has been read to its end; an
    /// `Err` is a body that broke. The implementor keeps reading even when the
    /// receiver is dropped: cancelling the body would kill the turn.
    Accepted { status: u16, drained: Option<Receiver<Result<(), String>>> },
}

/// The server as the resume sweep sees it (`CtxRipresa` and the stores it reads).
pub trait ResumeHost {
    fn topic_by_session_key(&self, session_key: &str) -> Option<TopicRef>;
    /// The provider of a chat with none pinned.
    fn default_provider(&self) -> Option<String>;
    fn is_streaming(&self, session_key: &str) -> bool;
    /// The turn ledger holds a turn open from a source other than the boot hold.
    fn turn_open(&self, session_key: &str) -> bool;
    /// A provider still holds a send for the chat.
    fn provider_busy(&self, session_key: &str) -> bool;
    fn last_turn_end(&self, session_key: &str) -> Option<RecordedEnd>;
    fn booted_at_ms(&self) -> f64;
    /// A frame to every window.
    fn broadcast(&self, frame: Value);
    fn decided(&self, resuming: &[String]);
    fn resend_started(&self, session_key: &str);
    fn background_commands(&self, session_key: &str) -> Vec<BackgroundCommand>;
    fn abandon_cut(&self, session_key: &str, failure: Option<&str>);
    /// `None`: nobody can tell whether the rate limit is lifted.
    fn rate_limit_free(&self) -> Option<bool>;
    /// Why this server may not resend now.
    fn may_resume(&self) -> Option<crate::resume::resume_gate::ResumeRefusal>;
    /// The machine ceiling on turns: false means the chat waits its place, and
    /// the host judges it again when it comes.
    fn take_place(&self, _session_key: &str) -> bool {
        true
    }
    /// `POST /api/chat` with this body. The head arrives on the receiver.
    fn send(&self, session_key: &str, body: String) -> Receiver<RouteHead>;

    fn provider_hold_key(&self, provider: &str) -> Option<String>;
    fn provider_hold(&self, now_ms: f64, key: &str) -> Option<ProviderHoldNow>;
    fn last_api_answer_ms(&self) -> f64;
    /// `waitingAskStartedAt(...) !== null` on the decoded columns of a row.
    fn has_waiting_ask(&self, tool_calls: Option<&str>, blocks: Option<&str>) -> bool;
    /// The newest row below `below_rowid` that is not only a background notice.
    fn last_conversation_row(&self, db: &Connection, session_key: &str, below_rowid: Option<i64>) -> SqlResult<Option<ConversationRow>>;
    /// SQL condition: the row is not a steered one (`NOT_STEERED_ROW`).
    fn not_steered_row(&self) -> String;
    /// SQL expression over `blocks`: the row was written by the machine.
    fn machine_row_sql(&self) -> String;
    /// The error texts the boot writes on tools it found orphaned.
    fn orphan_error_texts(&self) -> Vec<String>;
    /// A native sub-agent session whose cut turn is not owed a resend.
    fn subagent_cut_not_owed(&self, db: &Connection, session_key: &str) -> bool;
    /// The project of the topic is paused: park the resume of this session
    /// (to run `resume_interrupted_turns` with `only`) and answer true.
    fn hold_if_paused(&self, db: &Connection, topic_id: Option<&str>, session_key: &str) -> bool;
    fn resend_chain_of(&self, db: &Connection, session_key: &str, message_id: &str) -> SqlResult<Option<ResendChain>>;
    fn chat_has_counts(&self, db: &Connection, session_key: &str) -> SqlResult<bool>;
    fn attempts_on_row(&self, blocks: &[Value]) -> i64;
    fn attempts_in_chain(&self, db: &Connection, session_key: &str, row_id: &str) -> SqlResult<i64>;
    fn record_resend(&self, db: &Connection, session_key: &str, chain: &ResendChain) -> SqlResult<()>;
}

/// A turn being streamed, as the stale sweep reads it.
#[derive(Debug, Clone)]
pub struct StreamInfo {
    pub session_key: String,
    /// `Date.parse` of `lastActivity`; NaN when unreadable.
    pub last_activity_ms: f64,
    pub message_id: String,
}

/// A tool `endStream` found running and interrupted.
#[derive(Debug, Clone)]
pub struct InterruptedTool {
    pub id: String,
    pub error: Option<String>,
    pub ended_at: Option<Value>,
}

/// The inputs of `staleStreamVerdict` (`lib/stale-stream-verdict.ts`).
#[derive(Debug, Clone)]
pub struct StaleInputs {
    pub silent_ms: f64,
    pub true_silence_ms: f64,
    pub timeout_ms: f64,
    pub child_alive: Option<bool>,
    pub tool_running: bool,
    pub tool_running_ms: Option<f64>,
    pub waiting_on_our_checks: bool,
    pub already_resynced: bool,
}

/// The server as the stale stream sweep sees it.
pub trait StaleHost {
    fn now_ms(&self) -> f64;
    fn timeout_ms(&self) -> f64;
    /// The sessions streaming now, in insertion order.
    fn sessions(&self) -> Vec<String>;
    fn stream(&self, session_key: &str) -> Option<StreamInfo>;
    /// `activeStreams.delete`, nothing else.
    fn drop_stream(&mut self, session_key: &str);
    /// The hydrated row (`content`, `partial`, `toolCalls`, `blocks`).
    fn message_by_id(&self, id: &str) -> Option<Value>;
    fn human_hold_age_ms(&self, session_key: &str) -> Option<f64>;
    fn child_alive(&self, session_key: &str) -> Option<bool>;
    fn waiting_on_our_checks(&self, session_key: &str) -> bool;
    fn frozen_ms_since(&self, session_key: &str, since_ms: f64) -> f64;
    fn resync_stream(&mut self, session_key: &str);
    fn cancel_ask(&mut self, session_key: &str, reason: &str);
    fn update_stream_activity(&mut self, session_key: &str);
    fn topic_id(&self, session_key: &str) -> Option<String>;
    fn abort_provider(&mut self, session_key: &str) -> Result<(), String>;
    fn end_stream(&mut self, session_key: &str) -> Vec<InterruptedTool>;
    fn broadcast(&mut self, frame: Value);
    fn finalize_message(&mut self, message_id: &str, marker: Option<&str>, interruption: Value);
    fn record_turn_end(&mut self, session_key: &str);
    /// Fires the SSE abort controller of the stream.
    fn abort_stream(&mut self, session_key: &str) -> Result<(), String>;
    fn warn(&mut self, message: String);
    fn info(&mut self, message: String);
    /// `pendingAskVerdict(...) === "defer"`.
    fn pending_ask_defers(&self, ask_age_ms: f64, child_alive: Option<bool>) -> bool;
    fn stale_verdict(&self, inputs: &StaleInputs) -> String;
    fn announce_turn_ended(&mut self, session_key: &str);
    /// The attention state of the topic: the turn ended, nothing to announce.
    fn attention_turn_ended(&mut self, topic_id: &str);
}

/// The words of a plan approval (`shared/plan-decision.ts`).
#[derive(Debug, Clone)]
pub struct PlanWords {
    pub approve_label: String,
    pub reject_label: String,
    pub question: String,
}

/// Somebody waits on a person, or no more (`lib/human-hold-events.ts`).
#[derive(Debug, Clone, PartialEq)]
pub struct HoldChange {
    pub session_key: String,
    pub held: bool,
    pub source: &'static str,
    pub id: Option<String>,
    pub text: Option<String>,
}

pub trait HumanHold: Send + Sync {
    fn changed(&self, change: HoldChange);
}

/// The pictures of a question (`shared/ask-images.ts`).
pub trait AskImages {
    fn clean_image_ref(&self, value: Option<&Value>) -> Option<String>;
    fn clean_image_refs(&self, value: Option<&Value>) -> Vec<String>;
    fn question_image_count(&self, images: &[String], options: &Value) -> usize;
}

/// The side question cleanup (`lib/side-question.ts`).
pub trait SideHost {
    /// `SIDE_QUESTION_TOPIC_PREFIX`.
    fn prefix(&self) -> String;
    fn is_streaming(&self, session_key: &str) -> bool;
    /// The provider discards its CLI session; `Err` when it cannot.
    fn discard_session(&self, session_key: &str) -> Result<(), String>;
    fn stop_processes(&self, topic_id: &str);
    fn topic(&self, db: &Connection, id: &str) -> Option<SideTopic>;
    fn now_ms(&self) -> f64;
}

#[derive(Debug, Clone)]
pub struct SideTopic {
    pub id: String,
    pub session_key: String,
    pub created_at: String,
}

#[derive(Debug, Clone)]
pub struct GitOut {
    pub code: i32,
    pub stdout: String,
}

/// Git and the checkout folders (`services/worktree-scratch.ts`, `own-commits.ts`).
pub trait Checkouts {
    fn git(&self, cwd: &std::path::Path, args: &[&str]) -> GitOut;
    /// `scratchDir("native-chat", root)`.
    fn scratch_dir(&self) -> std::path::PathBuf;
    fn scratch_id(&self, session_key: &str) -> String;
    fn worktree_repo_of(&self, path: &std::path::Path) -> Option<std::path::PathBuf>;
    /// `salvageCheckout`: puts the commits only the folder reaches under a ref;
    /// `Some(why)` when it cannot, and the folder stays.
    fn salvage(&self, path: &std::path::Path, repo: &std::path::Path) -> Option<String>;
}

/// The lease and the quiet switch (`lib/quiet-mode.ts`, `lib/primary-role.ts`).
pub trait ResumeRole {
    fn refusal(&self) -> Option<crate::resume::resume_gate::ResumeRefusal>;
    fn quiet_skip(&self, what: &str);
}
