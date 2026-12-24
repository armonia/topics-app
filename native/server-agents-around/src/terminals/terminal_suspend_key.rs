//! `server/lib/terminal-suspend-key.ts`: ctrl+z freezes a Claude Code that has
//! no shell to `fg` it, so it never reaches the PTY of the Claude types.

use std::borrow::Cow;

pub fn without_suspend_key<'a>(session_type: Option<&str>, data: &'a str) -> Cow<'a, str> {
    if !matches!(session_type, Some("claude-code" | "claude-code-team")) || !data.contains('\x1a') {
        return Cow::Borrowed(data);
    }
    Cow::Owned(data.replace("\x1b\x1a", "").replace('\x1a', ""))
}

/// The bytes that may be written to the PTY, or `None` when nothing may go out.
pub fn bridge_write_for_session(session_type: Option<&str>, data: &str) -> Option<String> {
    let filtered = without_suspend_key(session_type, data);
    (!filtered.is_empty()).then(|| filtered.into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_only_claude_types() {
        for t in ["claude-code", "claude-code-team"] {
            assert_eq!(without_suspend_key(Some(t), "a\x1ab\x1b\x1ac"), "abc");
            assert_eq!(bridge_write_for_session(Some(t), "\x1a"), None);
            assert_eq!(bridge_write_for_session(Some(t), "\x1b\x1a"), None);
        }
        for t in [Some("shell"), Some("codex"), None] {
            assert_eq!(bridge_write_for_session(t, "\x1a"), Some("\x1a".into()));
        }
        assert_eq!(bridge_write_for_session(Some("shell"), ""), None);
    }
}
