//! A turn and its daemon: probe, reattach, resync, lag, tails.

use std::sync::Arc;

use super::harness::*;
use crate::turn::persistent_process::Lag;
use topics_server_core::rusqlite::Connection;

fn ask() -> Value {
    tool_use("toolu_boot", "mcp__topics__ask_user_question", json!({ "questions": [{ "question": "Go on?" }] }))
}

/// A child left in the daemon by a previous server, with these lines.
fn survivor(h: &H, key: &str, lines: &[Value]) {
    lock(&h.broker.0).sessions.entry(key.into()).or_default().alive = true;
    lines.iter().for_each(|l| h.broker.line(key, l));
}

async fn reattach(h: &H, key: &str, t: &Arc<Tape>, row: Option<&str>) -> Reattach {
    h.inner().reattach(key, sink(t), row.map(str::to_owned)).await
}

fn driving(h: &H, key: &str, t: &Arc<Tape>, row: Option<&str>) -> tokio::task::JoinHandle<Reattach> {
    let (inner, key, sink, row) = (h.inner().clone(), key.to_owned(), sink(t), row.map(str::to_owned));
    tokio::spawn(async move { inner.reattach(&key, sink, row).await })
}

/// `claude-code-reattach`: mid-generation, completed while down, nothing to adopt.
#[tokio::test(flavor = "multi_thread")]
async fn a_live_turn_is_adopted_and_a_finished_one_replayed() {
    let h = H::new();
    survivor(&h, "mid", &[said("old"), result("old"), said("partial")]);
    let t = Tape::new();
    let drive = driving(&h, "mid", &t, None);
    until("the partial", || t.text() == "partial").await;
    h.broker.line("mid", &result("final"));
    assert_eq!(drive.await.unwrap(), Reattach::Live);
    assert_eq!((t.text().as_str(), t.done().as_deref()), ("partial", Some("final")));
    assert_eq!(h.broker.attaches("mid")[0], 0);
    assert!(h.broker.attaches("mid")[1] > 0, "only the open turn is replayed into the handler");

    survivor(&h, "done", &[result("already-done")]);
    let t = Tape::new();
    assert_eq!(reattach(&h, "done", &t, None).await, Reattach::Completed);
    assert_eq!(t.done().as_deref(), Some("already-done"));

    let t = Tape::new();
    assert_eq!(reattach(&h, "never", &t, None).await, Reattach::Dead);
    assert_eq!(t.aborted(), [json!({ "end": "error", "cause": "process-died" })]);

    survivor(&h, "idle", &[]);
    let t = Tape::new();
    assert_eq!(reattach(&h, "idle", &t, None).await, Reattach::Completed);
    assert_eq!(t.aborted()[0]["end"], "end_turn");
}

/// `claude-code-reattach`: a mute bridge does not reject, and the child is not declared dead.
#[tokio::test(flavor = "multi_thread")]
async fn a_failed_readoption_ends_the_row_and_keeps_the_child() {
    let h = H::new();
    survivor(&h, "f", &[said("old"), result("old")]);
    lock(&h.broker.0).attach_script.push_back(Err("ai-bridge: ack timeout (attach f, muto da 15s)".into()));
    let t = Tape::new();
    assert_eq!(reattach(&h, "f", &t, None).await, Reattach::Dead);
    assert_eq!(t.errors(), ["Riadozione del turno non riuscita: ai-bridge: ack timeout (attach f, muto da 15s)"]);
    assert!(h.pp("f", |pp| pp.alive && pp.reattach_live));
    // `live-mark` / B4b: the next re-attach is live, no old line folds again.
    assert!(h.p.resync_stream("f", None).await);
    assert!(lock(&h.obs.wakes).is_empty());
    assert_eq!(h.pp("f", |pp| (pp.consumed_offset, pp.reattach_live)), (h.broker.store_len("f"), false));
}

