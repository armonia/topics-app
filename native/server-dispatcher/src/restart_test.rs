//! A restart in the middle of work: the engine is dropped and built again on the
//! same store. No card is lost and none starts twice. These cross every part
//! (tick, claim, launch, admission, queue, turn end).

use std::sync::{Arc, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};

use crate::fake::{with_engine, Fake};
use crate::ports_resume::FakeResume;
use crate::support::REJECTION_RESUME_NOTE;
use crate::types::ResumeOpts;

const CARDS: [&str; 3] = ["c1", "c2", "c3"];
const TOPIC: &str = "abcdefgh-topic";
const SESSION: &str = "topic:abcdefgh";

async fn settle() {
    tokio::time::sleep(Duration::from_millis(100)).await;
}

fn turns(fake: &Fake) -> Vec<String> {
    fake.state().turns.iter().map(|t| t.0.clone()).collect()
}

fn reattached(fake: &Fake) -> Vec<String> {
    fake.other::<FakeResume>().reattached.lock().unwrap_or_else(PoisonError::into_inner).clone()
}

fn sorted(mut keys: Vec<String>) -> Vec<String> {
    keys.sort();
    keys
}

/// A card the dispatcher left `in_progress` on its own topic.
fn add_at_work(fake: &Fake, id: &str, chip: &str) {
    fake.add_card(id, "p", json!({ "status": "in_progress", "assignedTopicId": TOPIC, "dispatchState": chip, "dispatchAttempts": 1 }));
}

/// First life: three cards claimed, their turns running.
fn three_turns_running() -> (Arc<Fake>, Vec<String>) {
    let fake = Fake::new();
    for id in CARDS {
        fake.add_card(id, "p", json!({}));
    }
    with_engine(fake.clone(), |engine, fake| async move {
        for _ in 0..CARDS.len() {
            engine.tick("p").await;
            settle().await;
        }
        assert_eq!(turns(&fake).len(), CARDS.len());
    });
    let sessions = sorted(turns(&fake));
    (fake, sessions)
}

fn assert_each_card_once(fake: &Fake) {
    for id in CARDS {
        let card = fake.card(id);
        assert_eq!(card["status"], "in_progress", "{id}");
        assert_eq!(card["dispatchState"], "working", "{id}");
        assert_eq!(card["dispatchAttempts"], 1, "{id}");
    }
    assert_eq!(fake.state().topics_created, CARDS.len() as u64);
}

#[test]
fn turns_that_survived_the_restart_are_adopted_and_nothing_starts_again() {
    let (fake, sessions) = three_turns_running();
    fake.other::<FakeResume>().live_sessions.lock().unwrap_or_else(PoisonError::into_inner).extend(sessions.iter().cloned());
    with_engine(fake, |engine, fake| async move {
        engine.reconcile(true).await;
        engine.reconcile(false).await;
        engine.tick("p").await;
        settle().await;
        assert_eq!(sorted(reattached(&fake)), sessions);
        assert_eq!(turns(&fake).len(), CARDS.len(), "no turn from scratch");
        assert_each_card_once(&fake);
    });
}

#[test]
fn turns_that_died_with_the_server_resume_once_on_their_own_session() {
    let (fake, sessions) = three_turns_running();
    with_engine(fake, |engine, fake| async move {
        engine.reconcile(true).await;
        engine.reconcile(true).await;
        engine.reconcile(false).await;
        settle().await;
        assert_eq!(sorted(turns(&fake).split_off(CARDS.len())), sessions);
        assert_each_card_once(&fake);
        assert!(reattached(&fake).is_empty());
    });
}

#[test]
fn a_restart_between_claim_and_turn_loses_no_card() {
    let fake = Fake::new();
    for id in CARDS {
        fake.add_card(id, "p", json!({}));
    }
    // The engine goes away as soon as the pass returns: the launches are cut wherever they are.
    with_engine(fake.clone(), |engine, _| async move { engine.tick("p").await });
    let before = turns(&fake).len();
    with_engine(fake, |engine, fake| async move {
        for _ in 0..CARDS.len() {
            engine.reconcile(true).await;
            settle().await;
        }
        assert_eq!(turns(&fake).len() - before, CARDS.len(), "one turn per card after the restart");
        for id in CARDS {
            assert_eq!(fake.card(id)["status"], "in_progress", "{id}");
            assert_eq!(fake.card(id)["dispatchAttempts"], 1, "{id}");
        }
    });
}

