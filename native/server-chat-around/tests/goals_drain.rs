//! A woken turn is read to its end; a silent stream of a free session is dropped
//! after the grace period.

use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_chat_around::ports::{PortFuture, WakeHost, WakeReply};
use topics_server_chat_around::subagent_wake::{SubagentWake, SubagentWakeHub, WakeOptions, WakeRequest};

#[derive(Default)]
struct Silent {
    now: AtomicI64,
    cancelled: AtomicUsize,
    posts: AtomicUsize,
}

impl WakeHost for Silent {
    fn post_chat(&self, _body: Value) -> PortFuture<'_, Result<Option<WakeReply>, String>> {
        self.posts.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(Some(WakeReply { status: 200, code: None, stream: Some(7) })) })
    }
    fn wait_stream(&self, _stream: u64, poll_ms: i64) -> PortFuture<'_, bool> {
        self.now.fetch_add(poll_ms, Ordering::SeqCst);
        Box::pin(async { false })
    }
    fn cancel_stream(&self, _stream: u64) {
        self.cancelled.fetch_add(1, Ordering::SeqCst);
    }
    fn is_busy(&self, _s: &str) -> bool {
        false
    }
    fn can_wake(&self, _s: &str, _a: &str) -> String {
        "wake".into()
    }
    fn child_at_work(&self, _a: &str) -> bool {
        false
    }
    fn paused_project(&self, _s: &str) -> Option<String> {
        None
    }
    fn hold_until_resumed(&self, _p: &str, _k: &str) {}
    fn write_row(&self, _r: u64) -> Result<(), String> {
        Ok(())
    }
    fn settle(&self, _r: u64) -> Result<(), String> {
        Ok(())
    }
    fn note_row_written(&self, _r: u64) -> Result<(), String> {
        Ok(())
    }
    fn exit_body(&self, _r: &Value) -> String {
        String::new()
    }
    fn result_key(&self, r: &Value) -> String {
        r["agentId"].to_string()
    }
    fn names_noted_card(&self, _s: &str, _t: &str, _a: i64, _b: i64, _n: i64) -> bool {
        false
    }
    fn wake_deadline(&self, _e: &[(i64, bool)], _u: i64, _q: i64, _m: i64) -> Option<i64> {
        None
    }
    fn calm_wake_quiet_ms(&self) -> i64 {
        0
    }
    fn calm_wake_max_ms(&self) -> i64 {
        0
    }
    fn now_ms(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
    fn sleep(&self, ms: i64) -> PortFuture<'_, ()> {
        self.now.fetch_add(ms, Ordering::SeqCst);
        Box::pin(async {})
    }
    fn log(&self, _l: &str) {}
}

#[tokio::test(flavor = "multi_thread")]
async fn requests_before_the_start_wait_and_a_silent_stream_is_cancelled() {
    let host = Arc::new(Silent::default());
    let hub = SubagentWakeHub::default();
    let request = WakeRequest { id: 1, parent_session_key: "p".into(), result: json!({ "agentId": "a", "status": "completed", "turn": 1 }), row_written: false, held: false };
    assert_eq!(hub.request(request), None);
    let (wake, parents) = hub.start(SubagentWake::new(host.clone(), WakeOptions::default()));
    assert_eq!(parents, ["p"]);
    // The worker future must be spawnable by the wiring.
    let running = wake.clone();
    tokio::spawn(async move { running.run("p").await }).await.unwrap();
    assert_eq!((host.posts.load(Ordering::SeqCst), host.cancelled.load(Ordering::SeqCst)), (1, 1));
    assert!(host.now_ms() >= 20_000);
}
