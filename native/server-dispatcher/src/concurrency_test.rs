//! Many threads ask for the same cards at once: exactly one agent starts per card.

use std::sync::{Arc, Barrier};
use std::time::{Duration, Instant};

use serde_json::json;

use crate::api::{Dispatch, Resume};
use crate::engine::Handle;
use crate::fake::Fake;

const THREADS: usize = 8;
const ROUNDS: usize = 20;

fn hammer(handle: &Handle, cards: &[&str]) {
    let barrier = Arc::new(Barrier::new(THREADS));
    let threads: Vec<_> = (0..THREADS)
        .map(|n| {
            let (handle, barrier) = (handle.clone(), barrier.clone());
            let cards: Vec<String> = cards.iter().map(|c| c.to_string()).collect();
            std::thread::spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
                barrier.wait();
                runtime.block_on(async {
                    for round in 0..ROUNDS {
                        let card = &cards[(n + round) % cards.len()];
                        match (n + round) % 3 {
                            0 => handle.tick("p").await,
                            1 => handle.resume(card, "go on", Resume::default()).await,
                            _ => {
                                handle.start_anyway("p", card).await;
                            }
                        }
                    }
                });
            })
        })
        .collect();
    for thread in threads {
        thread.join().expect("a caller panicked");
    }
}

#[test]
fn one_agent_per_card_under_simultaneous_requests() {
    let fake = Fake::new();
    let cards = ["c1", "c2", "c3"];
    for id in cards {
        fake.add_card(id, "p", json!({}));
    }
    let handle = Handle::spawn(fake.clone()).expect("engine thread");
    hammer(&handle, &cards);
    // A pass may leave cards for the next one: tick until all have started.
    let deadline = Instant::now() + Duration::from_secs(5);
    while fake.state().turns.len() < cards.len() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(250));
        hammer(&handle, &cards);
    }
    // And once more with every card at work: nothing may start again.
    hammer(&handle, &cards);
    let state = fake.state();
    let mut sessions: Vec<&str> = state.turns.iter().map(|(key, _)| key.as_str()).collect();
    sessions.sort_unstable();
    sessions.dedup();
    assert_eq!(state.turns.len(), cards.len(), "turns started: {:?}", state.turns.iter().map(|t| &t.0).collect::<Vec<_>>());
    assert_eq!(sessions.len(), cards.len());
    assert_eq!(state.topics_created, cards.len() as u64);
    assert!(cards.iter().all(|id| state.cards[*id]["dispatchAttempts"] == 1));
    drop(state);
    assert_eq!(handle.busy_ids().len(), cards.len());
}

/// One reconcile over a card in progress that no turn works.
fn reconciled(gated: bool) -> (serde_json::Value, usize) {
    let fake = Fake::new();
    fake.add_card("c1", "p", json!({ "status": "in_progress", "assignedTopicId": "chat", "dispatchState": "running", "dispatchAttempts": 1 }));
    *fake.other::<crate::fake::FakeRules>().0.lock().expect("rules") = Some(Arc::new(move |name: &str, _| (name == "deliveryInFlight").then(|| json!(gated))));
    let handle = Handle::spawn(fake.clone()).expect("engine thread");
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
    runtime.block_on(async {
        handle.reconcile(false).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
    });
    let card = fake.card("c1");
    let turns = fake.state().turns.len();
    let acted = turns + fake.state().comments.values().map(Vec::len).sum::<usize>();
    (card, acted)
}

#[test]
fn a_card_whose_delivery_is_being_gated_is_not_an_orphan() {
    let (card, acted) = reconciled(true);
    assert_eq!((card["status"].as_str(), card["dispatchState"].as_str(), acted), (Some("in_progress"), Some("running"), 0), "{card}");
    // The same card with no delivery on its way is taken back.
    let (card, acted) = reconciled(false);
    assert!(acted > 0 || card["dispatchState"] != "running", "{card}");
}