/// `claude-code-boot-replay`: a parked probe saves the second full replay.
#[tokio::test(flavor = "multi_thread")]
async fn a_parked_scan_is_adopted_without_a_second_replay() {
    for park in [false, true] {
        let h = H::new();
        survivor(&h, "b", &[result("old turn"), ask()]);
        assert_eq!(h.p.broker_turn_state("b", park).await, TurnState::Open);
        assert_eq!(h.parked(), usize::from(park));
        if park {
            assert_eq!(h.p.broker_turn_state("b", true).await, TurnState::Open);
            assert_eq!(h.broker.attaches("b").len(), 1, "the parked scan answers");
        }
        let t = Tape::new();
        let _drive = driving(&h, "b", &t, None);
        until("the question", || t.count("onUserInputRequired") > 0).await;
        let full = h.broker.attaches("b").iter().filter(|from| **from == 0).count();
        assert_eq!(full, if park { 1 } else { 2 });
        assert_eq!(h.parked(), 0);
    }
}

/// `claude-code-boot-replay`: a probe leaves nothing, and `stop` evicts a parked one.
#[tokio::test(flavor = "multi_thread")]
async fn a_probe_leaves_no_trace_unless_asked_to_park() {
    let h = H::with(|o| o.timing.parked_scan_ttl_ms = 50);
    survivor(&h, "p", &[said("in flight")]);
    assert_eq!(h.p.broker_turn_state("p", false).await, TurnState::Open);
    assert!(!h.pooled("p") && h.parked() == 0 && !h.p.is_turn_process_alive("p"));
    assert_eq!(h.p.broker_turn_state("p", true).await, TurnState::Open);
    h.p.stop().await;
    assert_eq!(h.parked(), 0);
    // A parked scan nobody adopts is torn down.
    assert_eq!(h.p.broker_turn_state("p", true).await, TurnState::Open);
    until("the eviction", || h.parked() == 0).await;
    assert_eq!(h.p.broker_turn_state("done", false).await, TurnState::Idle);
}

/// `claude-code-boot-replay`: an agent's lines after the last result, and two probes at once.
#[tokio::test(flavor = "multi_thread")]
async fn a_scan_with_background_work_is_kept_and_hears_the_next_wake() {
    let h = H::new();
    let events = recorded_background();
    let first = events.iter().position(|e| e["type"] == "result").unwrap();
    let next = (first + 1..events.len()).find(|i| events[*i]["subtype"] == "init").unwrap();
    let end = (next + 1..events.len()).find(|i| events[*i]["type"] == "result").unwrap();
    survivor(&h, "bg", &events[..next]);
    let tape = Tape::new();
    let adopter = tape.clone();
    *lock(&h.obs.wake) = Some(Box::new(move |_, _| WokenAnswer::Adopt { sink: sink(&adopter), row_id: None }));
    let (a, b) = tokio::join!(h.p.broker_turn_state("bg", true), h.p.broker_turn_state("bg", false));
    assert_eq!((a, b), (TurnState::Idle, TurnState::Idle));
    assert!(h.p.owns_session("bg") && h.p.has_background_work("bg") && !h.p.is_turn_process_alive("bg"));
    events[next..=end].iter().for_each(|e| h.broker.line("bg", e));
    assert_eq!(lock(&h.obs.wakes).len(), 1);
    assert_eq!(tape.done().as_deref(), events[end]["result"].as_str());
}

fn cron_armed(at: i64) -> [Value; 2] {
    [
        tool_use("toolu_L", "CronCreate", json!({ "cron": "x", "prompt": "L", "recurring": true })),
        json!({ "type": "user", "timestamp": topics_server_core::js::iso_time(at),
            "message": { "content": [{ "type": "tool_result", "tool_use_id": "toolu_L", "content": "Scheduled" }] },
            "tool_use_result": { "id": "L", "humanSchedule": "Every 45 minutes", "recurring": true, "durable": false } }),
    ]
}

