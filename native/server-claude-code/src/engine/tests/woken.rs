//! Turns the CLI opens by itself, and the sends that wait for them.

use std::sync::Arc;

use super::harness::*;

fn answer(h: &H, f: impl FnMut(&str, WakeTicket) -> WokenAnswer + Send + 'static) {
    *lock(&h.obs.wake) = Some(Box::new(f));
}

fn pending_answer(h: &H) {
    answer(h, |_, _| WokenAnswer::Pending);
}

fn adopting(h: &H) -> Arc<Tape> {
    let tape = Tape::new();
    let t = tape.clone();
    answer(h, move |_, _| WokenAnswer::Adopt { sink: sink(&t), row_id: None });
    tape
}

fn wakes(h: &H) -> usize {
    lock(&h.obs.wakes).len()
}

/// `claude-code-woken-turn`: held until adopted, delivered in order, then closed.
#[tokio::test(flavor = "multi_thread")]
async fn a_wake_is_held_and_delivered_to_its_adopter() {
    let h = H::new();
    h.stub("w");
    pending_answer(&h);
    h.feed("w", said("first part, "));
    h.feed("w", tool_use("t1", "Bash", json!({ "command": "ls" })));
    h.feed("w", said("second"));
    assert_eq!(wakes(&h), 1);
    let t = Tape::new();
    let ticket = lock(&h.obs.wakes)[0].2;
    assert!(h.p.holds_woken_turn("w", ticket));
    assert!(h.p.adopt_woken_turn("w", sink(&t), None));
    assert!(!h.p.holds_woken_turn("w", ticket), "who comes later would open a second stream");
    assert_eq!(t.text(), "first part, second");
    assert_eq!(t.count("onToolStart"), 1);
    h.feed("w", result("done"));
    assert_eq!(t.done().as_deref(), Some("done"));
    assert!(h.pp("w", |pp| pp.stream_handler.is_none()));
}

/// `claude-code-woken-turn`: replays and driven turns wake nobody.
#[tokio::test(flavor = "multi_thread")]
async fn a_replay_or_a_driven_turn_wakes_nobody() {
    let h = H::new();
    h.stub("w");
    pending_answer(&h);
    h.pp("w", |pp| pp.replay_mute = true);
    h.feed("w", said("yesterday"));
    h.pp("w", |pp| {
        pp.replay_mute = false;
        pp.replay_silent = true;
    });
    h.feed("w", said("yesterday too"));
    let t = Tape::new();
    h.pp("w", |pp| {
        pp.replay_silent = false;
        pp.stream_handler = Some(sink(&t));
    });
    h.feed("w", said("asked"));
    assert_eq!(wakes(&h), 0);
    assert_eq!(t.text(), "asked");
}

/// `claude-code-woken-turn`: who may adopt.
#[tokio::test(flavor = "multi_thread")]
async fn adoption_is_refused_to_a_second_driver_and_to_a_dead_session() {
    let h = H::new();
    h.stub("mine");
    pending_answer(&h);
    h.feed("mine", said("event"));
    let t = Tape::new();
    h.p.register_stream_handler("mine", sink(&t));
    assert!(h.p.adopt_woken_turn("mine", sink(&t), None));
    assert_eq!(t.text(), "event");

    h.stub("taken");
    h.feed("taken", said("event"));
    let person = Tape::new();
    h.pp("taken", |pp| pp.stream_handler = Some(sink(&person)));
    let other = Tape::new();
    assert!(!h.p.adopt_woken_turn("taken", sink(&other), None));
    assert!(other.methods().is_empty());

    h.stub("dead");
    h.feed("dead", said("event"));
    h.pp("dead", |pp| pp.alive = false);
    assert!(!h.p.adopt_woken_turn("dead", sink(&other), None));

    h.stub("unheard");
    *lock(&h.obs.wake) = None;
    h.feed("unheard", said("nobody listens"));
    assert!(h.pp("unheard", |pp| pp.stream_handler.is_none()));
}

