//! Strictest first: a higher rank asks the agent for less
//! (`server/lib/agent-guard-rank.ts`).

pub const CLAUDE_MODE_RANK: [&str; 5] = ["plan", "default", "acceptEdits", "auto", "bypassPermissions"];
pub const CODEX_MODE_RANK: [&str; 2] = ["auto", "full-access"];

/// An unknown mode ranks loosest.
pub fn mode_rank(order: &[&str], mode: Option<&str>) -> usize {
    mode.filter(|m| !m.is_empty())
        .and_then(|m| order.iter().position(|o| *o == m))
        .unwrap_or(order.len())
}

pub fn claude_mode_loosens(was: &str, now: &str) -> bool {
    mode_rank(&CLAUDE_MODE_RANK, Some(now)) > mode_rank(&CLAUDE_MODE_RANK, Some(was))
}