#[test]
fn a_claim_with_no_session_goes_back_to_the_queue_and_starts_once() {
    let fake = Fake::new();
    fake.add_card("c1", "p", json!({ "status": "in_progress", "dispatchState": "starting", "dispatchAttempts": 1 }));
    with_engine(fake, |engine, fake| async move {
        engine.reconcile(true).await;
        settle().await;
        engine.reconcile(false).await;
        settle().await;
        assert_eq!(turns(&fake).len(), 1);
        assert_eq!(fake.state().topics_created, 1);
        assert_eq!(fake.card("c1")["dispatchAttempts"], 1);
    });
}

#[test]
fn a_resume_pending_at_the_restart_runs_once_after_it() {
    let fake = Fake::new();
    add_at_work(&fake, "c1", "working");
    with_engine(fake.clone(), |engine, fake| async move {
        engine.core.shared.borrow_mut().draining = Some("deploy".into());
        engine.resume("c1", "fix the title", ResumeOpts::default()).await;
        // The live wait is not an orphan: the poll leaves it alone.
        engine.reconcile(false).await;
        assert!(turns(&fake).is_empty());
        assert_eq!(fake.card("c1")["dispatchState"], "queued");
        assert_eq!(engine.core.slot_waits.borrow().len(), 1);
    });
    with_engine(fake, |engine, fake| async move {
        engine.reconcile(true).await;
        engine.reconcile(false).await;
        settle().await;
        assert_eq!(turns(&fake), vec![SESSION.to_string()]);
        assert_eq!(fake.state().topics_created, 0);
        assert_eq!(fake.card("c1")["status"], "in_progress");
        assert_eq!(fake.card("c1")["dispatchAttempts"], 1);
    });
}

#[test]
fn a_card_that_runs_on_another_computer_is_neither_recovered_nor_resumed_here() {
    let fake = Fake::new();
    add_at_work(&fake, "c1", "working");
    // Claimed with no session yet: on this computer it would go back to the queue.
    fake.add_card("c2", "p", json!({ "status": "in_progress", "dispatchState": "starting", "dispatchAttempts": 1 }));
    fake.state().script["farCards"] = json!(["c1", "c2"]);
    with_engine(fake, |engine, fake| async move {
        engine.reconcile(true).await;
        settle().await;
        assert!(turns(&fake).is_empty(), "the restart started it a second time");
        assert_eq!(fake.card("c1")["dispatchState"], "working");
        assert_eq!(fake.card("c2")["status"], "in_progress", "the other computer's claim was taken back");
        // Not awaited: a turn started here by mistake would hang the test instead of failing it.
        tokio::task::spawn_local(async move { engine.resume("c1", "fix the title", ResumeOpts { from_person: true, ..ResumeOpts::default() }).await });
        settle().await;
        assert!(turns(&fake).is_empty(), "a message started it here");
        assert_eq!(fake.card("c1")["status"], "in_progress");
    });
}

#[test]
fn with_dispatch_off_the_session_is_held_and_said_once() {
    let fake = Fake::new();
    add_at_work(&fake, "c1", "working");
    fake.state().board_settings["autoDispatch"] = Value::Bool(false);
    with_engine(fake, |engine, fake| async move {
        engine.reconcile(true).await;
        engine.reconcile(false).await;
        settle().await;
        assert!(turns(&fake).is_empty());
        assert_eq!(fake.card("c1")["dispatchState"], "queued");
        assert_eq!(fake.card("c1")["assignedTopicId"], TOPIC);
        assert_eq!(fake.state().comments.get("c1").map_or(0, Vec::len), 1);
        fake.state().board_settings["autoDispatch"] = Value::Bool(true);
        engine.reconcile(false).await;
        settle().await;
        assert_eq!(turns(&fake), vec![SESSION.to_string()]);
    });
}

#[test]
fn cards_a_person_moved_are_left_be_and_a_stale_queued_chip_goes_out() {
    let fake = Fake::new();
    fake.add_card("dragged", "p", json!({ "status": "in_progress", "assignedTopicId": TOPIC, "dispatchState": "needs_input" }));
    fake.add_card("parked", "p", json!({ "status": "backlog", "dispatchState": "queued" }));
    with_engine(fake, |engine, fake| async move {
        engine.reconcile(true).await;
        settle().await;
        assert!(turns(&fake).is_empty());
        assert_eq!(fake.card("dragged")["dispatchState"], "needs_input");
        assert_eq!(fake.card("parked")["dispatchState"], Value::Null);
    });
}

/// @covers PERF-ROUNDS-02
#[test]
fn a_beat_asks_for_the_stale_chips_and_not_for_the_whole_backlog() {
    let fake = Fake::new();
    fake.add_card("idle", "p", json!({ "status": "backlog" }));
    with_engine(fake, |engine, fake| async move {
        engine.reconcile(false).await;
        let asked: Vec<Value> = fake.state().listed.iter().filter(|q| q["status"] == "backlog").cloned().collect();
        assert!(!asked.is_empty() && asked.iter().all(|q| q["dispatchState"] == "queued"), "{asked:?}");
    });
}

