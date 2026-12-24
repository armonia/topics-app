//! `shared/permission-decision.ts`, the part the server calls. The button
//! labels and `summarizeToolInput` are read by the client only.

/// What goes back to the CLI: it knows nothing about autonomy modes.
pub fn cli_decision_for(decision: &str) -> &str {
    // The project-scoped grant is a Topics rule too: the CLI only hears «allow».
    if decision == "allow_free" || decision == "allow_always_project" { "allow" } else { decision }
}

pub fn decision_frees_session(decision: &str) -> bool {
    decision == "allow_free"
}

/// A value nobody recognises never becomes a yes.
pub fn is_permission_decision(value: &serde_json::Value) -> bool {
    matches!(value.as_str(), Some("allow" | "allow_always" | "allow_always_project" | "deny" | "allow_free"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_project_grant_is_a_decision_the_cli_hears_as_allow() {
        assert!(is_permission_decision(&serde_json::json!("allow_always_project")));
        assert_eq!(cli_decision_for("allow_always_project"), "allow");
        assert!(!decision_frees_session("allow_always_project"));
    }
}
