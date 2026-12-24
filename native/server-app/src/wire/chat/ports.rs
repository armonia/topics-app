//! The port traits of `native/server-chat` answered with other crates' functions.

use std::process::Command;

use serde_json::Value;
use topics_server_chat::external::chat_tools::{limited_chat_keys, read_chat_tools};
use topics_server_chat::ports::{Blobs, Notices, ResumeRole};
use topics_server_chat::resume::resume_gate::ResumeRefusal;
use topics_server_chat::turn::shared_message_blob::{decode_col, encode_col};
use topics_server_chat_around::ports::TopicPorts;
use topics_server_core::rusqlite::types::{Value as SqlValue, ValueRef};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_shared::server::{cancelled_notice as notice, quiet_mode};
use topics_server_shared::api::process_env;

/// The heavy columns of `messages` (`shared/message-blob.ts`).
pub(crate) struct MessageColumns;

impl Blobs for MessageColumns {
    fn decode_col(&self, value: &SqlValue) -> Option<String> {
        match decode_col(ValueRef::from(value)) {
            Ok(text) => text,
            Err(error) => {
                eprintln!("[chat] a message column does not decompress: {error}");
                None
            }
        }
    }

    fn encode_col(&self, text: &str) -> SqlValue {
        encode_col(Some(text))
    }
}

impl topics_server_shared::ports::MessageBlob for MessageColumns {
    fn decode_col(&self, value: ValueRef<'_>) -> Result<Option<String>, String> {
        decode_col(value)
    }
}

/// `lib/cancelled-notice.ts`.
pub(crate) struct CutNotices;

fn cause_of(cause: Option<&Value>) -> &Value {
    cause.unwrap_or(&Value::Null)
}

impl Notices for CutNotices {
    fn is_interruption_text(&self, text: &str) -> bool {
        notice::e_cartello_di_interruzione(Some(text))
    }
    fn is_restart_notice(&self, text: Option<&str>) -> bool {
        notice::is_restart_notice(text)
    }
    fn is_resumable_cause(&self, cause: Option<&Value>) -> bool {
        notice::is_resumable_cause(cause_of(cause))
    }
    fn is_outage(&self, cause: Option<&Value>) -> bool {
        notice::is_outage(cause_of(cause))
    }
    fn is_outside_cause(&self, cause: Option<&Value>) -> bool {
        notice::is_outside_cause(cause_of(cause))
    }
    fn outage_cut_not_resent(&self, cause: Option<&Value>, blocks: &[Value], direct_answer: &dyn Fn() -> bool) -> bool {
        notice::outage_cut_not_resent(cause_of(cause), Some(blocks), direct_answer)
    }
    fn cancelled_notice(&self, end: &Value) -> Option<String> {
        let info: notice::TurnEndInfo = serde_json::from_str(&end.to_string()).ok()?;
        notice::cancelled_notice(&info).map(str::to_string)
    }
    fn stop_log_titles(&self) -> (String, String) {
        (notice::USER_ABORT_LOG_TITLE.to_string(), notice::STOP_PRESSED_LOG_TITLE.to_string())
    }
}

/// The quiet switch. The primary lease is the fleet's: nothing configures it in
/// this process yet, so a server that is not quiet may resume.
pub(crate) struct Role;

impl ResumeRole for Role {
    fn refusal(&self) -> Option<ResumeRefusal> {
        quiet_mode::is_quiet_mode(&process_env()).then_some(ResumeRefusal::Quiet)
    }
    fn quiet_skip(&self, what: &str) {
        quiet_mode::quiet_skip(what, &process_env());
    }
}

/// What reading a whole topic needs.
pub(crate) struct Topics;

impl TopicPorts for Topics {
    fn global_orchestrator_topic_ids(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        let mut statement = db.prepare_cached("SELECT topic_id FROM global_orchestrator_sessions")?;
        let ids = statement.query_map([], |r| r.get(0))?.collect();
        ids
    }
    fn limited_chat_keys(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        Ok(limited_chat_keys(Some(db))?.into_iter().collect())
    }
    fn chat_tools(&self, db: &Connection, session_key: &str) -> rusqlite::Result<Option<Vec<String>>> {
        read_chat_tools(Some(db), session_key)
    }
}

/// `git` in a folder, for the sweeps of the checkouts.
pub(crate) fn run_git(cwd: &std::path::Path, args: &[&str]) -> (i32, String) {
    match Command::new("git").arg("-C").arg(cwd).args(args).output() {
        Ok(out) => (out.status.code().unwrap_or(-1), String::from_utf8_lossy(&out.stdout).into_owned()),
        Err(error) => (-1, error.to_string()),
    }
}