/// @covers PERF-ROUNDS-02
#[test]
fn the_status_of_a_card_on_a_node_is_read_without_its_thread() {
    let fake = Fake::new();
    fake.add_card("c1", "p", json!({ "status": "review" }));
    with_engine(fake, |engine, fake| async move {
        fake.state().threads_read = 0;
        engine.remote_lane().bury_run("c1", &json!({ "machineId": "m", "runId": "r" }));
        let read = fake.state().threads_read;
        assert_eq!((read, &fake.card("c1")["status"]), (0, &json!("review")));
    });
}

#[test]
fn an_adopted_turn_closes_the_attempt_its_launch_opened() {
    let fake = Fake::new();
    add_at_work(&fake, "c1", "working");
    let data = fake.other::<FakeResume>();
    data.live_sessions.lock().unwrap_or_else(PoisonError::into_inner).insert(SESSION.into());
    let row = json!({ "id": "a1", "state": "running", "topicId": TOPIC });
    data.attempts.lock().unwrap_or_else(PoisonError::into_inner).insert("c1".into(), vec![row]);
    with_engine(fake, |engine, fake| async move {
        engine.reconcile(true).await;
        settle().await;
        fake.finish_turns();
        settle().await;
        let finished = fake.other::<FakeResume>().finished_attempts.lock().unwrap_or_else(PoisonError::into_inner).clone();
        assert_eq!(finished.len(), 1);
        assert_eq!((finished[0].0.as_str(), finished[0].1["state"].as_str()), ("a1", Some("delivered")));
    });
}

#[test]
fn the_nudge_and_the_envelope_say_what_to_do() {
    let envelope = crate::resume::resume_prompt("t1", " \u{a0} ", false, "CLOCK");
    assert!(envelope.starts_with("Human update on task `t1`:\n(no text, carry on with your own judgement)\n\n"));
    assert!(envelope.contains("\nCLOCK\n") && !envelope.contains(crate::resume_rules::ACCEPTANCE_BAR_RULE));
    assert!(crate::resume::continue_nudge("t1", true).starts_with("LAST TURN on `t1`"));
    assert!(crate::resume::continue_nudge("t1", false).starts_with("Your previous turn"));
}

#[test]
fn an_adopted_turn_whose_process_dies_is_buried_after_two_sweeps() {
    let fake = Fake::new();
    add_at_work(&fake, "c1", "working");
    fake.other::<FakeResume>().live_sessions.lock().unwrap_or_else(PoisonError::into_inner).insert(SESSION.into());
    with_engine(fake, |engine, fake| async move {
        engine.reconcile(true).await;
        settle().await;
        fake.other::<FakeResume>().dead_sessions.lock().unwrap_or_else(PoisonError::into_inner).insert(SESSION.into());
        fake.advance(61_000);
        engine.reconcile(false).await;
        assert!(engine.core.in_flight.borrow().contains_key("c1"), "one sweep is not a death");
        engine.reconcile(false).await;
        let notes = fake.state().comments.get("c1").cloned().unwrap_or_default();
        let dead = notes.iter().filter(|c| c["replaces"] == "La sessione dell'agent è morta").count(); // allow-italian: note on the card
        assert_eq!(dead, 1);
    });
}

#[test]
fn claimed_running_and_pending_together_each_start_once_after_the_restart() {
    let fake = Fake::new();
    fake.add_card("running", "p", json!({}));
    with_engine(fake.clone(), |engine, fake| async move {
        engine.tick("p").await;
        settle().await;
        add_at_work(&fake, "pending", "working");
        engine.core.shared.borrow_mut().draining = Some("deploy".into());
        engine.resume("pending", "one more thing", ResumeOpts::default()).await;
        fake.add_card("claimed", "p", json!({ "status": "in_progress", "dispatchState": "starting", "dispatchAttempts": 1 }));
        assert_eq!(turns(&fake).len(), 1);
    });
    let first = turns(&fake);
    with_engine(fake, |engine, fake| async move {
        engine.reconcile(true).await;
        settle().await;
        engine.reconcile(false).await;
        engine.tick("p").await;
        settle().await;
        let after = sorted(turns(&fake).split_off(first.len()));
        let mut distinct = after.clone();
        distinct.dedup();
        assert_eq!((after.len(), distinct.len()), (3, 3), "{after:?}");
        assert!(after.contains(&first[0]) && after.contains(&SESSION.to_string()));
        for id in ["running", "pending", "claimed"] {
            assert_eq!(fake.card(id)["status"], "in_progress", "{id}");
            assert_eq!(fake.card(id)["dispatchAttempts"], 1, "{id}");
        }
    });
}

