//! Ports of `thread`: what `server/app-context/` takes from files of other
//! areas. Values travel as the JSON the JavaScript objects would be.

use std::any::Any;
use std::sync::Arc;

use serde_json::Value;
use topics_server_core::rusqlite::{types::Value as SqlValue, Connection};

use crate::thread::{SkeletonEntry, SkeletonRow, ThreadError};

/// The `blocks` column of one write, as `server/lib/tool-output-store.ts` built it.
#[derive(Debug, Clone)]
pub struct BlocksColumn {
    /// What goes on the row when the port does not split the tool output out.
    pub value: SqlValue,
    /// Whatever the port needs to store the split output; opaque here.
    pub split: Option<Arc<dyn Any + Send + Sync>>,
}

pub trait ThreadPorts {
    /// `crypto.randomUUID()`.
    fn new_id(&self) -> String;
    /// `Date.now()`.
    fn now_ms(&self) -> i64;

    /// `decodeCol` (`shared/message-blob.ts`): `None` for a NULL column.
    fn decode_col(&self, column: &SqlValue) -> Option<String>;
    /// `encodeCol`: the text itself, or its zstd blob.
    fn encode_col(&self, text: &str) -> SqlValue;

    /// `parseToolCallDetail` (`shared/tool-call-detail.ts`): the parsed detail or why not.
    fn parse_tool_call_detail(&self, detail: &Value) -> Result<Value, String>;
    /// `knownDetailTypes.has`.
    fn known_detail_type(&self, kind: &str) -> bool;

    /// `redactDeep` (`server/lib/secret-redaction.ts`).
    fn redact_deep(&self, value: Value) -> Value;

    /// `toolCallsForDisk` (`shared/lean-tool-call.ts`).
    fn tool_calls_for_disk(&self, calls: Option<&Value>) -> Option<String>;
    /// `toolCallsColumnForRow`.
    fn tool_calls_column_for_row(&self, calls: Option<&Value>, blocks: Option<&Value>) -> Option<String>;
    /// `blocksForDisk`.
    fn blocks_for_disk(&self, blocks: &Value) -> Option<String>;

    /// `blocksColumn` (`server/lib/tool-output-store.ts`).
    fn blocks_column(&self, blocks: Option<&Value>, is_final: bool) -> BlocksColumn;
    /// `writeSplitRow`: calls `write` with the column value and stores the split output with it.
    fn write_split_row(
        &self,
        db: &Connection,
        message_id: &str,
        column: &BlocksColumn,
        write: &mut dyn FnMut(&SqlValue) -> Result<(), ThreadError>,
    ) -> Result<(), ThreadError>;
    /// `restoreFromStore`: puts the stored tool output back into `blocks`.
    fn restore_from_store(&self, db: &Connection, message_id: &str, blocks: &mut Value);
    /// `restoreSessionAnswers`: the same for the answers of other sessions alone,
    /// the one output a closed row draws.
    fn restore_session_answers(&self, _db: &Connection, _message_id: &str, _blocks: &mut Value) {}

    /// `walkActiveThread` (`server/lib/thread-skeleton.ts`).
    fn walk_active_thread(&self, rows: &[SkeletonRow], active_branch_of: &dyn Fn(&str) -> Option<i64>) -> Vec<SkeletonEntry>;
    /// `keepFirstTimes` (`server/lib/tool-call-times.ts`).
    fn keep_first_times(&self, existing: &Value, incoming: Value) -> Value;
    /// `hasMachineMark` (`shared/prompt-number.ts`).
    fn has_machine_mark(&self, blocks: Option<&Value>) -> bool;
    /// `isReusableHeadstone` (`server/lib/empty-turn-headstone.ts`). `row` has
    /// `role`, `content`, `toolCallsJson`, `blocksJson`, `timestamp`, `partial`.
    fn is_reusable_headstone(&self, row: Option<&Value>, now_ms: i64) -> bool;
    /// `isEmptyAssistantTurn` (`shared/empty-turn.ts`).
    fn is_empty_assistant_turn(&self, message: &Value) -> bool;
    /// `closeQuestionsAnsweredBy` (`server/services/open-questions.ts`): the topic answered in.
    fn close_questions_answered_by(&self, db: &Connection, session_key: &str, content: &str) -> Option<String>;
    fn on_questions_answered(&self, topic_id: &str);

    /// `releaseHumanHold` (`server/lib/human-hold.ts`).
    fn release_human_hold(&self, session_key: &str, reason: &str);
    /// `closeWatchesOfSession` (`server/lib/process-wait.ts`).
    fn close_watches_of_session(&self, session_key: &str);
    /// `announceTurnEnded` (`server/lib/turn-ended.ts`).
    fn announce_turn_ended(&self, session_key: &str);
    /// `turnLedger.set(sessionKey, "route", on)`.
    fn set_route_turn(&self, session_key: &str, on: bool);
    /// `turnLedger.noteEnd(sessionKey, { awaitsHuman: true })`.
    fn note_turn_awaits_human(&self, session_key: &str);
}
