//! What the engine tells the board's windows about a card.

use std::time::Duration;

use serde_json::{json, Value};

use crate::fake::{with_engine, Fake};

fn told(fake: &Fake, kind: &str) -> Vec<Value> {
    fake.state().broadcasts.iter().filter(|f| f["type"] == kind).cloned().collect()
}

/// A card whose attempts are spent, its turn just ended badly.
fn spent(fake: &Fake, id: &str) {
    fake.add_card(id, "p", json!({ "status": "in_progress", "assignedTopicId": "abcdefgh-1", "dispatchState": "working", "dispatchAttempts": 99 }));
}

#[test]
fn a_spent_card_is_parked_with_nothing_and_goes_to_review_with_something() {
    with_engine(Fake::new(), |engine, fake| async move {
        spent(&fake, "empty");
        engine.on_turn_end("empty", Some(5), Some(json!({ "end": "max_tokens" })), false);
        tokio::time::sleep(Duration::from_millis(200)).await;
        let parked = told(&fake, "task:parked");
        assert_eq!((parked.len(), parked[0]["taskId"].as_str()), (1, Some("empty")), "{parked:?}");
        assert!(told(&fake, "task:review-ready").is_empty());

        spent(&fake, "worked");
        fake.state().comments.insert("worked".into(), vec![json!({ "author": "agent", "kind": "comment", "content": "Half done.", "createdAt": "2999-01-01T00:00:00.000Z" })]);
        engine.on_turn_end("worked", Some(5), Some(json!({ "end": "max_tokens" })), false);
        tokio::time::sleep(Duration::from_millis(200)).await;
        let ready = told(&fake, "task:review-ready");
        assert_eq!((ready.len(), ready[0]["taskId"].as_str()), (1, Some("worked")), "{ready:?}");
    });
}

#[test]
fn a_card_nobody_owns_is_said_to_the_board() {
    with_engine(Fake::new(), |engine, fake| async move {
        fake.state().script = json!({ "unowned": [{ "id": "c", "projectId": "p", "text": "Old", "status": "backlog", "updatedAt": "2026-01-01T00:00:00.000Z" }] });
        engine.reconcile(false).await;
        let said = told(&fake, "task:unowned");
        assert_eq!((said.len(), said[0]["taskId"].as_str(), said[0]["taskTitle"].as_str()), (1, Some("c"), Some("Old")), "{said:?}");
        assert!(said[0]["waitedMinutes"].as_i64().is_some_and(|m| m > 0));
    });
}
