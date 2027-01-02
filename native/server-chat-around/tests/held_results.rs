//! The result of a child that closed its turn waiting for something of its own wakes nobody by itself, and is not
//! lost: it goes with the next turn of its parent, with the child's own delivery, or when its time is over.

use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, Weak};

use serde_json::{json, Value};
use topics_server_chat_around::ports::{PortFuture, WakeHost, WakeReply};
use topics_server_chat_around::subagent_wake::{SubagentWake, WakeOptions, WakeRequest, HELD_RESULT_MS};

/// A clock that only the worker's own waits move, and a parent that is always free.
#[derive(Default)]
struct World {
    now: AtomicI64,
    /// The child still waits, or works on.
    child_at_work: AtomicBool,
    /// What happens at this instant: the child reports again, or is over.
    later: Mutex<Option<(i64, Event)>>,
    wake: Mutex<Weak<SubagentWake>>,
    /// When the parent was woken, with how many results.
    posts: Mutex<Vec<(i64, usize)>>,
    rows: Mutex<Vec<u64>>,
    settled: Mutex<Vec<u64>>,
}

#[derive(Clone)]
enum Event {
    Reports(WakeRequest),
    IsOver,
}

impl WakeHost for World {
    fn post_chat(&self, body: Value) -> PortFuture<'_, Result<Option<WakeReply>, String>> {
        let results = body["subagentResults"].as_array().map_or(0, Vec::len);
        self.posts.lock().unwrap().push((self.now_ms(), results));
        Box::pin(async { Ok(Some(WakeReply { status: 200, code: None, stream: None })) })
    }
    fn wait_stream(&self, _: u64, _: i64) -> PortFuture<'_, bool> {
        Box::pin(async { true })
    }
    fn cancel_stream(&self, _: u64) {}
    fn is_busy(&self, _: &str) -> bool {
        false
    }
    fn can_wake(&self, _: &str, _: &str) -> String {
        "wake".into()
    }
    fn child_at_work(&self, _: &str) -> bool {
        self.child_at_work.load(Ordering::SeqCst)
    }
    fn paused_project(&self, _: &str) -> Option<String> {
        None
    }
    fn hold_until_resumed(&self, _: &str, _: &str) {}
    fn write_row(&self, request: u64) -> Result<(), String> {
        self.rows.lock().unwrap().push(request);
        Ok(())
    }
    fn settle(&self, request: u64) -> Result<(), String> {
        self.settled.lock().unwrap().push(request);
        Ok(())
    }
    fn note_row_written(&self, _: u64) -> Result<(), String> {
        Ok(())
    }
    fn exit_body(&self, result: &Value) -> String {
        result["text"].as_str().unwrap_or_default().into()
    }
    fn result_key(&self, result: &Value) -> String {
        format!("{}:{}", result["agentId"], result["turn"])
    }
    fn names_noted_card(&self, _: &str, _: &str, _: i64, _: i64, _: i64) -> bool {
        false
    }
    fn wake_deadline(&self, entries: &[(i64, bool)], _: i64, quiet_ms: i64, _: i64) -> Option<i64> {
        entries.iter().map(|(at, _)| at + quiet_ms).max()
    }
    fn calm_wake_quiet_ms(&self) -> i64 {
        2_000
    }
    fn calm_wake_max_ms(&self) -> i64 {
        10_000
    }
    fn now_ms(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
    fn sleep(&self, ms: i64) -> PortFuture<'_, ()> {
        let now = self.now.fetch_add(ms, Ordering::SeqCst) + ms;
        let due = {
            let mut later = self.later.lock().unwrap();
            let due = later.as_ref().is_some_and(|(at, _)| *at <= now);
            if due { later.take() } else { None }
        };
        match due {
            Some((_, Event::Reports(request))) => {
                let wake = self.wake.lock().unwrap().upgrade().expect("the wake");
                // Its worker is the one that sleeps here.
                assert_eq!(wake.request(request), None);
                self.child_at_work.store(false, Ordering::SeqCst);
            }
            Some((_, Event::IsOver)) => self.child_at_work.store(false, Ordering::SeqCst),
            None => {}
        }
        Box::pin(async {})
    }
    fn log(&self, _: &str) {}
}

