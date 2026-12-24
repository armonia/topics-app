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

/// A scripted row of the real functions, keyed by the end (`end|cause|detail`).
#[cfg(any(test, feature = "fake"))]
fn scripted(fake: &crate::fake::Fake, end: &Value) -> Option<Value> {
    let part = |key: &str| end.get(key).and_then(Value::as_str).unwrap_or("");
    let key = format!("{}|{}|{}", part("end"), part("cause"), part("detail"));
    fake.script("ends").get(key).cloned()
}

#[cfg(any(test, feature = "fake"))]
impl TurnEndPorts for crate::fake::Fake {
    fn describe_turn_end(&self, end: &Value) -> String {
        if let Some(text) = scripted(self, end).and_then(|r| r["describe"].as_str().map(str::to_string)) {
            return text;
        }
        format!("Turn ended ({})", end["end"].as_str().unwrap_or(""))
    }
    fn consumes_attempt(&self, end: &Value) -> bool {
        scripted(self, end).and_then(|r| r["consumes"].as_bool()).unwrap_or(end["cause"] != "user")
    }
    fn should_resume(&self, end: &Value) -> bool {
        scripted(self, end).and_then(|r| r["resume"].as_bool()).unwrap_or(end["end"] != "refusal")
    }
    fn needs_human(&self, end: &Value) -> bool {
        scripted(self, end).and_then(|r| r["human"].as_bool()).unwrap_or(end["end"] == "refusal")
    }
    fn set_board_hold_from_reset(&self, detail: Option<&str>) -> bool {
        let hold = detail.and_then(|d| self.script("resets").get(d).cloned());
        match hold {
            Some(hold) => {
                self.set_hold("claude-board", hold);
                true
            }
            None => false,
        }
    }
    fn is_agent_author(&self, author: Option<&str>) -> bool {
        author == Some("agent")
    }
    fn comment_asks_human(&self, content: Option<&str>) -> bool {
        content.is_some_and(|c| self.script("asks").get(c).and_then(Value::as_bool).unwrap_or(c.contains('?')))
    }
    fn status_event_enters(&self, content: &str, status: &str) -> bool {
        content.contains(&format!("→{status}"))
    }
    fn is_delivery_sheet_path(&self, path: &str) -> bool {
        self.script("sheets").get(path).and_then(Value::as_bool).unwrap_or(path.ends_with(".svg"))
    }
}