#[test]
fn the_empty_run_blocks_are_read_back_at_boot() {
    let file = std::env::temp_dir().join(format!("dispatcher-empty-blocks-{}.json", std::process::id()));
    std::fs::write(&file, r#"{"c1":"no tools here"}"#).expect("test file");
    let handle = crate::engine::Handle::spawn(Fake::new()).expect("engine thread");
    handle.persist_empty_run_blocks(file.clone());
    let read = handle.call(|e| e.remote_lane().empty_run_blocks.borrow().get("c1").map(str::to_string)).flatten();
    let _ = std::fs::remove_file(file);
    assert_eq!(read.as_deref(), Some("no tools here"));
}

#[test]
fn a_card_the_chain_check_frees_is_queued_by_the_periodic_pass() {
    let fake = Fake::new();
    fake.add_card("freed", "p", json!({}));
    let card = fake.card("freed");
    *fake.other::<crate::fake::FakeRules>().0.lock().unwrap_or_else(PoisonError::into_inner) =
        Some(Arc::new(move |name, _| (name == "chainHeal").then(|| json!({ "enterTodo": [card.clone()], "changed": [] }))));
    with_engine(fake, |engine, fake| async move {
        engine.reconcile(false).await;
        assert_eq!(fake.card("freed")["dispatchState"], "queued");
    });
}

#[test]
fn the_chain_check_leaves_a_delivery_being_measured_alone() {
    let fake = Fake::new();
    let held = Arc::new(std::sync::Mutex::new(Value::Null));
    let seen = held.clone();
    *fake.other::<crate::fake::FakeRules>().0.lock().unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(move |name, args| match name {
        "chainAsks" => Some(json!(["measured", "idle"])),
        "chainBusy" => {
            *seen.lock().unwrap_or_else(PoisonError::into_inner) = args;
            None
        }
        _ => None,
    }));
    with_engine(fake, |engine, _| async move {
        engine.remote_lane().hold_as_measuring("measured");
        engine.reconcile(false).await;
    });
    assert_eq!(*held.lock().unwrap_or_else(PoisonError::into_inner), json!(["measured"]));
}

#[test]
fn a_rejected_card_waiting_for_a_seat_keeps_one_row_across_restarts() {
    let fake = Fake::new();
    fake.state().global_cap = json!({ "auto": false, "max": 1 });
    fake.other::<crate::ports_tick::FakeMachine>().readings().checks_running = Some(1);
    add_at_work(&fake, "c1", "queued");
    fake.state().cards["c1"]["pendingReopen"] = json!({ "text": "the total line is missing", "commentIds": [] });
    for _ in 0..5 {
        with_engine(fake.clone(), |engine, fake| async move {
            engine.reconcile(true).await;
            settle().await;
            assert!(turns(&fake).is_empty());
        });
    }
    let notes = fake.state().comments["c1"].iter().filter(|c| c["content"] == REJECTION_RESUME_NOTE).count();
    assert_eq!(notes, 1);
}

/// How many rows of the thread carry `words`.
fn rows_saying(fake: &Fake, id: &str, words: &str) -> usize {
    fake.state().comments[id].iter().filter(|c| c["content"].as_str().is_some_and(|text| text.contains(words))).count()
}

/// @covers THREAD-08
#[test]
fn an_open_question_keeps_one_row_across_passes_more_than_three_minutes_apart() {
    let fake = Fake::new();
    add_at_work(&fake, "c1", "working");
    fake.other::<FakeResume>().open_questions.lock().unwrap_or_else(PoisonError::into_inner).insert(SESSION.into());
    with_engine(fake.clone(), |engine, fake| async move {
        engine.reconcile(true).await;
        for _ in 0..2 {
            fake.advance(4 * 60_000);
            engine.reconcile(false).await;
        }
        settle().await;
        assert!(turns(&fake).is_empty());
    });
    assert_eq!(rows_saying(&fake, "c1", "una tua risposta"), 1);
}

/// @covers THREAD-09
#[test]
fn a_card_held_by_the_switch_keeps_one_row_across_restarts() {
    let fake = Fake::new();
    fake.state().board_settings["autoDispatch"] = json!(false);
    add_at_work(&fake, "c1", "working");
    for _ in 0..3 {
        fake.advance(35 * 60_000);
        with_engine(fake.clone(), |engine, fake| async move {
            engine.reconcile(true).await;
            settle().await;
            assert!(turns(&fake).is_empty());
        });
    }
    assert_eq!(rows_saying(&fake, "c1", "Dispatch spento"), 1);
}