/// `claude-code-boot-replay`: the store's tail around compactions, wakes and crons.
#[tokio::test(flavor = "multi_thread")]
async fn the_boot_reads_the_stores_tail() {
    let h = H::new();
    let compacted = [init(), said("ok"), result("ok"), init(), json!({ "type": "system", "subtype": "compact_boundary" }),
        json!({ "type": "result", "subtype": "success", "num_turns": 0, "result": "" })];
    survivor(&h, "compact", &compacted);
    assert_eq!(h.p.broker_turn_state("compact", false).await, TurnState::Idle);

    let events = recorded_background();
    let last_init = events.iter().rposition(|e| e["subtype"] == "init").unwrap();
    survivor(&h, "wake", &events[..=last_init]);
    assert_eq!(h.p.broker_turn_state("wake", false).await, TurnState::Open);

    let fire = |state: &str| json!({ "type": "command_lifecycle", "command_uuid": "f1", "state": state });
    let [call, armed] = cron_armed(now() - 50 * 60_000);
    survivor(&h, "loop", &[call, armed, result("scheduled"), fire("started"), init(), said("FIRED"), result("FIRED"), fire("completed")]);
    assert_eq!(h.p.broker_turn_state("loop", false).await, TurnState::Idle);
    assert_eq!(h.p.background_state("loop"), crate::api::BackgroundState::Running);

    let [call, armed] = cron_armed(now() - 3 * 60 * 60_000);
    survivor(&h, "stale", &[call, armed, result("scheduled")]);
    assert_eq!(h.p.broker_turn_state("stale", false).await, TurnState::Idle);
    assert!(!h.pooled("stale") && !h.p.has_background_work("stale"));
    let gone = h.p.take_silent_background("stale");
    assert_eq!((gone[0].tasks.clone(), gone[0].why.as_str(), gone[0].cron), (vec!["Every 45 minutes (cron)".to_owned()], "silent", true));
    assert!(h.p.take_silent_background("stale").is_empty());
}

/// `claude-code-boot-replay`: news is dated by the child's last write.
#[tokio::test(flavor = "multi_thread")]
async fn replayed_news_is_dated_by_the_last_write() {
    for (age_min, kept) in [(40, true), (180, false)] {
        let h = H::new();
        let events = recorded_background();
        let first = events.iter().position(|e| e["type"] == "result").unwrap();
        survivor(&h, "old", &events[..=first]);
        lock(&h.broker.0).last_data_at = Some(now() - age_min * 60_000);
        assert_eq!(h.p.broker_turn_state("old", false).await, TurnState::Idle);
        assert_eq!((h.p.has_background_work("old"), h.pooled("old")), (kept, kept));
        assert_eq!(h.p.take_silent_background("old").is_empty(), kept);
    }
}

/// `claude-code-boot-replay`: a row's own turn is replayed from its mark.
#[tokio::test(flavor = "multi_thread")]
async fn a_rows_turn_is_replayed_from_its_mark() {
    let h = H::new();
    let mark = json!({ "type": "topics_delivered", "mark": "row-1" });
    survivor(&h, "m", &[said("before"), result("before"), mark, said("mine"), result("mine"), said("a later wake"), result("later")]);
    let t = Tape::new();
    assert_eq!(reattach(&h, "m", &t, Some("row-1")).await, Reattach::Completed);
    assert_eq!((t.text().as_str(), t.done().as_deref()), ("mine", Some("mine")));
    assert!(lock(&h.obs.wakes).is_empty());
}

/// `claude-code-kill-releases-send`: `/clear` or Stop during a re-adoption.
#[tokio::test(flavor = "multi_thread")]
async fn a_clear_or_stop_during_the_rewind_ends_the_row() {
    for clear in [true, false] {
        let h = H::new();
        survivor(&h, "k", &[said("working")]);
        lock(&h.broker.0).attach_script.extend([Ok(0), Ok(100)]);
        let t = Tape::new();
        let drive = driving(&h, "k", &t, None);
        until("the rewind", || h.broker.attaches("k").len() == 2).await;
        if clear {
            h.p.reset_session("k").await;
        } else {
            h.abort("k", AbortReason::User).await;
        }
        drive.await.unwrap();
        assert!(t.ended());
    }
}