/// Both async threads ask while the engine has a card in hand: the rest of the server
/// goes on, and the list of a silent runtime says who is waiting.
///
/// @covers RUSTSRV-10
#[test]
fn who_waits_for_a_busy_engine_is_listed_and_does_not_stop_the_runtime() {
    use std::sync::mpsc;
    const FROM: u32 = line!();
    const SOON: Duration = Duration::from_secs(20);
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().expect("runtime");
    let handle = Handle::spawn(Fake::new()).expect("engine thread");
    let (told, heard) = mpsc::channel();
    let (go_on, wait) = mpsc::channel::<()>();
    let (busy, taken) = (handle.clone(), told.clone());
    std::thread::spawn(move || {
        busy.call(move |_| {
            taken.send("taken").expect("told");
            let _ = wait.recv();
        })
    });
    assert_eq!(heard.recv_timeout(SOON), Ok("taken"));
    for _ in 0..2 {
        let (handle, told) = (handle.clone(), told.clone());
        runtime.spawn(async move {
            told.send("asked").expect("told");
            handle.call(|_| ());
            told.send("answered").expect("told");
        });
    }
    (0..2).for_each(|_| assert_eq!(heard.recv_timeout(SOON), Ok("asked")));
    let (answer, answered) = mpsc::channel();
    runtime.spawn(async move { answer.send(()) });
    let alive = answered.recv_timeout(Duration::from_secs(3)).is_ok();
    // Only what this test asked: the tests beside it in this file wait for engines too.
    let own = FROM..line!();
    let listed = || topics_server_core::open_paths().iter().filter(|(at, _)| at.file() == file!() && own.contains(&at.line())).count();
    let until = std::time::Instant::now() + SOON;
    while alive && listed() < 3 && std::time::Instant::now() < until {
        std::thread::sleep(Duration::from_millis(10));
    }
    let waiting = listed();
    // Freed from outside the runtime, so that a red run ends too.
    go_on.send(()).expect("go on");
    (0..2).for_each(|_| assert_eq!(heard.recv_timeout(SOON), Ok("answered")));
    assert!(alive, "no task ran while the engine was busy");
    assert_eq!(waiting, 3, "the one with the card in hand and the two that wait");
}

/// A brake says what it stopped and let go while the engine has a card in hand: it
/// does not wait for the engine, which hears it in the order it was said.
///
/// @covers RUSTSRV-10
#[test]
fn a_brake_does_not_wait_for_a_busy_engine_and_is_heard_in_order() {
    let fake = Fake::new();
    fake.add_card("c1", "p", json!({ "status": "in_progress" }));
    let handle = Handle::spawn(fake.clone()).expect("engine thread");
    handle.call(|engine| {
        engine.begin_run("c1", "topic:one");
    });
    let (go_on, wait) = std::sync::mpsc::channel::<()>();
    // Gives up by itself: a brake that waits fails here instead of hanging.
    let busy = handle.run(move |_| async move { wait.recv_timeout(Duration::from_secs(5)).is_ok() });
    handle.work_frozen("c1", "swap:7");
    handle.work_thawed("c1", "swap:7");
    handle.work_frozen("c1", "cpu:7");
    let _ = go_on.send(());
    let runtime = tokio::runtime::Builder::new_current_thread().build().expect("runtime");
    assert_eq!(runtime.block_on(busy), Some(true), "the brake waited for the engine");
    handle.call(|_| ());
    let state = fake.state();
    let clock: Vec<&str> = state.calls.iter().filter_map(|c| c[0].as_str()).filter(|name| ["holdWork", "startWork"].contains(name)).collect();
    assert_eq!(clock, ["holdWork", "startWork", "holdWork"]);
}

/// Whoever cannot wait for ever asks for a while: no answer from a busy engine, the
/// true one from a free engine, and the question given up on changes nothing later.
///
/// @covers RUSTSRV-10
#[test]
fn a_question_with_a_limit_gives_up_on_a_busy_engine() {
    const SOON: Duration = Duration::from_secs(20);
    let handle = Handle::spawn(Fake::new()).expect("engine thread");
    handle.call(|engine| {
        engine.begin_run("c1", "topic:one");
    });
    let ask = |task: &str, limit| handle.in_flight_within(task, limit);
    assert_eq!((ask("c1", SOON), ask("c2", SOON)), (Some(true), Some(false)));

    let (go_on, wait) = std::sync::mpsc::channel::<()>();
    // Gives up by itself: a question that waits fails here instead of hanging.
    let busy = handle.run(move |_| async move { wait.recv_timeout(SOON).is_ok() });
    assert_eq!(ask("c1", Duration::from_millis(50)), None);
    let _ = go_on.send(());
    let runtime = tokio::runtime::Builder::new_current_thread().build().expect("runtime");
    assert_eq!(runtime.block_on(busy), Some(true), "the question waited for the engine");
    assert_eq!((ask("c1", SOON), ask("c2", SOON)), (Some(true), Some(false)));
}

/// Who holds the writer of the database may not ask the engine, which may be waiting
/// to write: refused at once in the tests, where it would only hang now and then.
///
/// @covers RUSTSRV-10
#[test]
fn a_question_from_inside_a_write_is_refused() {
    let path = std::env::temp_dir().join(format!("dispatcher-inside-a-write-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&path);
    topics_server_core::rusqlite::Connection::open(&path).unwrap().execute_batch("CREATE TABLE t (v INTEGER)").unwrap();
    let db = topics_server_core::Db::new(Some(path), ["t".to_string()]);
    let handle = Handle::spawn(Fake::new()).expect("engine thread");
    let ask = || handle.call(|_| 7);
    let asked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| db.write_blocking(|_| Ok(ask()))));
    assert!(asked.is_err(), "the question was let through");
    assert_eq!(ask(), Some(7));
}
