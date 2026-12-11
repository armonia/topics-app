// A lane turn waiting on Topics behind a turn of its own (409 `stream_in_flight`) follows that turn's answer for its
// question, and the turn of its own watches the same answer: «Mando la mail a Mario?» reached the phone twice.
mod steer_fake;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use steer_fake::{env_at, fake_tb, owner, texts, wait_for};

#[tokio::test(flavor = "multi_thread")]
async fn a_question_followed_by_two_turns_reaches_the_chat_once() {
    let release = Arc::new(AtomicBool::new(false));
    let (url, keys) = fake_tb(Arc::clone(&release), 16_000, true);
    let e = env_at("asked-once", &url, Arc::default());
    owner(&e.queue, "che giacca è?");
    wait_for("the first turn on Topics", || keys.lock().unwrap().len() == 1).await;
    owner(&e.queue, "manda la mail a Mario");
    wait_for("the second message runs as a turn of its own", || keys.lock().unwrap().len() == 2).await;
    release.store(true, Ordering::SeqCst);
    wait_for("the first turn done", || texts(&e.db, "SELECT status FROM turns WHERE id = 1").first().is_some_and(|s| s == "done")).await;
    // no lane turn running: not steered, it waits behind the turn of its own and follows its answer
    owner(&e.queue, "e su temu?");
    tokio::time::sleep(Duration::from_secs(12)).await;
    let asked = texts(&e.db, "SELECT origin || ' | ' || text FROM outbox WHERE origin LIKE 'conferma:%' ORDER BY id");
    e.queue.idle().await;
    assert!(!asked.is_empty(), "nobody asked the question: {asked:?}");
    assert_eq!(asked.len(), 1, "the same question reached the chat {} times: {asked:?}", asked.len());
    std::fs::remove_dir_all(&e.dir).ok();
}
