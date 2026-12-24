//! Foreign functions used by the turn end: `providers/stop-reason.ts`,
//! `lib/provider-hold.ts`, `shared/comment-author.ts`, `shared/board.ts`,
//! `shared/media-kind.ts` and `commentAsksHuman` of the task service.

use serde_json::Value;

pub trait TurnEndPorts: Send + Sync {
    fn describe_turn_end(&self, end: &Value) -> String;
    fn consumes_attempt(&self, end: &Value) -> bool;
    fn should_resume(&self, end: &Value) -> bool;
    fn needs_human(&self, end: &Value) -> bool;
    /// `holdFromDeclaredReset(detail)` and, when it answers, `setProviderHold`
    /// on the board key. Returns whether a hold went up.
    fn set_board_hold_from_reset(&self, detail: Option<&str>) -> bool;
    fn is_agent_author(&self, author: Option<&str>) -> bool;
    fn comment_asks_human(&self, content: Option<&str>) -> bool;
    /// `statusEventEnters(content, status)`.
    fn status_event_enters(&self, content: &str, status: &str) -> bool;
    fn is_delivery_sheet_path(&self, path: &str) -> bool;
}

#[cfg(any(test, feature = "fake"))]
impl TurnEndPorts for crate::fake::Fake {
    fn describe_turn_end(&self, end: &Value) -> String {
        format!("Turn ended ({})", end["end"].as_str().unwrap_or(""))
    }
    fn consumes_attempt(&self, end: &Value) -> bool {
        end["cause"] != "user"
    }
    fn should_resume(&self, end: &Value) -> bool {
        end["end"] != "refusal"
    }
    fn needs_human(&self, end: &Value) -> bool {
        end["end"] == "refusal"
    }
    fn set_board_hold_from_reset(&self, _detail: Option<&str>) -> bool {
        false
    }
    fn is_agent_author(&self, author: Option<&str>) -> bool {
        author == Some("agent")
    }
    fn comment_asks_human(&self, content: Option<&str>) -> bool {
        content.is_some_and(|c| c.contains('?'))
    }
    fn status_event_enters(&self, content: &str, status: &str) -> bool {
        content.contains(&format!("→{status}"))
    }
    fn is_delivery_sheet_path(&self, path: &str) -> bool {
        path.ends_with(".svg")
    }
}
