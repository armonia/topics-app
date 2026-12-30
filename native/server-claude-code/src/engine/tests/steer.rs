//! Who reads a message steered in while the turn ends.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use topics_server_chat::api::{SteerItem, SteerSink, TurnSteer};

use super::harness::*;

/// The chat route's side, stopped inside `written` until told to go on.
#[derive(Default)]
struct Sink {
    writing: AtomicBool,
    go: AtomicBool,
    returned: AtomicBool,
}

impl SteerSink for Sink {
    fn taken(&self, _: &str, _: &SteerItem) -> Result<(), String> {
        Ok(())
    }
    fn returned(&self, _: &str, _: &SteerItem) -> Result<(), String> {
        self.returned.store(true, Ordering::SeqCst);
        Ok(())
    }
    fn written(&self, _: &str, _: &SteerItem, _: &str) {
        self.writing.store(true, Ordering::SeqCst);
        while !self.go.load(Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }
}

/// `CHAT-QUEUE-08`: the line still reaches the CLI, so the chat must not send the
/// message again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_that_ends_while_a_message_is_being_written_does_not_give_it_back() {
    let h = H::new();
    let steer = TurnSteer::default();
    let sink = Arc::new(Sink::default());
    steer.set_sink(Some(sink.clone()));
    *lock(&h.host.steer) = Some(steer.clone());
    h.stub("t");
    let t = Tape::new();
    let send = h.send("t", "go", &t);
    h.wrote("t", 1).await;

    let offering = std::thread::spawn(move || steer.offer("t", "one more thing", json!({})));
    until("the message being written", || sink.writing.load(Ordering::SeqCst)).await;
    h.broker.line("t", &result("done"));
    // The end of the turn asks the CLI for the message back, or hands it to the chat.
    until("the end of the turn", || sink.returned.load(Ordering::SeqCst) || h.broker.written("t").iter().any(|l| l.contains("cancel_async_message"))).await;
    sink.go.store(true, Ordering::SeqCst);
    assert!(offering.join().expect("the offer").is_some());
    send.await.expect("the send");

    assert!(!sink.returned.load(Ordering::SeqCst), "the chat would send it again");
    assert_eq!(h.broker.written("t").iter().filter(|l| l.contains("one more thing")).count(), 1);
}
