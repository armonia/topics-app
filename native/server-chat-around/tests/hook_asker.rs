//! The row of a turn a `turn-end` hook asked for says which hook it was: the
//! automatic archive of a chat reads it (CHAT-CLOSE-02).

use serde_json::json;
use topics_server_chat_around::goal_continuation::{continuation_body, Resend};
use topics_server_chat_around::user_row_marks::user_row_marks;

#[test]
fn the_hook_that_asked_travels_to_the_mark_of_the_row() {
    let asked_by = json!({ "hook": "look-back.sh", "endOfWork": true });
    let body = continuation_body(&Resend { session_key: "s".into(), text: "Look back.".into(), attempt: 1, mark: Some("hook-nudge".into()), asked_by: Some(asked_by.clone()), goal_id: None });
    assert_eq!(body["hookAsker"], asked_by);
    assert_eq!(user_row_marks(&body), Some(vec![json!({ "kind": "hook-nudge", "attempt": 1, "hook": "look-back.sh", "endOfWork": true })]));
    let other = json!({ "hookNudge": 2, "hookAsker": { "hook": "how-long.sh", "endOfWork": false } });
    assert_eq!(user_row_marks(&other), Some(vec![json!({ "kind": "hook-nudge", "attempt": 2, "hook": "how-long.sh" })]));
}