/// `claude-code-woken-turn`: a declined wake never leaks into the next turn.
#[tokio::test(flavor = "multi_thread")]
async fn a_declined_turn_is_dropped_to_its_result() {
    let h = H::new();
    h.stub("d");
    h.feed("d", said("OLD"));
    h.feed("d", said(" more"));
    let next = Tape::new();
    h.p.register_stream_handler("d", sink(&next));
    assert!(h.pp("d", |pp| pp.stream_handler.is_none()), "the declined turn still runs");
    h.feed("d", result("OLD"));
    h.p.register_stream_handler("d", sink(&next));
    h.feed("d", said("NEW"));
    h.feed("d", result("NEW"));
    assert_eq!((next.text().as_str(), next.done().as_deref()), ("NEW", Some("NEW")));
    // And the next spontaneous turn wakes again.
    h.feed("d", said("later"));
    assert_eq!(wakes(&h), 2);
}

/// `claude-code-woken-turn`: an accepted wake that could not be adopted.
#[tokio::test(flavor = "multi_thread")]
async fn an_abandoned_wake_is_dropped() {
    let h = H::new();
    h.stub("a");
    pending_answer(&h);
    h.feed("a", said("held"));
    let ticket = lock(&h.obs.wakes)[0].2;
    h.p.abandon_woken_turn("a", ticket);
    h.feed("a", said(" still"));
    h.feed("a", result("abandoned"));
    let next = Tape::new();
    h.p.register_stream_handler("a", sink(&next));
    h.feed("a", said("NEW"));
    h.feed("a", result("NEW"));
    assert_eq!((next.text().as_str(), next.done().as_deref()), ("NEW", Some("NEW")));
}

/// `claude-code-woken-turn`: a turn over before adoption still closes its row,
/// and a wake opened during that drain is marked where its first line starts.
#[tokio::test(flavor = "multi_thread")]
async fn a_finished_wake_closes_its_row_and_each_wake_is_marked_at_its_start() {
    let h = H::new();
    h.stub("w");
    pending_answer(&h);
    let line = |at: u64, event: Value| {
        h.pp("w", |pp| pp.line_start_offset = Some(at));
        h.feed("w", event);
    };
    line(100, said("W1"));
    line(200, result("W1"));
    line(300, said("L2a "));
    line(400, said("L2b "));
    line(500, said("L2c"));
    let first = Tape::new();
    assert!(h.p.adopt_woken_turn("w", sink(&first), Some("row1")));
    assert_eq!(first.done().as_deref(), Some("W1"));
    assert_eq!(wakes(&h), 2);
    let second = Tape::new();
    assert!(h.p.adopt_woken_turn("w", sink(&second), Some("row2")));
    assert_eq!(second.text(), "L2a L2b L2c");
    let marks: Vec<_> = lock(&h.broker.0).writes.iter().filter_map(|w| w.2.clone()).collect();
    assert_eq!(marks, ["row1@100", "row2@300"]);
}

/// `claude-code-woken-turn`: the recorded session with a background agent.
#[tokio::test(flavor = "multi_thread")]
async fn every_recorded_wake_gets_its_own_result() {
    let h = H::new();
    h.stub("bg");
    let tapes: Arc<std::sync::Mutex<Vec<Arc<Tape>>>> = Arc::default();
    let seen = tapes.clone();
    answer(&h, move |_, _| {
        let t = Tape::new();
        lock(&seen).push(t.clone());
        WokenAnswer::Adopt { sink: sink(&t), row_id: None }
    });
    let events = recorded_background();
    let sent = Tape::new();
    h.pp("bg", |pp| pp.stream_handler = Some(sink(&sent)));
    events.iter().for_each(|e| h.feed("bg", e.clone()));
    assert_eq!(sent.done().as_deref(), Some("Launched."));
    let later: Vec<String> = events.iter().filter(|e| e["type"] == "result").skip(1).map(|e| e["result"].as_str().unwrap().to_owned()).collect();
    let got: Vec<String> = lock(&tapes).iter().filter_map(|t| t.done()).collect();
    assert_eq!((later.len(), got), (7, later));
    assert!(h.pp("bg", |pp| pp.stream_handler.is_none() && pp.woken_buffer.is_none()));
}

