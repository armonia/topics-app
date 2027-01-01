//! @covers GUEST-15
//!
//! The authority of a delegated card at every place it is about to work here:
//! the queue, the local launch, the resume and the reattach of a restart; and
//! what a revocation stops, with what it leaves alone.

use std::sync::{Arc, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};

use crate::fake::{with_engine, Fake};
use crate::ports::ResolvedProject;
use crate::ports_resume::FakeResume;
use crate::types::ResumeOpts;

const REVOKED: &str = "Delegated start authorization was revoked.";

async fn settle() {
    tokio::time::sleep(Duration::from_millis(100)).await;
}

fn turns(fake: &Fake) -> Vec<String> {
    fake.state().turns.iter().map(|t| t.0.clone()).collect()
}

/// The arguments of every recorded call of `name`.
fn calls(fake: &Fake, name: &str) -> Vec<Value> {
    fake.state().calls.iter().filter(|c| c[0] == name).map(|c| c[1].clone()).collect()
}

/// A card at work on its own chat, started by `capability` when there is one.
fn add_at_work(fake: &Fake, id: &str, topic: &str, capability: Option<&str>) {
    fake.add_card(
        id,
        "p",
        json!({ "status": "in_progress", "assignedTopicId": topic, "dispatchState": "working", "dispatchAttempts": 1, "delegatedStartCapabilityId": capability }),
    );
}

/// `gone` has no live policy, `other` one of another capability.
fn without_authority() -> Arc<Fake> {
    let fake = Fake::new();
    fake.state().script = json!({ "abortTurn": true, "delegated": { "other": { "id": "someone-else", "maxDurationMinutes": 30 } } });
    fake
}

fn assert_stopped(fake: &Fake, id: &str, reason: &str) {
    let card = fake.card(id);
    assert_eq!((&card["status"], &card["dispatchState"], &card["dispatchError"]), (&json!("backlog"), &json!("blocked"), &json!(reason)), "{id}");
}

#[test]
fn the_queue_starts_no_card_whose_authority_is_gone() {
    let fake = without_authority();
    for id in ["gone", "other"] {
        fake.add_card(id, "p", json!({ "delegatedStartCapabilityId": "cap" }));
    }
    fake.add_card("owned", "p", json!({}));
    with_engine(fake, |engine, fake| async move {
        engine.tick("p").await;
        settle().await;
        assert_eq!(turns(&fake).len(), 1, "only the owner's card starts");
        assert_eq!(fake.card("owned")["status"], "in_progress");
        for id in ["gone", "other"] {
            let card = fake.card(id);
            assert_eq!((&card["status"], &card["dispatchAttempts"], &card["dispatchError"]), (&json!("todo"), &json!(0), &json!("delegated_capability_invalid")), "{id}");
        }
    });
}

#[test]
fn a_launch_already_claimed_stops_before_its_chat_when_the_authority_is_gone() {
    let fake = without_authority();
    for id in ["gone", "other"] {
        fake.add_card(id, "p", json!({ "status": "in_progress", "dispatchState": "starting", "dispatchAttempts": 1, "delegatedStartCapabilityId": "cap" }));
    }
    with_engine(fake, |engine, fake| async move {
        for id in ["gone", "other"] {
            let settings = json!({ "useWorktree": true, "timeoutMin": 20, "idleMin": 10, "effort": "medium", "mcp": "full" });
            let project = ResolvedProject { path: "/repo".into(), project_store_id: Some("store".into()) };
            engine.launch(id, settings, project).await;
            assert_stopped(&fake, id, "Delegated start authorization is no longer valid.");
        }
        // One guard: the state of the fake is a lock.
        let state = fake.state();
        assert_eq!((state.turns.len(), state.topics_created, state.worktrees_created), (0, 0, 0));
    });
}

#[test]
fn a_resume_without_live_authority_starts_nothing_and_stops_the_card() {
    let fake = without_authority();
    add_at_work(&fake, "gone", "aaaaaaaa-topic", Some("cap"));
    add_at_work(&fake, "other", "bbbbbbbb-topic", Some("cap"));
    with_engine(fake, |engine, fake| async move {
        for id in ["gone", "other"] {
            engine.resume_in_background(id.into(), "go on".into(), ResumeOpts::default());
        }
        settle().await;
        assert!(turns(&fake).is_empty());
        for id in ["gone", "other"] {
            assert_stopped(&fake, id, REVOKED);
        }
    });
}

