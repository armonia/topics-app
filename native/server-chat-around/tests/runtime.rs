//! The behaviours of the runtime helpers the Bun comparison cannot reach: timers,
//! the shared wait, the process runner, an abandoned inactivity clock.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use topics_server_chat_around::channel_recall::{ProcessRunner, RecallRunner};
use topics_server_chat_around::ports::*;
use topics_server_chat_around::quiescence::SharedWait;
use topics_server_chat_around::stall_detector::arm_stall_detector;
use topics_server_chat_around::stall_judge::{judge_stall, StallVerdict};

#[tokio::test(flavor = "multi_thread")]
async fn a_second_caller_joins_the_run_and_does_not_start_its_own() {
    let shared: Arc<SharedWait<u32>> = Arc::default();
    let started = Arc::new(AtomicUsize::new(0));
    let gate = Arc::new(tokio::sync::Notify::new());
    let ask = |now| {
        let (shared, started, gate) = (shared.clone(), started.clone(), gate.clone());
        tokio::spawn(async move {
            shared
                .join(now, || async move {
                    started.fetch_add(1, Ordering::SeqCst);
                    gate.notified().await;
                    7
                })
                .await
        })
    };
    assert_eq!(shared.in_progress(), None);
    let first = ask(10);
    while shared.in_progress().is_none() {
        tokio::task::yield_now().await;
    }
    let second = ask(20);
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!(shared.in_progress(), Some(10));
    gate.notify_one();
    assert_eq!((first.await.unwrap(), second.await.unwrap()), (Some(7), Some(7)));
    assert_eq!((started.load(Ordering::SeqCst), shared.in_progress()), (1, None));
    // The next ask starts anew; a panicking body leaves nothing registered.
    assert_eq!(shared.join(30, || async { panic!("body") }).await, None);
    assert_eq!(shared.in_progress(), None);
    assert_eq!(shared.join(40, || async { 8 }).await, Some(8));
}

#[derive(Default)]
struct Timers {
    armed: Mutex<Option<Arc<dyn DeadlineWatch>>>,
    arms: AtomicUsize,
    cleared: Arc<AtomicBool>,
}

struct Armed(Arc<AtomicBool>);
impl TurnDeadline for Armed {
    fn clear(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
    fn note_activity(&self) {}
}

impl TurnDeadlines for Timers {
    fn arm(&self, _ms: u64, watch: Arc<dyn DeadlineWatch>) -> Box<dyn TurnDeadline> {
        self.arms.fetch_add(1, Ordering::SeqCst);
        *self.armed.lock().unwrap() = Some(watch);
        Box::new(Armed(self.cleared.clone()))
    }
}

struct Watch {
    stuck: AtomicUsize,
    verdicts: Mutex<Vec<StallVerdict>>,
}

impl StallWatch for Watch {
    fn is_waiting_for_human(&self) -> bool {
        false
    }
    fn get_tail(&self) -> Option<String> {
        Some("tail".into())
    }
    fn judge(&self, _tail: String) -> Pin<Box<dyn Future<Output = StallVerdict> + Send + '_>> {
        let verdict = self.verdicts.lock().unwrap().remove(0);
        Box::pin(async move { verdict })
    }
    fn on_stuck(&self) {
        self.stuck.fetch_add(1, Ordering::SeqCst);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stuck_verdict_fires_once_and_a_cleared_watch_never() {
    let timers = Arc::new(Timers::default());
    let watch = Arc::new(Watch { stuck: AtomicUsize::new(0), verdicts: Mutex::new(vec![StallVerdict::Alive, StallVerdict::Stuck]) });
    let detector = arm_stall_detector(5, watch.clone(), timers.clone());
    let expire = || timers.armed.lock().unwrap().clone().unwrap().on_expired();
    expire();
    while timers.arms.load(Ordering::SeqCst) < 2 {
        tokio::task::yield_now().await;
    }
    expire();
    while watch.stuck.load(Ordering::SeqCst) == 0 {
        tokio::task::yield_now().await;
    }
    expire();
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!((watch.stuck.load(Ordering::SeqCst), timers.arms.load(Ordering::SeqCst)), (1, 2));
    detector.clear();
    assert!(timers.cleared.load(Ordering::SeqCst));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_judge_that_fails_reads_as_alive() {
    assert_eq!(judge_stall(|_| async { Err::<String, ()>(()) }, "t").await, StallVerdict::Alive);
    assert_eq!(judge_stall(|_| async { Ok::<_, ()>("stuck".to_string()) }, "t").await, StallVerdict::Stuck);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_bridge_command_answers_with_its_exit_code() {
    assert_eq!(ProcessRunner.run(["sh", "-c", "exit 3"].map(String::from).to_vec()).await, Ok(3));
    assert!(ProcessRunner.run(vec!["/nonexistent/bridge".into()]).await.is_err());
}

#[derive(Default)]
struct Silent {
    updates: Vec<MessageUpdate>,
    extra: Vec<String>,
}

impl GatewayHost for Silent {
    async fn forward_to_client(&mut self, _chunk: &[u8]) -> Result<(), String> {
        Ok(())
    }
    async fn close_client(&mut self) -> Result<(), String> {
        Ok(())
    }
    fn is_client_disconnected(&self) -> bool {
        false
    }
    fn write_extra(&mut self, payload: &str) {
        self.extra.push(payload.into());
    }
    fn broadcast_to_all(&mut self, _frame: serde_json::Value) {}
    fn broadcast_to_topic_subscribers(&mut self, _topic: &str, _frame: serde_json::Value) {}
    fn update_stream_content(&mut self, _key: &str, _content: &str, _thinking: &str) {}
    fn update_last_message(&mut self, _key: &str, update: MessageUpdate, _row: &str) {
        self.updates.push(update);
    }
    fn end_stream(&mut self, _key: &str) {}
    fn is_streaming(&self, _key: &str) -> bool {
        true
    }
    fn add_tool_call(&mut self, _key: &str, _call: &serde_json::Value, _row: &str) {}
    fn update_tool_call_result(&mut self, _key: &str, _id: &serde_json::Value, _result: &serde_json::Value, _row: &str) {}
    fn on_done(&mut self, _id: &str) {}
    fn on_stream_end(&mut self) {}
}

struct Never;
impl ChunkSource for Never {
    async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, String> {
        std::future::pending().await
    }
}

/// As in Bun, a minute of silence aborts and closes the row without any sentence.
#[tokio::test(start_paused = true)]
async fn a_silent_gateway_is_cut_after_a_minute() {
    use topics_server_chat_around::gateway_sse_consumer::{GatewayOptions, GatewaySseProcessor};
    let mut processor = GatewaySseProcessor::new(Silent::default(), GatewayOptions::new("sk", None, "row"));
    let (abort, aborted) = tokio::sync::watch::channel(false);
    let started = tokio::time::Instant::now();
    processor.consume_gateway(Never, abort).await;
    assert_eq!(started.elapsed().as_secs(), 60);
    assert!(*aborted.borrow());
    assert_eq!(processor.host.updates, [MessageUpdate { content: String::new(), thinking: None, end_reason: Some("error") }]);
    assert!(processor.host.extra.is_empty());
}
