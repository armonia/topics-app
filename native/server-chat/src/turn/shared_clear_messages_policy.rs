//! `shared/clear-messages-policy.ts`: may a Stop wipe the chat?

use serde_json::{json, Value};

use super::shared_empty_turn::is_empty_assistant_turn;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClearMessagesDecision {
    pub should_wipe: bool,
    pub user_count: usize,
    pub assistant_count: usize,
    pub assistant_did_work: bool,
    pub hidden_rows: usize,
}

impl ClearMessagesDecision {
    pub fn to_json(&self) -> Value {
        json!({
            "shouldWipe": self.should_wipe,
            "userCount": self.user_count,
            "assistantCount": self.assistant_count,
            "assistantDidWork": self.assistant_did_work,
            "hiddenRows": self.hidden_rows,
        })
    }
}

/// `thread` is the active branch; `session_rows` the rows of the whole session,
/// abandoned branches included (`None`: the branch is all there is).
pub fn should_honor_clear_messages(thread: &[Value], session_rows: Option<usize>) -> ClearMessagesDecision {
    let (mut users, mut assistants, mut did_work) = (0, 0, false);
    for message in thread {
        match message.get("role").and_then(Value::as_str) {
            Some("user") => users += 1,
            Some("assistant") => {
                assistants += 1;
                did_work |= !is_empty_assistant_turn(message);
            }
            _ => {}
        }
    }
    let hidden = session_rows.map_or(0, |rows| rows.saturating_sub(thread.len()));
    ClearMessagesDecision {
        should_wipe: users <= 1 && assistants <= 1 && !did_work && hidden == 0,
        user_count: users,
        assistant_count: assistants,
        assistant_did_work: did_work,
        hidden_rows: hidden,
    }
}
