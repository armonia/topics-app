//! `server/routes/terminal-bridge-send.ts`: every byte bound for a PTY, and the
//! decision of `POST /api/terminal/sessions/:id/send`.
//!
//! `pendingCreates` is an instance of `lib/bridge-create-ack`, another owner's.

use std::collections::HashMap;

use serde_json::{json, Value};

use super::terminal_suspend_key::bridge_write_for_session;

/// Under this many bytes a write reaches the TUI in one piece.
pub const PASTE_MIN_BYTES: usize = 1000;

/// One line per session per silent window, not one per keystroke.
#[derive(Default)]
pub struct DroppedInput(HashMap<String, (u64, i64)>);

impl DroppedInput {
    /// The lines to print.
    pub fn note(&mut self, session_id: &str, error: &str, now: i64) -> Vec<String> {
        let mut lines = Vec::new();
        if let Some((n, since)) = self.0.get_mut(session_id) {
            if now - *since < 10_000 {
                *n += 1;
                return lines;
            }
            lines.push(format!("[Terminal] {n} keystroke(s) dropped for {session_id} while the bridge was down"));
        }
        self.0.insert(session_id.to_owned(), (1, now));
        lines.push(format!("[Terminal] keystroke dropped for {session_id}: {error}"));
        lines
    }
}

#[derive(Debug, PartialEq)]
pub struct TerminalSend {
    pub data: String,
    pub sent: usize,
    pub dropped: bool,
    pub pasted: bool,
    pub enter: Option<bool>,
}

/// TUIs that take long text as one bracketed paste.
pub fn is_paste_tui(session_type: Option<&str>) -> bool {
    matches!(session_type, Some("claude-code" | "claude-code-team" | "codex"))
}

pub fn normalize_line_breaks(s: &str) -> String {
    s.replace("\r\n", "\n")
}

/// Printable text, newlines and tabs only.
pub fn is_plain_text(s: &str) -> bool {
    !s.chars().any(|c| (c < ' ' && c != '\t' && c != '\n') || c == '\x7f')
}

// The same wrapping as `promptAsPaste` of `lib/subagent-seed`.
pub(super) fn as_paste(text: &str) -> String {
    format!("\x1b[200~{}\x1b[201~", text.replace('\x1b', ""))
}

pub fn resolve_terminal_send(session_type: Option<&str>, input: &str) -> TerminalSend {
    let Some(data) = bridge_write_for_session(session_type, input) else {
        return TerminalSend { data: String::new(), sent: 0, dropped: true, pasted: false, enter: None };
    };
    let sent = data.len();
    // One trailing Enter is split off and sent as its own key after the paste.
    let enter = data.ends_with('\r');
    let text = normalize_line_breaks(data.strip_suffix('\r').unwrap_or(&data));
    if is_paste_tui(session_type) && text.len() > PASTE_MIN_BYTES && is_plain_text(&text) {
        return TerminalSend { data: as_paste(&text), sent, dropped: false, pasted: true, enter: Some(enter) };
    }
    TerminalSend { data, sent, dropped: false, pasted: false, enter: None }
}

/// The open connection to the bridge: one JSON frame per line.
pub trait BridgeWriter {
    /// `Err("Bridge not connected")` when there is no socket.
    fn write_line(&self, line: String) -> Result<(), String>;
}

/// The one place the ctrl+z that freezes Claude Code cannot slip past: a
/// `write` frame is filtered by the type of its session.
pub fn send_to_bridge(writer: &dyn BridgeWriter, type_of: impl FnOnce(&str) -> Option<String>, mut msg: Value) -> Result<(), String> {
    if msg["type"].as_str() == Some("write") {
        if let (Some(id), Some(data)) = (msg["id"].as_str(), msg["data"].as_str()) {
            let Some(filtered) = bridge_write_for_session(type_of(id).as_deref(), data) else { return Ok(()) };
            msg["data"] = filtered.into();
        }
    }
    writer.write_line(format!("{msg}\n"))
}

/// The caller logs the kill with `formatTerminalKillLog` (`lib/terminal-kill`).
pub fn send_terminal_kill(writer: &dyn BridgeWriter, id: &str, reason: &str, caller: &str) -> Result<(), String> {
    send_to_bridge(writer, |_| None, json!({ "type": "kill", "id": id, "reason": reason, "caller": caller }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn send_decisions() {
        assert!(resolve_terminal_send(Some("claude-code"), "\x1a").dropped);
        let long = format!("{}\r\nb\r", "a".repeat(1200));
        let out = resolve_terminal_send(Some("codex"), &long);
        assert!(out.pasted && out.enter == Some(true) && out.sent == long.len());
        assert!(out.data.starts_with("\x1b[200~a") && out.data.ends_with("\nb\x1b[201~"));
        assert!(!resolve_terminal_send(Some("shell"), &long).pasted);
        assert!(!resolve_terminal_send(Some("claude-code"), &format!("{long}\x1b")).pasted);
        assert!(!resolve_terminal_send(Some("claude-code"), &"a".repeat(1000)).pasted);
        assert!(resolve_terminal_send(Some("claude-code"), &"é".repeat(501)).pasted);
    }

    #[test]
    fn dropped_input_is_said_once_per_window() {
        let mut d = DroppedInput::default();
        assert_eq!(d.note("a", "x", 0).len(), 1);
        assert!(d.note("a", "x", 9_999).is_empty());
        assert_eq!(d.note("a", "x", 10_000)[0], "[Terminal] 2 keystroke(s) dropped for a while the bridge was down");
    }

    struct Wire(RefCell<Vec<String>>);
    impl BridgeWriter for Wire {
        fn write_line(&self, line: String) -> Result<(), String> {
            self.0.borrow_mut().push(line);
            Ok(())
        }
    }

    #[test]
    fn writes_are_filtered_by_session_type() {
        let wire = Wire(RefCell::new(vec![]));
        let claude = |_: &str| Some("claude-code".to_owned());
        send_to_bridge(&wire, claude, json!({ "type": "write", "id": "a", "data": "\x1a" })).unwrap();
        send_to_bridge(&wire, claude, json!({ "type": "write", "id": "a", "data": "x\x1ay" })).unwrap();
        send_terminal_kill(&wire, "a", "user", "test").unwrap();
        assert_eq!(*wire.0.borrow(), [
            "{\"type\":\"write\",\"id\":\"a\",\"data\":\"xy\"}\n",
            "{\"type\":\"kill\",\"id\":\"a\",\"reason\":\"user\",\"caller\":\"test\"}\n",
        ]);
    }
}
