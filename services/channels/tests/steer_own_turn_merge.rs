// The lane never merges into its turn a message Topics already runs as a turn of its own (`absorb_queued`). The second
// message is not taken by its steer and waits in its lane; the third runs on Topics as a turn of its own, still in
// flight when the first turn ends. The lane then runs the second message: merged with the third, the third would be
// asked twice, once on its own and once inside the second.
mod steer_fake;

use std::sync::atomic::Ordering;
use steer_fake::{Knobs, answer, deliver, env, owner, texts, wait_for};

#[tokio::test(flavor = "multi_thread")]
async fn a_message_running_as_a_turn_of_its_own_is_not_merged_into_the_lane_turn() {
    let k = Knobs { refuse_first_steer: true, own_ms: 6000, ..Default::default() };
    let release = std::sync::Arc::clone(&k.release);
    let e = env("merge", k);
    owner(&e.queue, "che giacca è?");
    wait_for("the first turn on Topics", || e.took.lock().unwrap().keys.len() == 1).await;
    owner(&e.queue, "trovi un coupon?");
    wait_for("the second message's steer is not taken", || e.took.lock().unwrap().refused == 1).await;
    owner(&e.queue, "e su temu?");
    wait_for("the third message runs as a turn of its own", || texts(&e.db, "SELECT what FROM log WHERE what = 'steer_own_turn'").len() == 1).await;
    // the first turn ends while the turn of its own is still in flight on Topics
    release.store(true, Ordering::SeqCst);
    e.queue.idle().await;
    deliver(&e).await;

    let bodies = e.took.lock().unwrap().bodies.clone();
    let rows = texts(&e.db, "SELECT id || ' ' || status || ' ' || COALESCE(error, '') FROM turns ORDER BY id");
    let said = texts(&e.db, "SELECT text FROM chat_log WHERE chat = '100@lid' ORDER BY t");
    assert!(!bodies.iter().any(|b| b.contains("trovi un coupon?") && b.contains("e su temu?")), "the message running as a turn of its own was merged into the lane turn and asked again: asked {bodies:?} turns {rows:?}");
    assert_eq!(bodies.len(), 3, "three messages, three turns on Topics: {bodies:?}");
    for n in 1..=3 {
        assert_eq!(said.iter().filter(|s| **s == answer(n)).count(), 1, "answer {n} once: said {said:?} turns {rows:?}");
    }
    std::fs::remove_dir_all(&e.dir).ok();
}
