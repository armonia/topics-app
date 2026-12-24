//! What Topics answers when a cloud session asks to use a tool: ordinary work is
//! allowed, only tools that need a person's words are refused.

use serde::Serialize;

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionVerdict {
    pub allow: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// A person has to answer: the caller writes it in the card's thread.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub needs_person: bool,
}

pub fn decide_cloud_permission(tool_name: &str) -> PermissionVerdict {
    if matches!(tool_name, "AskUserQuestion" | "ExitPlanMode") {
        return PermissionVerdict {
            allow: false,
            needs_person: true,
            message: Some("No person is watching this session live: do not wait for an answer, pick the most reasonable option and say it in your final message.".into()),
        };
    }
    PermissionVerdict { allow: true, ..Default::default() }
}
