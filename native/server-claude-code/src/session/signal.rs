//! `providers/claude-session-signal.ts`: can this machine plausibly run Claude Code.

use std::collections::BTreeMap;

use topics_server_core::paths;

pub fn has_claude_session_signal(
    env: &BTreeMap<String, String>,
    exists: impl Fn(&str) -> bool,
    home: impl Fn() -> String,
) -> bool {
    let set = |k: &str| env.get(k).filter(|v| !v.is_empty());
    if set("ANTHROPIC_API_KEY").is_some() || set("CLAUDE_CODE_OAUTH_TOKEN").is_some() {
        return true;
    }
    let home = set("HOME").cloned().unwrap_or_else(home);
    if home.is_empty() {
        return false;
    }
    // `join` keeps a relative home relative; `paths::join` would anchor it.
    let dir = std::path::Path::new(&home).join(".claude");
    let dir = if dir.is_absolute() { paths::resolve(dir) } else { dir };
    exists(&paths::text(&dir))
}
