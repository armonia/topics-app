//! What the parity test cannot reach: timing, and a Stop on a live socket.

use std::time::{Duration, Instant};

use topics_server_native_agent::api::{AbortSignal, AgentMessage, ChatRole, Content, StopCause};
use topics_server_native_agent::engine::compaction::{compaction_thresholds, COMPACT_AT, COMPACT_TO};
use topics_server_native_agent::engine::repair::prune_dangling_tool_uses;
use topics_server_native_agent::engine::retry::{backoff_ms, sleep_unless_aborted, ApiError, RetryPolicy};

#[tokio::test]
async fn a_stop_interrupts_the_backoff_with_its_cause() {
    let signal = AbortSignal::default();
    let stopper = signal.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(20)).await;
        stopper.abort(Some(StopCause::User));
    });
    let started = Instant::now();
    let waited = sleep_unless_aborted(30_000, Some(&signal)).await;
    assert_eq!(waited, Err(ApiError::Aborted("user".into())));
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn the_default_policy_jitters_between_three_quarters_and_the_whole_wait() {
    let policy = RetryPolicy::default();
    for _ in 0..200 {
        let wait = backoff_ms(1, &policy, None);
        assert!((375..=500).contains(&wait), "{wait}");
    }
    assert_eq!(backoff_ms(1, &policy, Some(9_000)), 9_000);
}

#[test]
fn a_ceiling_only_lowers_the_thresholds() {
    assert_eq!(compaction_thresholds(200_000.0, true, Some(1e9)), (COMPACT_AT, COMPACT_TO));
    assert!(compaction_thresholds(200_000.0, true, Some(20_000.0)).0 < COMPACT_AT);
}

#[test]
fn a_history_with_nothing_dangling_is_left_alone() {
    let mut history = vec![AgentMessage { role: ChatRole::User, content: Content::Text("q".into()) }];
    let before = history.clone();
    prune_dangling_tool_uses(&mut history);
    assert_eq!(history, before);
}
