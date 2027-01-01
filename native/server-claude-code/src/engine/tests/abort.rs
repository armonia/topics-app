//! Stops, ends of the child, the queue.

use super::harness::*;
use crate::turn::persistent_process::KillCause;

fn pending(h: &H, key: &str) -> tokio::sync::oneshot::Receiver<Result<String, Error>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    h.pp(key, |pp| pp.pending_send = Some(tx));
    rx
}

fn registered(h: &H, key: &str) -> std::sync::Arc<Tape> {
    let t = Tape::new();
    h.pp(key, |pp| pp.stream_handler = Some(sink(&t)));
    t
}

/// @covers CCLI-01
/// `claude-code-abort-exit`: how a child's exit reads.
#[tokio::test(flavor = "multi_thread")]
async fn a_clean_or_stopped_exit_is_not_an_error() {
    let h = H::new();
    for (key, code, aborting, expected) in [
        ("clean", Some(0), false, "onAborted"),
        ("stopped", Some(143), true, "onAborted"),
        ("crashed", Some(1), false, "onError"),
    ] {
        h.stub(key);
        let t = registered(&h, key);
        h.pp(key, |pp| pp.aborting = aborting);
        let waiting = pending(&h, key);
        h.close(key, code);
        assert_eq!(t.methods(), [expected], "{key}");
        let failure = waiting.await.unwrap().unwrap_err().0;
        assert_eq!(failure, if expected == "onError" { "PROCESS_DIED_1" } else { "ABORTED" });
        assert!(h.pp(key, |pp| !pp.alive && pp.stream_handler.is_none()));
    }
    h.stub("idle");
    h.close("idle", Some(0));
}

/// `claude-code-abort-exit`: the exit carries the reason of the abort.
#[tokio::test(flavor = "multi_thread")]
async fn the_exit_names_who_stopped_the_turn() {
    let h = H::new();
    use AbortReason::*;
    for reason in [ServerShutdown, Stall, Superseded, WallClock, Watchdog, User] {
        let key = reason.as_str();
        h.stub(key);
        let t = registered(&h, key);
        h.pp(key, |pp| {
            pp.aborting = true;
            pp.abort_reason = Some(reason);
        });
        h.close(key, Some(0));
        assert_eq!(t.aborted(), [json!({ "end": "cancelled", "cause": key })]);
    }
}

/// `claude-code-abort-exit`: `abort()` marks before signalling; a lost resume is a reset.
#[tokio::test(flavor = "multi_thread")]
async fn abort_marks_the_child_and_a_recovering_exit_says_nothing() {
    let h = H::new();
    h.stub("w");
    let _t = registered(&h, "w");
    h.abort("w", AbortReason::Watchdog).await;
    assert_eq!(h.pp("w", |pp| (pp.aborting, pp.abort_reason)), (true, Some(AbortReason::Watchdog)));
    assert_eq!(h.broker.signals("w"), ["SIGINT"]);

    h.stub("r");
    let t = registered(&h, "r");
    let waiting = pending(&h, "r");
    h.pp("r", |pp| pp.recovering = true);
    h.close("r", Some(1));
    assert_eq!(waiting.await.unwrap().unwrap_err().0, "SESSION_RESET");
    assert!(t.methods().is_empty());
}

/// `claude-code-abort-exit`: the scan's reading of a multi-turn store.
#[tokio::test(flavor = "multi_thread")]
async fn the_scan_reads_the_tail_of_the_store() {
    let h = H::new();
    h.stub("s");
    let t = registered(&h, "s");
    h.pp("s", |pp| pp.replay_mute = true);
    h.feed("s", said("turn 1"));
    h.pp("s", |pp| pp.consumed_offset = 100);
    h.feed("s", result("turn 1 done"));
    h.feed("s", said("turn 2 in flight"));
    assert!(h.pp("s", |pp| pp.replay_tail_open && pp.replay_after_last_result_offset == Some(100)));
    assert!(t.methods().is_empty());
    h.feed("s", result("waiting for message"));
    assert!(h.pp("s", |pp| pp.replay_tail_open));
    h.feed("s", result("final answer"));
    assert!(h.pp("s", |pp| !pp.replay_tail_open && pp.replay_last_result.as_ref().unwrap()["result"] == "final answer"));
}

