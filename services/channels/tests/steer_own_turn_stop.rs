// The owner writes «stop» while Topics runs a steered message as a turn of its own (`Steered::OwnTurn`). Topics aborts
// the one turn in flight on the chat, which is that turn, and closes it as «stopped». Read as a passing failure, the
// turn of its own was scheduled to run again («Riprendo da solo fra 5 minuti»), while the stop flag stayed on the chat
// and silenced the answer of the turn still open in its lane.
mod steer_fake;

use jarvis_channels::channel::Inbound;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use steer_fake::{Knobs, answer, deliver, env, owner, texts, wait_for};

#[tokio::test(flavor = "multi_thread")]
async fn stop_during_a_turn_of_its_own_stops_that_turn_and_leaves_the_lane_turn_answering() {
    let k = Knobs { hold_second: true, ..Default::default() };
    let release = std::sync::Arc::clone(&k.release);
    let e = env("stop", k);
    owner(&e.queue, "che giacca è?");
    wait_for("the first turn on Topics", || e.took.lock().unwrap().keys.len() == 1).await;
    owner(&e.queue, "trovi un coupon?");
    wait_for("the second message runs as a turn of its own", || texts(&e.db, "SELECT what FROM log WHERE what = 'steer_own_turn'").len() == 1).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let stop = Inbound { channel: "whatsapp".into(), account: "default".into(), chat: "100@lid".into(), user: "7".into(), chat_type: "dm", text: "stop".into(), msg_id: Some("m-stop".into()), ..Default::default() };
    e.queue.receive(&stop);
    let t0 = Instant::now();
    while texts(&e.db, "SELECT status FROM turns WHERE id = 2").first().is_some_and(|s| s == "pending") && t0.elapsed() < Duration::from_secs(15) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    release.store(true, Ordering::SeqCst);
    e.queue.idle().await;
    deliver(&e).await;

    let rows = texts(&e.db, "SELECT id || ' ' || status || ' ' || COALESCE(error, '') FROM turns ORDER BY id");
    let said = texts(&e.db, "SELECT text FROM chat_log WHERE chat = '100@lid' ORDER BY t");
    assert!(e.took.lock().unwrap().stopped[1], "the stop reached Topics: {said:?}");
    assert!(said.iter().any(|s| s.contains("Fermato")), "the stop is acknowledged: {said:?}");
    assert!(!said.iter().any(|s| s.contains("Riprendo da solo")), "after «stop» the turn of its own is scheduled to run again: said {said:?} turns {rows:?}");
    assert_eq!(rows.get(1).map(String::as_str), Some("2 done "), "the stopped turn of its own is closed: {rows:?}");
    assert!(said.contains(&answer(1)), "the turn open in the lane was not the one stopped and still answers: said {said:?} turns {rows:?}");
    std::fs::remove_dir_all(&e.dir).ok();
}