/// `claude-code-stream-lag` B1 and B4: a detached stream catches up, a silent one is left alone.
#[tokio::test(flavor = "multi_thread")]
async fn the_lag_probe_reattaches_only_a_real_gap() {
    let h = H::new();
    let t = Tape::new();
    let send = h.send("l", "go", &t);
    h.wrote("l", 1).await;
    h.broker.line("l", &said("1,"));
    for _ in 0..3 {
        h.p.probe_stream_lag().await;
    }
    assert!(h.broker.attaches("l").is_empty(), "a silent child is never re-attached");
    h.broker.detach_quietly("l");
    h.broker.line("l", &said("2,"));
    h.p.probe_stream_lag().await;
    assert!(h.broker.attaches("l").is_empty(), "acted on at the second sighting");
    h.p.probe_stream_lag().await;
    assert_eq!(t.text(), "1,2,");
    h.broker.line("l", &result("done"));
    send.await.unwrap();
}

/// `claude-code-stream-lag`: a re-attach that fails waits, then is tried again.
#[tokio::test(flavor = "multi_thread")]
async fn a_failed_reattach_waits_before_the_next_try() {
    let h = H::with(|o| o.timing.lag_retry_ms = 100);
    let t = Tape::new();
    let _send = h.send("l", "go", &t);
    h.wrote("l", 1).await;
    h.broker.detach_quietly("l");
    h.broker.line("l", &said("1,"));
    lock(&h.broker.0).attach_script.push_back(Err("ai-bridge: ack timeout".into()));
    h.p.probe_stream_lag().await;
    h.p.probe_stream_lag().await;
    h.p.probe_stream_lag().await;
    assert_eq!((h.broker.attaches("l").len(), t.text().as_str()), (1, ""));
    pause(150).await;
    h.p.probe_stream_lag().await;
    assert_eq!(t.text(), "1,");
    assert!(h.pp("l", |pp| pp.lag == Some(Lag { from: 0, ..pp.lag.unwrap() })));
}

/// `claude-code-stream-lag`: overlapping resyncs fold nothing twice; no process says why.
#[tokio::test(flavor = "multi_thread")]
async fn overlapping_resyncs_fold_each_byte_once() {
    let h = H::new();
    let t = Tape::new();
    let send = h.send("o", "go", &t);
    h.wrote("o", 1).await;
    for i in 1..=30 {
        if i % 3 == 0 {
            h.broker.detach_quietly("o");
        }
        h.broker.line("o", &said(&format!("{i},")));
        let (a, b) = tokio::join!(h.p.resync_stream("o", None), h.p.resync_stream("o", None));
        assert!(a && b);
    }
    h.broker.line("o", &result("done"));
    send.await.unwrap();
    assert_eq!(t.text(), (1..=30).map(|i| format!("{i},")).collect::<String>());
    assert!(!h.p.resync_stream("orphan", None).await);
}

/// `claude-code-stream-lag`: a resumed child is left alone until its first attach lands.
#[tokio::test(flavor = "multi_thread")]
async fn a_resumed_child_is_not_probed_before_it_is_attached() {
    let h = H::new();
    survivor(&h, "r", &[said("turn1,"), result("turn1")]);
    lock(&h.broker.0).attach_script.push_back(Ok(200));
    let t = Tape::new();
    let send = h.send("r", "second", &t);
    until("the resume", || h.broker.attaches("r").len() == 1).await;
    h.p.probe_stream_lag().await;
    h.p.probe_stream_lag().await;
    assert!(!h.p.resync_stream("r", None).await);
    assert_eq!(h.broker.attaches("r").len(), 1);
    h.wrote("r", 1).await;
    h.broker.line("r", &said("turn2,"));
    h.broker.line("r", &result("done2"));
    send.await.unwrap();
    assert_eq!((t.text().as_str(), t.done().as_deref()), ("turn2,", Some("done2")));
}