/// `claude-code-waits-cli-turn`: the CLI's own turn, as reported.
#[tokio::test(flavor = "multi_thread")]
async fn the_cli_turn_opens_and_closes() {
    let h = H::new();
    let cli = |h: &H, key: &str| lock(&h.obs.cli).iter().filter(|c| c.0 == key).map(|c| c.1).collect::<Vec<_>>();
    h.stub("o");
    h.feed("o", init());
    h.feed("o", result("waiting for message"));
    assert_eq!(cli(&h, "o"), [true]);
    h.feed("o", result(""));
    assert_eq!(cli(&h, "o"), [true, false]);

    h.stub("s");
    h.feed("s", init());
    h.abort("s", AbortReason::User).await;
    h.feed("s", init());
    assert_eq!(cli(&h, "s"), [true, false]);

    h.stub("e");
    h.feed("e", init());
    h.close("e", Some(1));
    assert_eq!(cli(&h, "e"), [true, false]);
}

/// `claude-code-waits-cli-turn`, and its integration test.
#[tokio::test(flavor = "multi_thread")]
async fn a_send_waits_for_the_turn_the_cli_opened() {
    let h = H::new();
    h.stub("p");
    let adopter = adopting(&h);
    h.feed("p", json!({ "type": "system", "subtype": "task_notification", "task_id": "t1" }));
    h.feed("p", init());
    let sent = Tape::new();
    h.p.register_stream_handler("p", sink(&sent));
    let send = h.send("p", "the person's message", &sent);
    pause(30).await;
    h.feed("p", said("report"));
    h.feed("p", tool_use("tu1", "Bash", json!({ "command": "ls" })));
    h.feed("p", tool_result("tu1", "ok"));
    pause(30).await;
    assert!(h.broker.written("p").is_empty());
    h.feed("p", result("report done"));
    h.wrote("p", 1).await;
    assert_eq!(adopter.done().as_deref(), Some("report done"));
    assert!(sent.text().is_empty());
    h.feed("p", init());
    h.feed("p", result("answer"));
    send.await.unwrap();
    assert_eq!(sent.done().as_deref(), Some("answer"));
    assert_eq!(h.broker.written("p").len(), 1);
}

/// `claude-code-waits-cli-turn`: a handler registered early does not take that turn.
#[tokio::test(flavor = "multi_thread")]
async fn an_early_handler_is_detached_by_a_new_turn() {
    let h = H::new();
    h.stub("p");
    let adopter = adopting(&h);
    let sent = Tape::new();
    h.p.register_stream_handler("p", sink(&sent));
    assert!(h.pp("p", |pp| pp.stream_handler.is_some()));
    h.feed("p", init());
    assert!(h.pp("p", |pp| pp.stream_handler.is_none()));
    let send = h.send("p", "msg", &sent);
    h.feed("p", said("cron says hi"));
    h.feed("p", result("cron says hi"));
    h.wrote("p", 1).await;
    assert_eq!(adopter.done().as_deref(), Some("cron says hi"));
    h.feed("p", result("mine"));
    send.await.unwrap();
    assert_eq!(sent.done().as_deref(), Some("mine"));
}

/// `claude-code-waits-cli-turn`: a held turn, a queued wake, an idle CLI.
#[tokio::test(flavor = "multi_thread")]
async fn a_held_turn_or_a_wake_about_to_start_keeps_the_send_waiting() {
    let h = H::new();
    h.stub("held");
    pending_answer(&h);
    h.feed("held", init());
    h.feed("held", said("short"));
    h.feed("held", result("short"));
    let sent = Tape::new();
    let _send = h.send("held", "msg", &sent);
    pause(300).await;
    assert!(h.broker.written("held").is_empty());
    let adopter = Tape::new();
    assert!(h.p.adopt_woken_turn("held", sink(&adopter), None));
    assert_eq!(adopter.done().as_deref(), Some("short"));
    h.wrote("held", 1).await;

    let fire = json!({ "type": "command_lifecycle", "state": "started", "command_uuid": "cron-1" });
    h.stub("gap");
    let adopter = adopting(&h);
    h.feed("gap", fire.clone());
    let sent = Tape::new();
    h.p.register_stream_handler("gap", sink(&sent));
    assert!(h.pp("gap", |pp| pp.stream_handler.is_none()));
    let send = h.send("gap", "msg", &sent);
    pause(30).await;
    h.feed("gap", init());
    h.feed("gap", said("cron turn"));
    pause(300).await;
    assert!(h.broker.written("gap").is_empty());
    h.feed("gap", result("cron turn"));
    h.wrote("gap", 1).await;
    assert_eq!(adopter.done().as_deref(), Some("cron turn"));
    h.feed("gap", result("mine"));
    send.await.unwrap();

    // A wake that opens no turn holds the send only for the recorded gap.
    h.stub("none");
    h.feed("none", fire);
    h.pp("none", |pp| *pp.background.as_mut().unwrap().wake_queued_at.as_mut().unwrap() -= 1_800);
    let _send = h.send("none", "msg", &Tape::new());
    pause(30).await;
    assert!(h.broker.written("none").is_empty());
    h.wrote("none", 1).await;

    h.stub("idle");
    let _send = h.send("idle", "msg", &Tape::new());
    h.wrote("idle", 1).await;
}

