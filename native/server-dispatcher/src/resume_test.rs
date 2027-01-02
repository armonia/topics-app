//! What a held resume costs while it waits: how many times it reads its worktree
//! and asks origin, and that an old reading never sends a card away.

use std::rc::Rc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use crate::engine::Engine;
use crate::fake::{with_engine, Fake};
use crate::ports_overflow::FakeOverflow;
use crate::ports_remote::Bridge;
use crate::ports_tick::FakeMachine;
use crate::support::{HELD_RESUME_REFRESH_MS, RESUME_SLOT_RETRY_MS};
use crate::types::ResumeOpts;

/// A card whose resume memory holds, and one node with `seats` seats.
fn held(dirty: Value, seats: u32) -> Arc<Fake> {
    let fake = Fake::new();
    let machine = fake.other::<FakeMachine>();
    let mut readings = machine.readings();
    readings.floor = Some(json!({ "reason": "Memoria quasi finita", "kind": "memory", "memoryFirstCardExempt": false })); // allow-italian: fixture
    readings.node = Some(Arc::new(Bridge::new(|name, _| match name {
        "local_machine_id" => json!({ "ok": "mac" }),
        "base_url_of" => json!({ "ok": "http://node" }),
        "origin_url_of" => json!({ "ok": "git@github.com:o/r.git" }),
        "ensure_branch_on_origin" => json!({ "ok": { "ok": true } }),
        _ => json!({ "ok": Value::Null }),
    })));
    readings.machines = Some(vec![json!({ "id": "pc", "name": "PC", "kind": "node", "online": true, "slots": seats })]);
    drop(readings);
    fake.other::<FakeOverflow>().knobs().eligible = true;
    fake.state().script = json!({ "liveWorktree": { "a": { "dirty": dirty, "branch": "topics/a" } } });
    fake.add_card("a", "p", json!({ "status": "in_progress", "assignedTopicId": "topic-a" }));
    fake
}

/// Every reading of the worktree is four `git` processes in the real host.
fn readings_of_the_worktree(fake: &Fake) -> usize {
    fake.state().calls.iter().filter(|c| c[0] == "liveWorktree").count()
}

/// The card's own retry, every five seconds, for `seconds` of its clock.
async fn retry_for(engine: &Rc<Engine>, fake: &Fake, seconds: i64) {
    for _ in 0..seconds * 1000 / RESUME_SLOT_RETRY_MS {
        engine.resume("a", "", ResumeOpts { continuation: true, ..Default::default() }).await;
        // The origin and the branch are looked up in tasks of their own.
        tokio::time::sleep(Duration::from_millis(5)).await;
        fake.advance(RESUME_SLOT_RETRY_MS);
    }
}

/// Past the release window, where a held resume starts to look elsewhere.
async fn wait_for_the_release(engine: &Rc<Engine>, fake: &Fake) {
    retry_for(engine, fake, 5).await;
    assert_eq!(readings_of_the_worktree(fake), 0, "inside the window nothing is read");
    fake.advance(10 * 60_000);
}

#[test]
fn a_held_card_with_unsaved_work_reads_its_worktree_once_a_minute() {
    for dirty in [json!(true), Value::Null] {
        with_engine(held(dirty, 1), |engine, fake| async move {
            wait_for_the_release(&engine, &fake).await;
            retry_for(&engine, &fake, 60).await;
            assert_eq!(readings_of_the_worktree(&fake), 1, "twelve retries in one minute");
            retry_for(&engine, &fake, 60).await;
            assert_eq!(readings_of_the_worktree(&fake), 2);
            assert!(fake.card("a")["machineId"].is_null());
        });
    }
}

#[test]
fn a_clean_card_with_no_seat_elsewhere_reads_its_worktree_once_a_minute() {
    with_engine(held(json!(false), 0), |engine, fake| async move {
        wait_for_the_release(&engine, &fake).await;
        retry_for(&engine, &fake, 60).await;
        assert_eq!(readings_of_the_worktree(&fake), 1, "twelve retries in one minute");
        assert!(fake.card("a")["machineId"].is_null());
    });
}

#[test]
fn a_held_resume_asks_origin_for_its_branch_once_a_minute_across_the_ticks() {
    let asked = Arc::new(AtomicUsize::new(0));
    let fake = held(json!(false), 0);
    let count = asked.clone();
    fake.other::<FakeMachine>().readings().node = Some(Arc::new(Bridge::new(move |name, _| match name {
        "local_machine_id" => json!({ "ok": "mac" }),
        "base_url_of" => json!({ "ok": "http://node" }),
        "origin_url_of" => json!({ "ok": "git@github.com:o/r.git" }),
        "ensure_branch_on_origin" => {
            count.fetch_add(1, Ordering::SeqCst);
            json!({ "ok": { "ok": true } })
        }
        _ => json!({ "ok": Value::Null }),
    })));
    with_engine(fake, |engine, fake| async move {
        wait_for_the_release(&engine, &fake).await;
        for round in 1..=6 {
            retry_for(&engine, &fake, 10).await;
            engine.prune_overflow_clocks("p", round);
        }
    });
    assert_eq!(asked.load(Ordering::SeqCst), 1, "six ticks in one minute");
}

#[test]
fn a_seat_that_frees_is_taken_at_the_next_retry_after_a_new_reading() {
    with_engine(held(json!(false), 0), |engine, fake| async move {
        wait_for_the_release(&engine, &fake).await;
        retry_for(&engine, &fake, 15).await;
        assert_eq!(readings_of_the_worktree(&fake), 1);
        // Somebody writes in the folder, then the seat frees: the old reading must not send the card away.
        fake.state().script["liveWorktree"]["a"]["dirty"] = json!(true);
        fake.other::<FakeMachine>().readings().machines = Some(vec![json!({ "id": "pc", "name": "PC", "kind": "node", "online": true, "slots": 1 })]);
        retry_for(&engine, &fake, 5).await;
        assert_eq!(readings_of_the_worktree(&fake), 2);
        assert!(fake.card("a")["machineId"].is_null(), "dirty work keeps it here");

        fake.state().script["liveWorktree"]["a"]["dirty"] = json!(false);
        fake.advance(HELD_RESUME_REFRESH_MS);
        // The branch is looked for on origin again first.
        retry_for(&engine, &fake, 10).await;
        assert_eq!(fake.card("a")["machineId"], "pc");
    });
}