/// `claude-code-broker-resilience`: died under the same daemon, or with the daemon.
#[tokio::test(flavor = "multi_thread")]
async fn a_child_gone_is_broker_died_only_when_the_daemon_changed() {
    for (at_spawn, later, cause) in [
        (Some(1), Some(1), "process-died"),
        (Some(1), Some(2), "broker-died"),
        (None, Some(2), "process-died"),
        (Some(1), None, "process-died"),
    ] {
        let h = H::new();
        lock(&h.broker.0).pid = at_spawn;
        let t = Tape::new();
        let send = h.send("d", "go", &t);
        h.wrote("d", 1).await;
        lock(&h.broker.0).pid = later;
        lock(&h.broker.0).sessions.remove("d");
        assert!(!h.p.resync_stream("d", None).await);
        send.await.unwrap();
        assert_eq!(t.aborted(), [json!({ "end": "error", "cause": cause })], "{at_spawn:?} {later:?}");
    }
}

/// `claude-code-broker-resilience`, `claude-code-stream-lag`: a reconnect re-attaches every live turn.
#[tokio::test(flavor = "multi_thread")]
async fn a_reconnect_reattaches_the_live_sessions() {
    let h = H::new();
    crate::api::ClaudeCode::start(&h.p);
    let t = Tape::new();
    let send = h.send("c", "go", &t);
    h.wrote("c", 1).await;
    h.broker.detach_quietly("c");
    h.broker.line("c", &said("missed"));
    h.broker.reconnect();
    until("the replay", || t.text() == "missed").await;
    h.broker.line("c", &result("done"));
    send.await.unwrap();
    h.p.stop().await;
}

async fn detached(h: &H, key: &str, t: &Arc<Tape>) -> tokio::task::JoinHandle<SendOutcome> {
    let send = h.send(key, "go", t);
    h.wrote(key, 1).await;
    h.broker.line(key, &said("1,"));
    h.broker.detach_quietly(key);
    h.broker.line(key, &said("final,"));
    send
}

/// `claude-code-turn-tail` B1-B3: the child exits while we are detached.
#[tokio::test(flavor = "multi_thread")]
async fn the_tail_of_a_child_that_exited_detached_is_fetched() {
    let h = H::new();
    let t = Tape::new();
    let send = detached(&h, "t", &t).await;
    h.broker.line("t", &result("done"));
    h.broker.exit("t", Some(0));
    send.await.unwrap();
    assert_eq!((t.text().as_str(), t.done().as_deref(), t.count("onDone")), ("1,final,", Some("done"), 1));
    assert_eq!(h.pp("t", |pp| pp.consumed_offset), h.broker.store_len("t"));

    // B2: the store went with a kill.
    let t = Tape::new();
    let send = detached(&h, "k", &t).await;
    let store = lock(&h.broker.0).handlers.get("k").cloned().unwrap();
    let end = h.broker.store_len("k");
    lock(&h.broker.0).sessions.remove("k");
    store.on_exit(None, Some(end));
    send.await.unwrap();
    assert_eq!((t.text().as_str(), t.errors().first().map(String::as_str)), ("1,", Some("Process exited with code null")));

    // B3: a daemon older than `endOffset`.
    let t = Tape::new();
    let send = detached(&h, "old", &t).await;
    let handlers = lock(&h.broker.0).handlers.get("old").cloned().unwrap();
    handlers.on_exit(Some(0), None);
    send.await.unwrap();
    assert_eq!((t.text().as_str(), t.aborted()[0]["end"].clone()), ("1,", json!("cancelled")));
}

