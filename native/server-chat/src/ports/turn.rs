//! What the `turn` modules need from files owned by other crates.

use serde_json::Value;
use topics_server_core::rusqlite::Connection;

/// Writes a message row (`updateLastMessage` of the app context).
pub trait RowWriter {
    /// `updates` carries only the keys to write (`content`, `thinking`,
    /// `blocks`, `toolCalls`); `row_id` names the row, never "the last one".
    fn update_last_message(&mut self, session_key: &str, updates: Value, row_id: &str) -> Result<(), String>;
}

/// `lib/block-persist-throttle.ts`: when the body of a turn may be rewritten.
pub trait PersistThrottle {
    /// `true`: write now. `false`: the change is pending, and the owner arms
    /// the deferred write (which ends in [`PersistThrottle::deferred_due`]).
    fn persist(&mut self, size_bytes: u64, force: bool) -> bool;
    /// The write of `size_bytes` went through.
    fn written(&mut self, size_bytes: u64);
    /// The write failed: the change is still owed.
    fn failed(&mut self, size_bytes: u64);
    fn has_pending(&self) -> bool;
    /// The size of the pending write, when its time came.
    fn deferred_due(&mut self) -> Option<u64>;
    /// Drops the pending write without writing.
    fn dispose(&mut self);
}

/// `routes/reattachMerge.ts`: a re-adopted turn never subtracts from its row.
pub trait ReattachMerge {
    /// `mergeReattachedRow(snapshot, produced, "progress")`: an object with
    /// `content`, and optionally `thinking` and `blocks`.
    fn merge_progress(&self, snapshot: &Value, produced: &Value) -> Value;
}

/// The wire trimming of `shared/lean-tool-call.ts`.
pub trait LeanToolCall {
    /// `stripArgsText(stripDetailText(call))`; `None` when nothing changed.
    fn strip(&self, tool_call: &Value) -> Option<Value>;
}

/// `shared/agent-action.ts`.
pub trait AgentActions {
    /// `streamFrameAction(frame, lastTool)`: an action, `"clear"`, or `None`.
    fn stream_frame_action(&self, frame: &Value, last_tool: Option<&str>) -> Option<String>;
    fn is_tool_wait_name(&self, name: &str) -> bool;
}

/// The project quota brake (`services/project-pause.ts`, `usage/*`).
pub trait QuotaBrake {
    fn project_is_paused(&self, db: &Connection, project_id: &str, now_ms: i64) -> bool;
    /// `budgetFolderForLaunch`.
    fn budget_folder_for_launch(&self, db: &Connection, session_key: Option<&str>, folder: Option<&str>, target_folder: Option<&str>) -> Option<String>;
    /// `weeklyBudgetOverrun`: the hub project over budget, with the words of
    /// the refusal (`weeklyBudgetRefusal`).
    fn weekly_budget_overrun(&self, db: &Connection, folder: Option<&str>, now_ms: i64) -> Option<(String, String)>;
    /// `takePass`: consumes a "continue this time" pass.
    fn take_pass(&self, db: &Connection, project_name: &str, now_ms: i64) -> bool;
    /// `projectIdOfFolder` of `usage/project-folders.ts`.
    fn project_id_of_folder(&self, db: &Connection, folder: &str) -> Result<Option<String>, String>;
}

/// `actingPersonId` of `lib/orgs.ts`.
pub trait ActingPerson {
    fn acting_person_id(&self, db: &Connection, device_id: Option<&str>) -> Option<String>;
}

/// The two SQL scopes the mute-turn repair uses (`lib/archived-scope.ts`,
/// `lib/abort-cause.ts`).
pub trait RepairScope {
    fn not_archived_sql(&self) -> String;
    fn machine_stop_causes(&self) -> Vec<String>;
}

/// What attaching the media of a turn needs (`lib/media-ownership.ts` and the
/// app context).
pub trait TurnMedia {
    fn find_new_media_files(&self, since_ms: i64) -> Result<Vec<String>, String>;
    /// `attribuisciMedia`: `(own, others)`.
    fn attribute(&self, candidates: &[String], tools: &[Value]) -> (Vec<String>, Vec<String>);
    fn update_last_message_with_media(&self, session_key: &str, media: &[String], row_id: &str) -> Result<(), String>;
    fn broadcast(&self, frame: Value) -> Result<(), String>;
}

/// What writing the answer of an unfollowed turn needs.
pub trait StrayRows: RowWriter {
    /// The stored message as `getMessageById` hands it over.
    fn message_by_id(&self, id: &str) -> Option<Value>;
    /// `missingFinalText` of `lib/final-text-tail.ts`.
    fn missing_final_text(&self, content: &str, blocks: &[Value], final_text: &str) -> String;
    fn topic_id_of_session(&self, session_key: &str) -> Option<String>;
    /// `threadChangedFrame` + `broadcastToAll`.
    fn announce_thread_changed(&self, topic_id: &str, session_key: &str);
}

/// The stream of one internal `POST /api/chat`.
pub trait HeadlessReader {
    /// The next chunk; `None` when the body ended, or when the turn's end was
    /// already deposited and the body stayed silent past the grace
    /// (`providers/race-read-turn-end.ts`), or after a cancel.
    fn read(&mut self) -> Result<Option<Vec<u8>>, String>;
    fn cancel(&mut self);
}

pub struct HeadlessResponse {
    pub status: u16,
    pub body: Box<dyn HeadlessReader>,
}

/// The passive stall detector armed on a headless turn (`lib/stall-detector.ts`,
/// `lib/stall-judge.ts`). On a stuck verdict it aborts with cause `stall` and
/// cancels the read; its holds use `stall_transcript_tail`, the flush registry
/// and `foregroundToolHold`.
pub trait StallWatch {
    fn note_activity(&mut self);
    fn stuck(&self) -> bool;
    fn clear(&mut self);
}

/// What running a headless turn needs.
pub trait HeadlessHost {
    /// `topicsRouter` with a `POST /api/chat` of this JSON body; `None`: no stream.
    fn post_chat(&self, body: &str) -> Result<Option<HeadlessResponse>, String>;
    /// `topicsRouter` with `internalAbortRequest(sessionKey, cause)`.
    fn abort(&self, session_key: &str, cause: &str) -> Result<(), String>;
    /// `takeTurnEnd` of the turn-end registry.
    fn take_turn_end(&self, session_key: &str) -> Option<Value>;
    /// Waits for the end of the turn another stream of this server follows, and gives it.
    /// `None`: there is no such turn, and none ended since `since_ms`.
    /// The stall watch of `idle_ms` is armed on it: a wake that opened the turn arms none, and
    /// the clocks of a stream never close one whose process is alive.
    /// `row`: the one the refusal named, whose stream may be closed already.
    fn follow_live(&self, _session_key: &str, _row: Option<&str>, _since_ms: i64, _idle_ms: i64) -> Option<Value> {
        None
    }
    fn arm_stall(&self, session_key: &str, idle_ms: i64) -> Box<dyn StallWatch>;
    /// `isSseCommentOnly` of `lib/sse-ping.ts`.
    fn is_sse_comment_only(&self, chunk: &[u8]) -> bool;
    /// Provider `name`: `None` when it has no live turn for the session (or
    /// cannot tell), else whether its process is alive.
    fn live_claim(&self, name: &str, session_key: &str) -> Option<bool>;
    /// `pickTurnOwner` of `lib/boot-native-turns.ts` over `(name, alive)`.
    fn pick_turn_owner(&self, claims: &[(&'static str, bool)]) -> Option<&'static str>;
}
