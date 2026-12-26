//! `shared/terminal-messages.ts`: the terminal's wire constants.

use super::util::num;

pub const STANDALONE_NO_PTY_CODE: &str = "pty-bridge-unavailable";
pub const TERMINAL_INPUT_DROPPED: &str = "input-dropped";
pub const TERMINAL_WS_CLOSE_DORMANT: u16 = 4001;
pub const TERMINAL_WS_CLOSE_REPLAY_UNANSWERED: u16 = 4002;
pub const ROSTER_RECONCILED_HEADER: &str = "X-Roster-Reconciled";
pub const TERMINAL_ROSTER_WARMING_CODE: &str = "terminal-roster-warming";
pub const TERMINAL_ROSTER_WARMING_RETRY_AFTER_S: u32 = 1;

/// The WebSocket close reason of an exited terminal; `word` is `ended` or `dormant`.
pub fn encode_exit_reason(word: &str, exit_code: Option<f64>) -> String {
    match exit_code.filter(|c| c.is_finite()) {
        Some(code) => format!("{word}:{}", num(code)),
        None => word.to_string(),
    }
}

pub fn decode_exit_reason(reason: Option<&str>) -> Option<f64> {
    let reason = reason?;
    let digits = reason.strip_prefix("ended:").or_else(|| reason.strip_prefix("dormant:"))?;
    let bare = digits.strip_prefix('-').unwrap_or(digits);
    if bare.is_empty() || !bare.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}