/// `claude-code-abort-exit`, `claude-code-inactivity` (e): alive means a turn.
#[tokio::test(flavor = "multi_thread")]
async fn alive_is_about_the_turn() {
    let h = H::new();
    assert!(!h.p.is_turn_process_alive("unknown"));
    h.stub("a");
    assert!(!h.p.is_turn_process_alive("a"));
    let _t = registered(&h, "a");
    assert!(h.p.is_turn_process_alive("a"));
    h.pp("a", |pp| pp.alive = false);
    assert!(!h.p.is_turn_process_alive("a"));
}

/// `claude-code-readopt-liveness`.
#[tokio::test(flavor = "multi_thread")]
async fn a_gone_child_being_readopted_is_alive_to_the_watchdog() {
    let h = H::new();
    h.stub("a");
    h.pp("a", |pp| {
        pp.alive = false;
        pp.readopting = true;
    });
    assert!(h.p.is_turn_process_alive("a"));
    h.pp("a", |pp| pp.readopting = false);
    assert!(!h.p.is_turn_process_alive("a"));
}

/// `claude-code-abort-exit`: a refused resume reported on stdout.
#[tokio::test(flavor = "multi_thread")]
async fn a_lost_session_reported_by_the_result_is_recovered() {
    let h = H::new();
    let lost = |said: &str| json!({ "type": "result", "is_error": true, "subtype": "error_during_execution", "errors": [said] });
    for (key, fresh, error, recovers) in [
        ("resumed", false, "No conversation found with session ID: dead", true),
        ("fresh", true, "No conversation found with session ID: new", false),
        ("disk", false, "disk full", false),
    ] {
        h.stub(key);
        h.pp(key, |pp| pp.spawn_meta.is_new_session = fresh);
        h.feed(key, lost(error));
        assert_eq!(h.pp(key, |pp| pp.recovering), recovers, "{key}");
    }
}

/// `claude-code-abort-exit`: a lost session is resent once, fresh, with the whole text.
#[tokio::test(flavor = "multi_thread")]
async fn a_lost_session_is_resent_once() {
    let h = H::new();
    let t = Tape::new();
    h.stub("x");
    let send = h.send_with("x", "/recap x", &t, json!({ "resetFallbackSlashContext": "<context>\nFULL\n</context>" }));
    h.wrote("x", 1).await;
    h.pp("x", |pp| pp.recovering = true);
    h.close("x", Some(1));
    h.wrote("x", 2).await;
    h.pp("x", |pp| pp.recovering = true);
    h.broker.exit("x", Some(1));
    send.await.unwrap();
    let contents: Vec<Value> = h.broker.written("x").iter().map(|l| serde_json::from_str::<Value>(l).unwrap()["message"]["content"].clone()).collect();
    assert_eq!(contents[0], "/recap x");
    assert_eq!(contents[1], json!([{ "type": "text", "text": "<context>\nFULL\n</context>" }, { "type": "text", "text": "/recap x" }]));
    assert_eq!(t.errors(), ["La sessione era scaduta ed è stata ripristinata. Riprova."]);
    assert_eq!(h.broker.written("x").len(), 2);
}

/// `claude-code-abort-exit`: without a broker, `stop()` tells the live turn.
#[tokio::test(flavor = "multi_thread")]
async fn stop_without_a_broker_says_server_shutdown() {
    let h = H::with(|o| o.use_ai_bridge = false);
    h.stub("s");
    let t = registered(&h, "s");
    h.p.stop().await;
    assert_eq!(t.aborted(), [json!({ "end": "cancelled", "cause": "server-shutdown" })]);
    assert_eq!(t.methods(), ["onAborted"]);
}

fn interrupted_tail() -> [Value; 3] {
    [
        json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "is_error": true, "tool_use_id": "t1", "content": "rejected" }] } }),
        json!({ "type": "user", "message": { "content": [{ "type": "text", "text": "[Request interrupted by user for tool use]" }] } }),
        json!({ "type": "result", "subtype": "error_during_execution", "is_error": true, "num_turns": 3, "result": "" }),
    ]
}