/// `claude-code-turn-tail` B1b and `claude-code-exit-tail-stop`: a send waits for
/// the tail, and a stopped one never spawns.
#[tokio::test(flavor = "multi_thread")]
async fn a_send_behind_a_tail_waits_for_it() {
    for stop in [false, true] {
        let h = H::new();
        let t = Tape::new();
        let first = h.send("w", "first", &t);
        h.wrote("w", 1).await;
        h.broker.line("w", &said("answer,"));
        h.broker.line("w", &result("done"));
        first.await.unwrap();
        h.broker.detach_quietly("w");
        h.broker.line("w", &said("late"));
        lock(&h.broker.0).attach_script.push_back(Ok(150));
        h.broker.exit("w", Some(0));
        let second = Tape::new();
        let send = h.send("w", "second", &second);
        pause(40).await;
        assert_eq!(h.broker.written("w").len(), 1);
        if stop {
            h.abort("w", AbortReason::User).await;
            assert!(send.await.unwrap().not_sent);
            assert_eq!(second.methods(), ["onAborted"]);
            assert_eq!(lock(&h.broker.0).spawns, 1);
        } else {
            h.wrote("w", 2).await;
            h.broker.line("w", &said("answer2,"));
            h.broker.line("w", &result("done2"));
            send.await.unwrap();
            assert_eq!(second.text(), "answer2,");
        }
    }
}

/// `claude-code-late-scan`, `claude-code-live-mark`: a late ack, and a rewind that
/// fails after dropping live frames.
#[tokio::test(flavor = "multi_thread")]
async fn a_slow_or_failed_rewind_loses_nothing() {
    let h = H::new();
    survivor(&h, "late", &[said("1,")]);
    lock(&h.broker.0).attach_script.extend([Ok(100), Ok(100)]);
    let t = Tape::new();
    let drive = driving(&h, "late", &t, None);
    pause(150).await;
    h.broker.line("late", &said("2,"));
    h.broker.line("late", &result("done"));
    drive.await.unwrap();
    assert_eq!((t.text().as_str(), t.done().as_deref()), ("1,2,", Some("done")));
    assert!(lock(&h.obs.wakes).is_empty());

    let h = H::new();
    survivor(&h, "lost", &[said("1,")]);
    lock(&h.broker.0).attach_script.extend([Ok(0), Err("capped".into())]);
    let t = Tape::new();
    assert_eq!(reattach(&h, "lost", &t, None).await, Reattach::Dead);
    // The frames dropped while the rewind waited are owed: a later frame past
    // the cursor is not folded over them.
    let cursor = h.pp("lost", |pp| pp.consumed_offset);
    h.broker.line("lost", &said("2,"));
    assert!(h.pp("lost", |pp| pp.consumed_offset) >= cursor);
    assert!(h.p.resync_stream("lost", None).await);
    assert_eq!(h.pp("lost", |pp| pp.consumed_offset), h.broker.store_len("lost"));
}

fn mark(row: &str) -> Value {
    json!({ "type": "topics_delivered", "mark": row })
}

/// `reattach-final-reply`: an older turn stays out of the new row.
#[tokio::test(flavor = "multi_thread")]
async fn the_stores_older_turn_stays_out_of_the_adopted_row() {
    let h = H::new();
    survivor(&h, "o", &[mark("row-1"), said("OLD"), result("OLD"), mark("row-2")]);
    let t = Tape::new();
    let drive = driving(&h, "o", &t, Some("row-2"));
    until("the rewind", || h.broker.attaches("o").len() == 2).await;
    h.broker.line("o", &said("MINE"));
    h.broker.line("o", &result("MINE"));
    assert_eq!(drive.await.unwrap(), Reattach::Live);
    assert_eq!((t.text().as_str(), t.done().as_deref()), ("MINE", Some("MINE")));
}

