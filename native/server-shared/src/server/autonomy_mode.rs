//! `server/lib/autonomy-mode.ts`: the autonomy level of a chat as the
//! permission mode of the CLI.

pub const DEFAULT_PERMISSION_MODE: &str = "bypassPermissions";

/// The MCP tool that is the permission channel.
pub const PERMISSION_PROMPT_TOOL: &str = "mcp__topics__approval_prompt";

pub fn permission_mode_for_autonomy(level: Option<&str>) -> &'static str {
    match level {
        Some("ask") => "plan",
        Some("auto-apply") => "acceptEdits",
        // «Approva per me»: the CLI must ask for everything that is not read-only (Bash included,
        // which `acceptEdits` lets through unseen), because every request goes to the reviewer.
        Some("review") => "default",
        _ => DEFAULT_PERMISSION_MODE,
    }
}

pub fn autonomy_for_permission_mode(mode: Option<&str>) -> Option<&'static str> {
    match mode {
        Some("plan") => Some("ask"),
        Some("acceptEdits") => Some("auto-apply"),
        Some("bypassPermissions" | "auto") => Some("yolo"),
        _ => None,
    }
}

pub fn permission_mode_asks(mode: Option<&str>) -> bool {
    mode.is_some_and(|m| !m.is_empty() && m != DEFAULT_PERMISSION_MODE)
}

pub fn plan_mode_for(turn_flag: Option<bool>, autonomy: Option<&str>) -> bool {
    turn_flag == Some(true) || autonomy == Some("ask")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reviewed_chat_is_never_spawned_without_asking() {
        assert_eq!(permission_mode_for_autonomy(Some("review")), "default");
        assert!(permission_mode_asks(Some("default")));
    }
}