/// `claude-code-abort-drain`: the stopped tail belongs to nobody.
#[tokio::test(flavor = "multi_thread")]
async fn a_stopped_turns_tail_is_dropped() {
    let h = H::new();
    h.stub("t");
    let t = registered(&h, "t");
    h.abort("t", AbortReason::User).await;
    interrupted_tail().into_iter().for_each(|e| h.feed("t", e));
    assert!(lock(&h.obs.wakes).is_empty());
    assert_eq!(t.methods(), ["onAborted"]);
    // The next turn's handler is not handed to the stopping child.
    let next = Tape::new();
    h.p.register_stream_handler("t", sink(&next));
    assert!(h.pp("t", |pp| pp.stream_handler.is_none()));
    h.close("t", Some(0));
    assert!(next.methods().is_empty());
    assert!(!h.p.adopt_woken_turn("t", sink(&next), None));
}

/// `claude-code-abort-drain`: the send in the window gets a fresh child.
#[tokio::test(flavor = "multi_thread")]
async fn a_send_after_a_stop_waits_for_the_exit_or_kills_at_the_cap() {
    for (cap, exits) in [(5_000, true), (50, false)] {
        let h = H::with(|o| o.timing.stopped_child_exit_wait_ms = cap);
        h.stub("t");
        let _t = registered(&h, "t");
        h.abort("t", AbortReason::User).await;
        let next = Tape::new();
        let send = h.send("t", "hello", &next);
        pause(30).await;
        assert!(h.broker.written("t").is_empty());
        if exits {
            h.broker.exit("t", Some(0));
        }
        h.wrote("t", 1).await;
        assert_eq!(h.broker.kills("t"), usize::from(!exits));
        assert_eq!(lock(&h.broker.0).spawns, 1);
        h.broker.line("t", &result("ok"));
        assert!(!send.await.unwrap().not_sent);
        assert_eq!(next.done().as_deref(), Some("ok"));
    }
}

/// `claude-code-abort-drain`: a second Stop, a shutdown and `/clear` during that wait.
#[tokio::test(flavor = "multi_thread")]
async fn the_waiting_send_can_be_stopped_or_freed() {
    for how in ["abort", "stop", "kill"] {
        let h = H::new();
        h.stub("t");
        let _t = registered(&h, "t");
        h.abort("t", AbortReason::User).await;
        let next = Tape::new();
        let send = h.send("t", "hello", &next);
        pause(30).await;
        match how {
            "abort" => h.abort("t", AbortReason::User).await,
            "stop" => h.p.stop().await,
            _ => h.kill("t", KillCause::Clear),
        }
        if how != "kill" {
            h.broker.exit("t", Some(0));
            assert!(send.await.unwrap().not_sent);
            assert_eq!(next.methods(), ["onAborted"]);
            assert_eq!(lock(&h.broker.0).spawns, 0);
        } else {
            until("the fresh child", || h.broker.written("t").len() == 1).await;
        }
    }
}

/// `claude-code-abort-drain`: a child nobody stopped is reused.
#[tokio::test(flavor = "multi_thread")]
async fn a_live_child_is_reused() {
    let h = H::new();
    let id = h.stub("t");
    let t = Tape::new();
    let _send = h.send("t", "hello", &t);
    h.wrote("t", 1).await;
    assert_eq!(h.inner().lock().pool.get("t"), Some(&id));
    assert_eq!(lock(&h.broker.0).spawns, 0);
}

/// `claude-code-kill-releases-send`: a kill settles the send at once.
#[tokio::test(flavor = "multi_thread")]
async fn a_kill_settles_the_send_and_the_queue_moves() {
    for how in ["clear", "lifetime"] {
        let h = H::new();
        let (a, b) = (Tape::new(), Tape::new());
        let first = h.send("k", "do some work", &a);
        h.wrote("k", 1).await;
        let second = h.send("k", "tutto ok?", &b);
        pause(30).await;
        assert!(b.methods().is_empty());
        if how == "clear" {
            h.p.reset_session("k").await;
        } else {
            h.kill("k", KillCause::Lifetime);
        }
        first.await.unwrap();
        assert_eq!(a.methods(), ["onAborted"]);
        let cause = if how == "clear" { "user" } else { "watchdog" };
        assert_eq!(a.aborted()[0]["cause"], cause);
        if how == "clear" {
            assert!(second.await.unwrap().not_sent);
            assert_eq!(b.aborted(), [json!({ "end": "cancelled", "cause": "user" })]);
            assert_eq!(h.broker.written("k").len(), 1);
        } else {
            h.wrote("k", 2).await;
            h.broker.line("k", &result("ricevuto"));
            second.await.unwrap();
            assert_eq!(b.done().as_deref(), Some("ricevuto"));
        }
    }
}

