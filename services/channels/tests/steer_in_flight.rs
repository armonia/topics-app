// A steer still waiting for Topics' answer when its chat's lane moves on. Topics is slow to answer 200 (it sets up a
// turn of its own): the lane reached the steered row first and merged the next message into it under a new key. The two
// turns of their own then ran on Topics unread and the merged pair was asked again: four Topics turns for three messages.
mod steer_fake;

use std::sync::atomic::Ordering;
use std::time::Duration;
use steer_fake::{Knobs, answer, deliver, env, owner, texts, wait_for};

#[tokio::test(flavor = "multi_thread")]
async fn the_lane_does_not_run_or_merge_a_message_whose_steer_is_in_flight() {
    let k = Knobs { steer_delay_ms: 1500, ..Default::default() };
    let release = std::sync::Arc::clone(&k.release);
    let e = env("race", k);
    owner(&e.queue, "che giacca è?");
    wait_for("the first turn on Topics", || e.took.lock().unwrap().keys.len() == 1).await;
    owner(&e.queue, "trovi un coupon?");
    owner(&e.queue, "e su temu?");
    // the turn before ends right after: its lane moves on while the two steers wait for their 200
    tokio::time::sleep(Duration::from_millis(100)).await;
    release.store(true, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(8)).await;
    e.queue.idle().await;
    deliver(&e).await;

    let (keys, bodies) = {
        let t = e.took.lock().unwrap();
        (t.keys.len(), t.bodies.clone())
    };
    let rows = texts(&e.db, "SELECT id || ' ' || status || ' ' || COALESCE(error, '') FROM turns ORDER BY id");
    let said = texts(&e.db, "SELECT text FROM chat_log WHERE chat = '100@lid' ORDER BY t");
    assert_eq!(keys, 3, "three messages, three turns on Topics (more = a message asked twice): turns {rows:?} said {said:?} asked {bodies:?}");
    assert!(!bodies.iter().any(|b| b.contains("trovi un coupon?") && b.contains("e su temu?")), "a steered message merged with the next: {bodies:?}");
    for n in 1..=3 {
        assert_eq!(said.iter().filter(|s| **s == answer(n)).count(), 1, "answer {n} once: said {said:?} turns {rows:?}");
    }
    std::fs::remove_dir_all(&e.dir).ok();
}