/// `claude-code-waits-cli-turn`: a Stop on a parked send.
#[tokio::test(flavor = "multi_thread")]
async fn a_stop_on_a_parked_send_stops_the_turn_it_waited_behind() {
    let h = H::new();
    h.stub("p");
    let adopter = adopting(&h);
    h.feed("p", init());
    h.feed("p", said("working"));
    let sent = Tape::new();
    let send = h.send("p", "msg", &sent);
    pause(30).await;
    h.abort("p", AbortReason::User).await;
    assert!(send.await.unwrap().not_sent);
    assert_eq!((sent.count("onAborted"), adopter.count("onAborted")), (1, 1));
    assert_eq!(h.broker.signals("p"), ["SIGINT"]);
    h.feed("p", said("still working"));
    assert_eq!(wakes(&h), 1);

    // Behind a wake with no turn yet, the idle CLI is not signalled.
    h.stub("q");
    h.feed("q", json!({ "type": "command_lifecycle", "state": "started", "command_uuid": "cron-3" }));
    let sent = Tape::new();
    let send = h.send("q", "msg", &sent);
    pause(30).await;
    h.abort("q", AbortReason::User).await;
    assert!(send.await.unwrap().not_sent);
    assert!(h.broker.signals("q").is_empty() && h.broker.written("q").is_empty());
}

/// `claude-code-turn-release`.
#[tokio::test(flavor = "multi_thread")]
async fn every_end_of_a_turn_releases_it_once() {
    let h = H::new();
    let released = |h: &H, key: &str| lock(&h.obs.released).iter().filter(|k| *k == key).count();
    for key in ["done", "exit", "route", "stale"] {
        h.stub(key);
        h.p.register_stream_handler(key, sink(&Tape::new()));
    }
    h.feed("done", result("ok"));
    h.pp("exit", |pp| pp.aborting = true);
    h.close("exit", Some(143));
    h.p.unregister_stream_handler("route", None);
    h.p.unregister_stream_handler("route", None);
    h.p.unregister_stream_handler("stale", Some(&sink(&Tape::new())));
    assert_eq!(["done", "exit", "route", "stale"].map(|k| released(&h, k)), [1, 1, 1, 0]);
    assert!(!h.p.is_turn_process_alive("done") && h.p.is_turn_process_alive("stale"));
}

/// A yes with nothing held left the row opened for the wake empty and open.
#[tokio::test(flavor = "multi_thread")]
async fn adoption_with_nothing_held_is_refused() {
    let h = H::new();
    h.stub("w");
    pending_answer(&h);
    let t = Tape::new();
    assert!(!h.p.adopt_woken_turn("w", sink(&t), None));
    assert!(h.pp("w", |pp| pp.stream_handler.is_none()));
}

/// An adoption slower than the bound loses no whole event, only live previews.
#[tokio::test(flavor = "multi_thread")]
async fn a_late_adoption_gets_every_whole_event() {
    let h = H::new();
    h.stub("w");
    pending_answer(&h);
    for _ in 0..250 {
        h.feed("w", said("x"));
        h.feed("w", json!({ "type": "stream_event", "event": { "type": "content_block_delta" } }));
    }
    let t = Tape::new();
    assert!(h.p.adopt_woken_turn("w", sink(&t), None));
    assert_eq!(t.text().len(), 250);
}
