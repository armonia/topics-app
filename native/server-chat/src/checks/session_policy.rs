//! `server/lib/session-policy.ts`: what a chat may do on its own, read once for
//! the two doors a shell command goes through, the permission request and the
//! start of a `run_command`.
//!
//! The fixed rules themselves are the reviewer's (`permission-reviewer.ts`),
//! which this file does not own: the caller hands them in.

use std::collections::VecDeque;
use std::sync::{Mutex, PoisonError};

use topics_server_core::rusqlite::Connection;

use super::permission_policy::{effective_policy_for_topic, has_policy_columns, session_row};

pub const RUN_COMMAND_TOOL: &str = "mcp__topics__run_command";
const MAX_REVIEWED_COMMANDS: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SessionPolicy {
    pub reviewing: bool,
    pub free: bool,
}

/// `live_policy` is the `permissionPolicy` of the loaded topic, `level_is_free` answers
/// `sessionIsFree` of its level: what decides on a chat with no row, or with no policies.
pub fn session_policy(db: &Connection, session_key: &str, live_policy: Option<&str>, level_is_free: impl FnOnce() -> bool) -> SessionPolicy {
    let row = has_policy_columns(db).then(|| session_row(db, session_key)).flatten();
    match row {
        // The effective policy decides, not a leftover level.
        Some((_, stored, project)) => {
            let policy = effective_policy_for_topic(db, live_policy.or(stored.as_deref()), project.as_deref());
            SessionPolicy { reviewing: policy == "review", free: policy == "yolo" }
        }
        None => SessionPolicy { reviewing: false, free: level_is_free() },
    }
}

/// The words the agent reads, the same at both doors.
pub fn fixed_refusal_notice(tool_name: &str, refusal: &str) -> String {
    format!("permission for {tool_name} refused by a fixed rule: {refusal}")
}

/// The `run_command` calls the reviewer let through and that have not started yet.
#[derive(Default)]
pub struct ReviewedCommands(Mutex<VecDeque<(String, String, String)>>);

impl ReviewedCommands {
    fn key(session_key: &str, command: &str, cwd: &str) -> (String, String, String) {
        (session_key.into(), command.trim().into(), cwd.into())
    }

    pub fn remember(&self, session_key: &str, command: &str, cwd: &str) {
        let key = Self::key(session_key, command, cwd);
        let mut commands = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if commands.len() >= MAX_REVIEWED_COMMANDS {
            commands.pop_front();
        }
        if !commands.contains(&key) {
            commands.push_back(key);
        }
    }

    /// Asked once: a second start of the same command was not reviewed.
    pub fn take(&self, session_key: &str, command: &str, cwd: &str) -> bool {
        let key = Self::key(session_key, command, cwd);
        let mut commands = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let at = commands.iter().position(|c| *c == key);
        at.and_then(|at| commands.remove(at)).is_some()
    }
}

/// Why a `run_command` may not start, or `None`. Only the fixed rules: a leased push needs the
/// judgement of the permission request to have happened. `fixed_refusal(free, reviewed)` is
/// `fixedRefusal` for this command in this folder.
pub fn command_start_refusal(
    policy: SessionPolicy,
    reviewed: &ReviewedCommands,
    run: (&str, &str, &str),
    fixed_refusal: impl FnOnce(bool, bool) -> Option<String>,
) -> Option<String> {
    let (session_key, command, cwd) = run;
    let judged = reviewed.take(session_key, command, cwd);
    fixed_refusal(!policy.reviewing && policy.free, policy.reviewing && judged).map(|why| fixed_refusal_notice(RUN_COMMAND_TOOL, &why))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_policy_beats_the_stored_level_and_a_review_counts_once() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE topics (session_key TEXT, autonomy_level TEXT, permission_policy TEXT, project_path TEXT); INSERT INTO topics VALUES ('k', 'yolo', NULL, NULL)").unwrap();
        let policy = session_policy(&db, "k", None, || true);
        assert_eq!(policy, SessionPolicy { reviewing: true, free: false });
        assert_eq!(session_policy(&db, "k", Some("yolo"), || false), SessionPolicy { reviewing: false, free: true });
        assert_eq!(session_policy(&db, "gone", None, || true), SessionPolicy { reviewing: false, free: true });
        let reviewed = ReviewedCommands::default();
        reviewed.remember("k", " git push ", "/r");
        let ask = |free: bool, judged: bool| (!judged).then(|| format!("free={free}"));
        assert_eq!(command_start_refusal(policy, &reviewed, ("k", "git push", "/r"), ask), None);
        assert_eq!(command_start_refusal(policy, &reviewed, ("k", "git push", "/r"), ask), Some("permission for mcp__topics__run_command refused by a fixed rule: free=false".into()));
    }
}
