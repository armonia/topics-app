//! What a chat request may say of itself (`server/lib/user-row-marks.ts`).

use serde_json::Value;

/// What only the server says of a turn it opens by itself. A request from outside
/// that carries one of these would write a row signed by a sub-agent, a card or a
/// job that never spoke, so the route drops them from it (CHAT-AGENTMSG-02).
const SERVER_FIELDS: [&str; 9] =
    ["resumeRow", "goalNudge", "hookNudge", "toolBudgetResume", "processExit", "subagentResults", "subagentResultsShown", "cardOutcome", "scheduledJob"];

pub(super) fn drop_server_fields(body: &mut Value) {
    if let Some(body) = body.as_object_mut() {
        body.retain(|field, _| !SERVER_FIELDS.contains(&field.as_str()));
    }
}

/// Does the request say it sends the last message again: Retry (`retry`), or the
/// resume sweep (`ripresa`, `resendOf`)? Undeclared, the same words are a new
/// message by whoever sends them now.
pub(super) fn is_repeat(body: &Value, resume_attempt: i64) -> bool {
    body["retry"] == true || resume_attempt > 0 || body["resendOf"].is_string()
}