/// `claude-code-kill-releases-send`: stopped while queued, silently; `stop()` says why.
#[tokio::test(flavor = "multi_thread")]
async fn a_queued_send_stopped_or_shut_down_is_never_written() {
    for shutdown in [false, true] {
        let h = H::new();
        let (a, b) = (Tape::new(), Tape::new());
        let first = h.send("q", "work", &a);
        h.wrote("q", 1).await;
        let second = h.send("q", "never", &b);
        pause(30).await;
        if shutdown {
            h.p.stop().await;
            assert_eq!(b.aborted(), [json!({ "end": "cancelled", "cause": "server-shutdown" })]);
        } else {
            h.abort("q", AbortReason::Watchdog).await;
            first.await.unwrap();
            assert!(second.await.unwrap().not_sent);
            assert!(b.methods().is_empty());
        }
        assert_eq!(h.broker.written("q").len(), 1);
    }
}

/// `claude-code-kill-releases-send`: a Stop before the fresh child is ready.
#[tokio::test(flavor = "multi_thread")]
async fn a_stop_before_the_child_is_ready_writes_nothing() {
    let h = H::new();
    lock(&h.broker.0).spawn_delay_ms = 150;
    let a = Tape::new();
    let send = h.send("s", "stoppami", &a);
    until("the handler", || h.pooled("s") && h.pp("s", |pp| pp.stream_handler.is_some())).await;
    h.abort("s", AbortReason::User).await;
    assert!(send.await.unwrap().not_sent);
    assert!(h.broker.written("s").is_empty());
    assert_eq!(a.methods(), ["onAborted"]);
    assert_eq!(h.broker.signals("s"), ["SIGINT", "SIGINT"]);
}

/// `claude-code-kill-releases-send`: a child dead between turns, registered first.
#[tokio::test(flavor = "multi_thread")]
async fn a_child_dead_between_turns_is_replaced() {
    let h = H::new();
    let a = Tape::new();
    let first = h.send("d", "ciao", &a);
    h.wrote("d", 1).await;
    h.broker.line("d", &result("one"));
    first.await.unwrap();
    h.broker.exit("d", Some(0));
    let b = Tape::new();
    h.p.register_stream_handler("d", sink(&b));
    let second = h.send("d", "tutto ok?", &b);
    h.wrote("d", 2).await;
    h.broker.line("d", &result("two"));
    second.await.unwrap();
    assert_eq!(b.methods(), ["onDone"]);
}

/// `claude-code-kill-releases-send`: the send watchdog, and a wait on a person.
/// A slow runner only lengthens what is measured here: the wait is in place
/// before the clock starts, and the silence after it has a lower bound only.
#[tokio::test(flavor = "multi_thread")]
async fn the_watchdog_counts_silence_not_a_persons_wait() {
    const WINDOW_MS: u64 = 200;
    let h = H::with(|o| o.timing.turn_watchdog_ms = WINDOW_MS);
    let a = Tape::new();
    h.host.hold("w");
    let held = h.send("w", "work", &a);
    h.wrote("w", 1).await;
    // Released half-way between two looks of the watchdog.
    pause(WINDOW_MS * 5 / 2).await;
    assert!(a.methods().is_empty(), "a permission wait is not silence");
    let released = now();
    h.host.release("w");
    held.await.unwrap();
    assert!(now() - released >= WINDOW_MS as i64, "the window is counted from the answer");
    assert_eq!(a.aborted()[0]["cause"], "watchdog");
    assert_eq!(h.broker.kills("w"), 1);
    assert!(!h.pooled("w"));
}

