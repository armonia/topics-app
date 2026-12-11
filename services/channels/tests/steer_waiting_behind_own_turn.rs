// A lane turn that waits on Topics behind a turn of its own: Topics answers its message 409 `stream_in_flight` with the
// answer in flight, which is the other turn's. The lane turn tracked that answer as its own, so its progress showed the
// other message's draft.
mod steer_fake;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use steer_fake::{env_at, fake_tb, owner, texts, wait_for};

#[tokio::test(flavor = "multi_thread")]
async fn a_lane_turn_waiting_behind_a_turn_of_its_own_never_shows_its_draft() {
    let release = Arc::new(AtomicBool::new(false));
    let (url, keys) = fake_tb(Arc::clone(&release), 12_000, false);
    let e = env_at("behind", &url, Arc::default());
    owner(&e.queue, "che giacca è?");
    wait_for("the first turn on Topics", || keys.lock().unwrap().len() == 1).await;
    owner(&e.queue, "trovi un coupon?");
    wait_for("the second message runs as a turn of its own", || keys.lock().unwrap().len() == 2).await;
    release.store(true, Ordering::SeqCst);
    wait_for("the first turn done", || texts(&e.db, "SELECT status FROM turns WHERE id = 1").first().is_some_and(|s| s == "done")).await;
    // no lane turn running: not steered, it waits behind the turn of its own on Topics
    owner(&e.queue, "e su temu?");
    tokio::time::sleep(Duration::from_secs(8)).await;
    let shown = e.shown.lock().unwrap().clone();
    e.queue.idle().await;
    let out = texts(&e.db, "SELECT origin || ' | ' || text FROM outbox WHERE chat = '100@lid' ORDER BY id");
    assert!(!shown.iter().any(|s| s.contains("bozza 2")), "the third message's progress shows the draft of the turn of its own: {shown:?} outbox {out:?}");
    std::fs::remove_dir_all(&e.dir).ok();
}