#[test]
fn a_restart_does_not_adopt_the_turn_of_a_revoked_card() {
    let fake = without_authority();
    add_at_work(&fake, "gone", "aaaaaaaa-topic", Some("cap"));
    add_at_work(&fake, "owned", "bbbbbbbb-topic", None);
    with_engine(fake, |engine, fake| async move {
        for id in ["gone", "owned"] {
            let engine = engine.clone();
            tokio::task::spawn_local(async move { engine.reattach_task(id).await });
        }
        settle().await;
        let adopted = fake.other::<FakeResume>().reattached.lock().unwrap_or_else(PoisonError::into_inner).clone();
        assert_eq!(adopted, ["topic:bbbbbbbb"]);
        assert_eq!(calls(&fake, "abortTurn"), [json!(["topic:aaaaaaaa", "superseded"])]);
        assert_stopped(&fake, "gone", REVOKED);
        assert_eq!(fake.card("owned")["status"], "in_progress");
    });
}

/// One queued card and two at work under `cap`: `live` has a turn of this
/// process, `idle` none. `other` runs under another capability, `owned` is the owner's.
fn fleet() -> Arc<Fake> {
    let fake = Fake::new();
    let deadline = topics_server_core::js::now_ms() + 3_600_000;
    fake.state().script = json!({
        "abortTurn": true,
        "delegatedPhase": deadline,
        "delegated": { "live": { "id": "cap", "maxDurationMinutes": 30 }, "other": { "id": "cap-2", "maxDurationMinutes": 30 } }
    });
    fake.add_card("queued", "p", json!({ "delegatedStartCapabilityId": "cap" }));
    add_at_work(&fake, "live", "aaaaaaaa-topic", Some("cap"));
    add_at_work(&fake, "idle", "bbbbbbbb-topic", Some("cap"));
    add_at_work(&fake, "other", "cccccccc-topic", Some("cap-2"));
    add_at_work(&fake, "owned", "dddddddd-topic", None);
    fake
}

#[test]
fn a_live_authority_resumes_the_same_chat_and_a_revocation_stops_only_its_own_cards() {
    with_engine(fleet(), |engine, fake| async move {
        engine.resume_in_background("live".into(), "go on".into(), ResumeOpts::default());
        settle().await;
        assert_eq!((turns(&fake), fake.state().topics_created), (vec!["topic:aaaaaaaa".to_string()], 0), "the same chat, no new one");
        assert_eq!(fake.card("live")["dispatchAttempts"], 1);
        assert_eq!(calls(&fake, "recordDelegatedPhase"), [json!({ "taskId": "live", "phase": "resume", "executionSessionId": "topic:aaaaaaaa" })]);
        let (other, owned) = (fake.card("other"), fake.card("owned"));
        fake.state().broadcasts.clear();

        assert_eq!(engine.revoke_delegated_capability("cap").await, Ok(3));
        settle().await;

        let mut aborted = calls(&fake, "abortTurn");
        aborted.sort_by_key(Value::to_string);
        assert_eq!(aborted, [json!(["topic:aaaaaaaa", "superseded"]), json!(["topic:bbbbbbbb", "superseded"])]);
        assert_stopped(&fake, "live", REVOKED);
        assert_stopped(&fake, "idle", REVOKED);
        let queued = fake.card("queued");
        assert_eq!((&queued["dispatchState"], &queued["dispatchError"]), (&Value::Null, &json!("delegated_capability_revoked")));
        assert_eq!((fake.card("other"), fake.card("owned")), (other, owned), "nobody else's card is touched");
        let told = fake.state().broadcasts.clone();
        for id in ["queued", "live", "idle"] {
            assert!(told.iter().any(|frame| frame.to_string().contains(&format!("\"id\":\"{id}\""))), "{id} was not told live: {told:?}");
        }

        // The policy left with the grant: the next round of the queue starts nothing.
        fake.state().script["delegated"]["live"] = Value::Null;
        let before = turns(&fake).len();
        engine.tick("p").await;
        settle().await;
        assert_eq!((turns(&fake).len(), fake.card("queued")["dispatchAttempts"].clone()), (before, json!(0)));
    });
}

/// DEFECT, in Bun too: the revoked card stays in the Todo column, and the next
/// round of the queue rewrites its reason to `delegated_capability_invalid`,
/// which the guest's inventory reads as "failed" instead of "cancelled".
#[test]
fn a_revoked_queued_card_stays_cancelled_after_the_next_round() {
    with_engine(fleet(), |engine, fake| async move {
        engine.revoke_delegated_capability("cap").await;
        engine.tick("p").await;
        settle().await;
        assert_eq!(fake.card("queued")["dispatchError"], "delegated_capability_revoked");
    });
}

#[test]
fn a_revocation_that_cannot_read_the_cards_says_so() {
    with_engine(fleet(), |engine, fake| async move {
        fake.state().script["list"] = json!([{ "message": "database is locked" }]);
        let said = engine.revoke_delegated_capability("cap").await.expect_err("never a count");
        assert!(said.contains("database is locked"), "{said}");
    });
}
