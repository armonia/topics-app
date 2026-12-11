// A turn of its own (`Steered::OwnTurn`) that stops on a question waiting for a click («Mando la mail a Mario?»). The
// turn of its own did not watch its answer, and kept it out of the chat's live slot: the question never reached the
// phone, and the turn waited for the click until its ceiling.
mod steer_fake;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use steer_fake::{env_at, fake_tb, owner, texts, wait_for};

#[tokio::test(flavor = "multi_thread")]
async fn a_question_of_a_turn_of_its_own_reaches_the_chat() {
    let release = Arc::new(AtomicBool::new(false));
    let (url, keys) = fake_tb(Arc::clone(&release), 14_000, true);
    let e = env_at("confirm", &url, Arc::default());
    owner(&e.queue, "che giacca è?");
    wait_for("the first turn on Topics", || keys.lock().unwrap().len() == 1).await;
    owner(&e.queue, "manda la mail a Mario");
    wait_for("the second message runs as a turn of its own", || keys.lock().unwrap().len() == 2).await;
    let asked = || texts(&e.db, "SELECT origin || ' | ' || text FROM outbox WHERE origin LIKE 'conferma:%'");
    let t0 = Instant::now();
    while asked().is_empty() && t0.elapsed() < Duration::from_secs(12) {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let got = asked();
    release.store(true, Ordering::SeqCst);
    e.queue.idle().await;
    let out = texts(&e.db, "SELECT origin || ' | ' || text FROM outbox WHERE chat = '100@lid' ORDER BY id");
    assert!(got.iter().any(|q| q.starts_with("conferma:2 ") && q.contains("Mando la mail a Mario?")), "the question of the turn of its own never reached the chat: {got:?} outbox {out:?}");
    std::fs::remove_dir_all(&e.dir).ok();
}
