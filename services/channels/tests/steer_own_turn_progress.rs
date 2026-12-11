// A turn of its own (`Steered::OwnTurn`) and the turn open in its chat's lane share one Topics chat, and the answer in
// flight is tracked per Topics chat. The turn of its own wrote its answer there: the lane turn's progress message showed
// the other message's draft, and its end took the pointer away from the lane turn.
mod steer_fake;

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use steer_fake::{Knobs, env, owner, texts, wait_for};

#[tokio::test(flavor = "multi_thread")]
async fn the_lane_turn_progress_never_shows_the_draft_of_a_turn_of_its_own() {
    let k = Knobs { own_ms: 8000, ..Default::default() };
    let release = std::sync::Arc::clone(&k.release);
    let e = env("live", k);
    owner(&e.queue, "che giacca è?");
    wait_for("the first turn on Topics", || e.took.lock().unwrap().keys.len() == 1).await;
    owner(&e.queue, "trovi un coupon?");
    wait_for("the second message runs as a turn of its own", || e.took.lock().unwrap().keys.len() == 2).await;
    let t0 = Instant::now();
    while !e.took.lock().unwrap().done[1] && t0.elapsed() < Duration::from_secs(15) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // after the turn of its own: the lane turn still shows its own progress
    tokio::time::sleep(Duration::from_secs(4)).await;
    let shown = e.shown.lock().unwrap().clone();
    release.store(true, Ordering::SeqCst);
    e.queue.idle().await;
    let out = texts(&e.db, "SELECT origin || ' | ' || text FROM outbox WHERE chat = '100@lid' ORDER BY id");
    assert!(!shown.iter().any(|s| s.contains("bozza 2")), "the first turn's progress shows the second message's draft: {shown:?} outbox {out:?}");
    assert!(shown.iter().any(|s| s.contains("bozza 1")), "the first turn shows its own progress: {shown:?}");
    std::fs::remove_dir_all(&e.dir).ok();
}
