//! Three guards of the terminal bridge (`server/lib/terminal-guards.ts`).
//! `terminal_sessions` has other writers in Bun, so its rows go through a port.

use serde_json::Value;

use crate::ports::{TerminalSessionRows, Warn};

/// A line that does not parse is dropped; a handler that fails is reported.
pub fn dispatch_bridge_line(line: &str, handle: impl FnOnce(Value) -> Result<(), String>, warn: &dyn Warn) {
    let Ok(parsed) = serde_json::from_str::<Value>(line) else { return };
    if let Err(error) = handle(parsed) {
        warn.warn("terminal:bridge-handler", &format!("[Terminal] bridge message handler threw, terminal state may be stale: {error}"));
    }
}

/// Parks (resumable) or deletes the row of a session that exited.
pub fn settle_exited_session_row(rows: &dyn TerminalSessionRows, id: &str, resumable: bool, exit_code: Option<i64>, warn: &dyn Warn) {
    let done = if resumable { rows.park(id, exit_code) } else { rows.delete(id) };
    if let Err(error) = done {
        warn.warn(
            &format!("terminal_sessions:exit-row:{id}"),
            &format!("[Terminal] terminal_sessions: parking or deleting the row of exited session {id} failed, it may revive on reload: {error}"),
        );
    }
}

/// Kills every child; a kill that fails is reported and the others still die.
pub fn kill_children<'a>(children: impl IntoIterator<Item = &'a str>, parent_session_key: &str, mut kill: impl FnMut(&str) -> Result<(), String>, warn: &dyn Warn) {
    for id in children {
        if let Err(error) = kill(id) {
            warn.warn(
                &format!("terminal:cascade-kill:{id}"),
                &format!("[Terminal] killing child {id} of {parent_session_key} failed, it may stay alive without an owner: {error}"),
            );
        }
    }
}