fn result(id: u64, turn: u64, status: &str, held: bool) -> WakeRequest {
    let result = json!({ "agentId": "a", "name": "a", "status": status, "turn": turn, "text": format!("words of turn {turn}.") });
    WakeRequest { id, parent_session_key: "p".into(), result, row_written: false, held }
}

fn world(later: Option<(i64, Event)>) -> (Arc<World>, Arc<SubagentWake>) {
    let host = Arc::new(World { child_at_work: AtomicBool::new(true), later: Mutex::new(later), ..World::default() });
    let wake = Arc::new(SubagentWake::new(host.clone(), WakeOptions::default()));
    *host.wake.lock().unwrap() = Arc::downgrade(&wake);
    (host, wake)
}

/// @covers SUBAGENT-45
#[tokio::test]
async fn a_result_kept_back_goes_alone_when_its_time_is_over() {
    let (host, wake) = world(None);
    assert_eq!(wake.request(result(1, 1, "completed", true)).as_deref(), Some("p"));
    wake.run("p").await;
    let posts = host.posts.lock().unwrap().clone();
    assert_eq!(posts.len(), 1, "{posts:?}");
    assert!((HELD_RESULT_MS..HELD_RESULT_MS + 10_000).contains(&posts[0].0), "{posts:?}");
    assert_eq!(*host.settled.lock().unwrap(), [1]);
}

/// @covers SUBAGENT-45
#[tokio::test]
async fn the_childs_own_delivery_brings_what_it_said_before() {
    let (host, wake) = world(Some((60_000, Event::Reports(result(2, 2, "completed", false)))));
    wake.request(result(1, 1, "completed", true));
    wake.run("p").await;
    let posts = host.posts.lock().unwrap().clone();
    assert!(matches!(posts[..], [(60_000..=80_000, 2)]), "one wake, both results: {posts:?}");
    assert_eq!(*host.settled.lock().unwrap(), [1, 2]);

    // Over without another word: what it said is all there is.
    let (host, wake) = world(Some((60_000, Event::IsOver)));
    wake.request(result(1, 1, "completed", true));
    wake.run("p").await;
    let posts = host.posts.lock().unwrap().clone();
    assert!(matches!(posts[..], [(60_000..=80_000, 1)]), "{posts:?}");
}

/// @covers SUBAGENT-45
#[tokio::test]
async fn a_turn_the_parent_opens_for_another_reason_takes_it_along_once() {
    let (host, wake) = world(None);
    wake.request(result(1, 1, "completed", true));
    let carried = wake.carry("p").expect("the result kept back");
    assert!(carried.text.contains("words of turn 1.") && carried.text.contains("<subagent-result agent=\"a\""), "{}", carried.text);
    assert_eq!(*host.rows.lock().unwrap(), [1], "its card is in the chat");
    assert!(host.settled.lock().unwrap().is_empty(), "the durable copy stays until the model speaks");
    assert_eq!(wake.carry("p"), None);
    wake.carried_heard(carried.id);
    wake.run("p").await;
    assert_eq!((host.posts.lock().unwrap().len(), host.settled.lock().unwrap().clone()), (0, vec![1]), "no wake of its own after");

    // That turn never reached its model: the result is owed again, and wakes on its own in the end.
    let (host, wake) = world(None);
    wake.request(result(1, 1, "completed", true));
    wake.run("nobody").await;
    let carried = wake.carry("p").expect("held");
    wake.carried_lost(carried.id);
    wake.run("p").await;
    assert_eq!(host.posts.lock().unwrap().len(), 1);
    assert_eq!(*host.rows.lock().unwrap(), [1], "one card, not two");
}

/// @covers SUBAGENT-45
#[tokio::test]
async fn a_failure_a_stop_and_a_child_that_waits_for_nothing_wake_as_before() {
    for (status, held) in [("failed", true), ("stopped", true), ("completed", false)] {
        let (host, wake) = world(None);
        wake.request(result(1, 1, status, held));
        wake.run("p").await;
        let posts = host.posts.lock().unwrap().clone();
        assert!(matches!(posts[..], [(0..=10_000, 1)]), "{status}, held {held}: {posts:?}");
    }
}