/// `reattach-final-reply`: a send made while the replay still runs gets its own
/// answer, not the store's tail; a replay that never lands does not hold it.
#[tokio::test(flavor = "multi_thread")]
async fn a_send_behind_a_replay_gets_its_own_answer() {
    for replay in [Ok(150), Err("ai-bridge: ack timeout".to_owned())] {
        let fails = replay.is_err();
        let h = H::new();
        survivor(&h, "t", &[mark("row-1"), said("FINAL"), result("FINAL"), said("tail of an agent"), result("WAKE")]);
        lock(&h.broker.0).attach_script.extend([Ok(0), replay]);
        let (row, next) = (Tape::new(), Tape::new());
        let drive = driving(&h, "t", &row, Some("row-1"));
        until("the rewind", || h.broker.attaches("t").len() == 2).await;
        h.p.register_stream_handler("t", sink(&next));
        let send = h.send("t", "hello there", &next);
        h.wrote("t", 1).await;
        h.broker.line("t", &said("ok"));
        h.broker.line("t", &result("ok"));
        send.await.unwrap();
        let outcome = drive.await.unwrap();
        assert_eq!(next.done().as_deref(), Some("ok"));
        assert!(!next.text().contains("tail of an agent") || fails);
        if !fails {
            assert_eq!((outcome, row.text().as_str(), row.done().as_deref()), (Reattach::Completed, "FINAL", Some("FINAL")));
        } else {
            assert_eq!(outcome, Reattach::Dead);
            assert!(row.ended());
        }
    }
}

/// `reattach-final-reply`: a wake's row, marked at its start, keeps its own turn.
#[tokio::test(flavor = "multi_thread")]
async fn a_wakes_row_keeps_its_own_turn() {
    let h = H::new();
    survivor(&h, "w", &[said("sent"), result("sent")]);
    let at = h.broker.store_len("w");
    let wake_mark = json!({ "type": "topics_delivered", "mark": format!("wake-1@{at}") });
    let lines = [init(), said("W1"), wake_mark, result("W1-FINAL"), init(), said("W2-TEXT")];
    lines.iter().for_each(|l| h.broker.line("w", l));
    let t = Tape::new();
    assert_eq!(reattach(&h, "w", &t, Some("wake-1")).await, Reattach::Completed);
    assert_eq!((t.text().as_str(), t.done().as_deref()), ("W1", Some("W1-FINAL")));
}

/// The card id, the delegation nudge and the skill listing of a dispatched
/// spawn, each with the variable that changes it.
#[tokio::test(flavor = "multi_thread")]
async fn a_dispatched_spawn_is_given_its_card_and_obeys_the_variables() {
    let h = H::new();
    *lock(&h.host.card) = Some("card-7".into());
    *lock(&h.host.delegation_hook) = Some("/hooks/delegate.sh".into());
    let spawned = |n: usize| {
        let (h, key) = (&h, format!("card-{n}"));
        async move {
            let db = Connection::open(&h.db).unwrap();
            db.execute("INSERT INTO topics (session_key) VALUES (?1)", [&key]).unwrap();
            let tape = Tape::new();
            let send = h.send(&key, "go", &tape);
            h.wrote(&key, 1).await;
            h.abort(&key, AbortReason::User).await;
            drop(send);
            let opts = lock(&h.broker.0).opened[n].clone();
            (opts.env.get("TOPICS_CARD_ID").cloned(), opts.args.join(" "))
        }
    };
    let (card, args) = spawned(0).await;
    assert_eq!(card.as_deref(), Some("card-7"));
    assert!(args.contains("/hooks/delegate.sh") && args.contains("skillListingMaxDescChars"), "{args}");

    std::env::set_var("TOPICS_DELEGATION_NUDGE", "off");
    std::env::set_var("TOPICS_SKILL_LISTING", "full");
    let (_, args) = spawned(1).await;
    std::env::remove_var("TOPICS_DELEGATION_NUDGE");
    std::env::remove_var("TOPICS_SKILL_LISTING");
    assert!(!args.contains("/hooks/delegate.sh") && !args.contains("skillListingMaxDescChars"), "{args}");
}