/// @covers CCLI-03
/// `claude-code-queue`.
#[tokio::test(flavor = "multi_thread")]
async fn sends_of_one_session_are_serial_and_a_failed_one_moves_the_queue() {
    let h = H::new();
    let (a, b, other) = (Tape::new(), Tape::new(), Tape::new());
    let first = h.send("x", "one", &a);
    h.wrote("x", 1).await;
    let second = h.send("x", "two", &b);
    let _third = h.send("y", "other session", &other);
    h.wrote("y", 1).await;
    pause(30).await;
    assert_eq!(h.broker.written("x").len(), 1);
    h.broker.exit("x", Some(1));
    first.await.unwrap();
    assert_eq!(a.errors().first().map(String::as_str), Some("Process exited with code 1"));
    h.wrote("x", 2).await;
    h.broker.line("x", &result("ok"));
    second.await.unwrap();
}

/// `claude-code-pending-send`.
#[tokio::test(flavor = "multi_thread")]
async fn a_pending_send_is_read_off_the_queue() {
    let h = H::new();
    assert!(!h.p.has_pending_send("never-seen"));
    lock(&h.broker.0).spawn_delay_ms = 100;
    let (a, b) = (Tape::new(), Tape::new());
    let first = h.send("p", "one", &a);
    // Two spawned sends queue in either order: the second starts once the first is in.
    until("the first send queued", || h.p.has_pending_send("p")).await;
    let second = h.send("p", "two", &b);
    pause(30).await;
    assert!(h.p.has_pending_send("p"));
    h.wrote("p", 1).await;
    h.broker.line("p", &result("ok"));
    first.await.unwrap();
    h.wrote("p", 2).await;
    assert!(h.p.has_pending_send("p"));
    h.broker.line("p", &result("ok"));
    second.await.unwrap();
    assert!(!h.p.has_pending_send("p"));
}

/// `claude-code.reset-session`.
#[tokio::test(flavor = "multi_thread")]
async fn reset_forgets_one_session_only() {
    let h = H::new();
    for key in ["a", "b"] {
        let t = Tape::new();
        let send = h.send(key, "hi", &t);
        h.wrote(key, 1).await;
        h.broker.line(key, &result("ok"));
        send.await.unwrap();
    }
    let id = |key: &str| h.inner().peek_session_id(key);
    let (before_a, before_b) = (id("a"), id("b"));
    h.p.reset_session("a").await;
    h.p.reset_session("a").await;
    h.p.reset_session("never").await;
    assert_eq!(id("a"), None);
    assert_eq!(id("never"), None);
    assert_eq!(id("b"), before_b);
    let t = Tape::new();
    let _send = h.send("a", "again", &t);
    h.wrote("a", 2).await;
    assert!(h.pp("a", |pp| pp.spawn_meta.is_new_session));
    assert_ne!(id("a"), before_a);
}

/// @covers GLOBAL-ORCHESTRATOR-PROVIDER-01
/// `global-orchestrator-provider-guard`.
#[tokio::test(flavor = "multi_thread")]
async fn the_global_coordinator_is_never_spawned() {
    let h = H::new();
    lock(&h.host.coordinators).insert("g".into());
    let t = Tape::new();
    h.send("g", "do not launch", &t).await.unwrap();
    assert_eq!(t.errors(), ["Global coordinator is Codex-only; reopen it from the Kanban."]);
    let spawned = h.inner().spawn_process(&mut h.inner().lock(), "g");
    assert_eq!(spawned.unwrap_err().0, "Global coordinator is Codex-only");
    assert_eq!(lock(&h.broker.0).spawns, 0);
}

/// A killed child's exit can be read before the send it rejected has run: in
/// Bun that send releases the handler first, so the exit finds none.
#[tokio::test(flavor = "multi_thread")]
async fn the_exit_of_a_killed_child_does_not_end_the_turn_twice() {
    let h = H::new();
    let t = Tape::new();
    let send = h.send("k", "work", &t);
    h.wrote("k", 1).await;
    let inner = h.inner();
    {
        let mut st = inner.lock();
        let id = st.pool["k"];
        inner.with_locked(&mut st, id, |st, rec| {
            inner.kill_process(st, rec, KillCause::Clear);
            inner.on_session_closed(st, rec, None, false);
        });
    }
    send.await.unwrap();
    assert_eq!(t.methods(), ["onAborted"]);
}
