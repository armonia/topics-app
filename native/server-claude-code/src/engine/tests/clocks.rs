//! The clocks that may kill a child: idle reaper, lifetime cap, config changes.

use std::sync::Arc;

use super::harness::*;
use crate::turn::background_work::BACKGROUND_WORK_CAP_MS;
use crate::turn::persistent_process::{KillCause, OwedChange};

fn short() -> H {
    H::with(|o| o.timing.inactivity_ms = 20)
}

fn reap(h: &H, key: &str) {
    h.rec(key, |rec| h.inner().reset_inactivity(rec));
}

fn cap(h: &H, key: &str, ms: u64, rearm: u64, wedged: u64) {
    h.rec(key, |rec| h.inner().arm_lifetime(rec, ms, rearm, wedged));
}

fn tape(h: &H, key: &str) -> Arc<Tape> {
    let t = Tape::new();
    h.pp(key, |pp| pp.stream_handler = Some(sink(&t)));
    t
}

/// The recorded session up to its first result, or past it to the end.
fn fold(h: &H, key: &str, work_over: bool) {
    let events = recorded_background();
    let first = events.iter().position(|e| e["type"] == "result").unwrap();
    let range = if work_over { first + 1..events.len() } else { 0..first + 1 };
    events[range].iter().for_each(|e| h.feed(key, e.clone()));
    h.pp(key, |pp| {
        pp.woken_buffer = None;
        pp.declined_turn = false;
        pp.stream_handler = None;
    });
}

/// `claude-code-inactivity` (a)(b)(c): never during a turn, re-armed after.
#[tokio::test(flavor = "multi_thread")]
async fn the_reaper_is_off_during_a_turn_and_rearmed_after() {
    let h = H::new();
    for (key, end) in [("ok", "result"), ("stop", "abort"), ("dead", "exit")] {
        h.stub(key);
        reap(&h, key);
        let t = Tape::new();
        let send = h.send(key, "hi", &t);
        h.wrote(key, 1).await;
        assert!(h.pp(key, |pp| pp.inactivity_timer.is_none()), "{key}");
        match end {
            "result" => h.feed(key, result("ok")),
            "abort" => h.abort(key, AbortReason::User).await,
            _ => h.broker.exit(key, Some(1)),
        }
        send.await.unwrap();
        if end == "exit" {
            assert!(!h.pooled(key));
        } else {
            assert!(h.pp(key, |pp| pp.inactivity_timer.is_some()), "{key}");
        }
    }
}

/// `claude-code-inactivity` (d), `claude-code-ask-clocks`: streaming, held, waiting on a person.
#[tokio::test(flavor = "multi_thread")]
async fn the_reaper_leaves_a_busy_child_alone() {
    let h = short();
    for key in ["driven", "declined", "woken", "asked"] {
        h.stub(key);
        match key {
            "driven" => drop(tape(&h, key)),
            "declined" => h.pp(key, |pp| pp.declined_turn = true),
            "woken" => h.pp(key, |pp| pp.woken_buffer = Some(Vec::new())),
            _ => h.host.hold(key),
        }
        reap(&h, key);
    }
    pause(80).await;
    for key in ["driven", "declined", "woken", "asked"] {
        assert_eq!(h.broker.kills(key), 0, "{key}");
    }
    h.host.release("asked");
    until("the reap", || h.broker.kills("asked") == 1).await;
    assert!(!h.pooled("asked"));
    assert!(lock(&h.obs.ended).contains(&("asked".into(), "reaper", false)));
}

/// `claude-code-ask-clocks`: an orphaned timer leaves the successor alone.
#[tokio::test(flavor = "multi_thread")]
async fn an_orphaned_clock_does_not_touch_the_successor() {
    let h = short();
    let old = h.stub("o");
    reap(&h, "o");
    cap(&h, "o", 20, 10, 10);
    let new = {
        let mut st = h.inner().lock();
        let id = h.inner().adopt_broker_process(&mut st, "o");
        st.pool.insert("o".into(), id);
        if let Some(rec) = st.recs.get_mut(&old) {
            rec.holds += 1;
        }
        id
    };
    pause(80).await;
    assert_eq!((h.broker.kills("o"), h.inner().lock().pool.get("o") == Some(&new)), (0, true));
}

/// `claude-code-inactivity` (f): background work holds the reaper until it is over or stale.
#[tokio::test(flavor = "multi_thread")]
async fn background_work_holds_the_reaper() {
    let h = short();
    h.stub("bg");
    fold(&h, "bg", false);
    reap(&h, "bg");
    pause(60).await;
    assert_eq!(h.broker.kills("bg"), 0);
    assert!(h.p.has_background_work("bg"));
    h.pp("bg", |pp| pp.background.as_mut().unwrap().last_signal_at = now() - 45 * 60_000);
    pause(60).await;
    assert_eq!((h.broker.kills("bg"), h.p.has_background_work("bg")), (0, true));
    fold(&h, "bg", true);
    assert!(!h.p.has_background_work("bg"));
    reap(&h, "bg");
    until("the reap", || h.broker.kills("bg") == 1).await;
}

/// `claude-code-background-clocks`: two hours without news, said once.
#[tokio::test(flavor = "multi_thread")]
async fn silent_work_is_closed_and_said() {
    let h = short();
    h.stub("c");
    fold(&h, "c", false);
    h.pp("c", |pp| pp.background.as_mut().unwrap().last_signal_at = now() - BACKGROUND_WORK_CAP_MS - 1);
    reap(&h, "c");
    until("the reap", || h.broker.kills("c") == 1).await;
    let closed = lock(&h.obs.closed).clone();
    assert_eq!(closed.len(), 1);
    assert_eq!((closed[0].1.len(), closed[0].2), (3, "silent"));
    assert!(closed[0].1.iter().any(|t| t == "tick counter loop"));
}

/// `claude-code-background-clocks`: the stall judge and the watchdog close it too.
#[tokio::test(flavor = "multi_thread")]
async fn a_clocks_stop_takes_the_listed_work() {
    let h = H::new();
    h.stub("stall");
    fold(&h, "stall", false);
    h.pp("stall", |pp| pp.background.as_mut().unwrap().last_signal_at = now() - BACKGROUND_WORK_CAP_MS - 1);
    h.abort("stall", AbortReason::Stall).await;
    h.kill("stall", KillCause::Idle);
    h.stub("dog");
    fold(&h, "dog", false);
    h.kill("dog", KillCause::Watchdog);
    let why: Vec<_> = lock(&h.obs.closed).iter().map(|c| (c.0.clone(), c.2)).collect();
    assert_eq!(why, [("stall".to_owned(), "silent"), ("dog".to_owned(), "stuck-turn")]);
}

fn cron(h: &H, key: &str, armed_at: i64) {
    let at = topics_server_core::js::iso_time(armed_at);
    h.feed(key, tool_use("toolu_cron", "CronCreate", json!({ "cron": "*/20 * * * *", "prompt": "check", "recurring": true })));
    h.feed(key, json!({
        "type": "user", "timestamp": at,
        "message": { "content": [{ "type": "tool_result", "tool_use_id": "toolu_cron", "content": "Scheduled" }] },
        "tool_use_result": { "id": "c1", "humanSchedule": "*/20 * * * *", "recurring": true, "durable": false },
    }));
    h.pp(key, |pp| {
        pp.woken_buffer = None;
        pp.declined_turn = false;
        pp.stream_handler = None;
    });
}

/// `claude-code-inactivity`, `claude-code-background-clocks`: an armed cron, two hours from arming.
#[tokio::test(flavor = "multi_thread")]
async fn a_session_cron_holds_the_reaper_for_two_hours() {
    let h = short();
    h.stub("young");
    cron(&h, "young", now() - 20 * 60_000);
    assert_eq!(h.p.background_state("young"), crate::api::BackgroundState::Running);
    reap(&h, "young");
    h.stub("old");
    cron(&h, "old", now() - BACKGROUND_WORK_CAP_MS - 1);
    assert_eq!(h.p.background_state("old"), crate::api::BackgroundState::None);
    reap(&h, "old");
    until("the reap", || h.broker.kills("old") == 1).await;
    assert_eq!(h.broker.kills("young"), 0);
    assert_eq!(lock(&h.obs.closed).clone(), [("old".to_owned(), vec!["*/20 * * * * (cron)".to_owned()], "silent", true)]);
    // A wedged turn under an armed cron is still recycled by the cap.
    let _t = tape(&h, "young");
    h.pp("young", |pp| pp.last_event_at = now() - 1_000);
    cap(&h, "young", 20, 10, 100);
    until("the cap", || h.broker.kills("young") == 1).await;
}

/// `claude-code-background-clocks` B1: a wake of a silent Monitor is news.
#[tokio::test(flavor = "multi_thread")]
async fn a_monitor_delivering_is_news() {
    let h = H::new();
    h.stub("m");
    let events = recorded_background();
    fold(&h, "m", false);
    h.pp("m", |pp| pp.background.as_mut().unwrap().last_signal_at = now() - BACKGROUND_WORK_CAP_MS + 30);
    let tick = events.iter().position(|e| e["type"] == "assistant" && e.to_string().contains("Tick-2 fired.")).unwrap();
    let from = (0..=tick).rev().find(|i| events[*i]["subtype"] == "init").unwrap();
    let to = (tick..events.len()).find(|i| events[*i]["type"] == "result").unwrap();
    events[from..=to].iter().for_each(|e| h.feed("m", e.clone()));
    pause(60).await;
    assert!(h.p.has_background_work("m"));
}

/// @covers CCLI-02
/// `claude-code-ask-clocks`: the lifetime cap.
#[tokio::test(flavor = "multi_thread")]
async fn the_cap_waits_for_a_person_and_for_a_turn_in_flight() {
    let h = H::new();
    for key in ["plain", "asked", "turn", "pending"] {
        h.stub(key);
    }
    h.host.hold("asked");
    let _turn = tape(&h, "turn");
    let (tx, rx) = tokio::sync::oneshot::channel();
    h.pp("pending", |pp| pp.pending_send = Some(tx));
    for key in ["plain", "asked", "turn", "pending"] {
        cap(&h, key, 20, 10, 60_000);
    }
    pause(100).await;
    assert_eq!(["plain", "asked", "turn", "pending"].map(|k| h.broker.kills(k)), [1, 0, 0, 0]);
    assert!(!h.pooled("plain"));
    h.host.release("asked");
    h.pp("turn", |pp| pp.stream_handler = None);
    h.pp("pending", |pp| pp.pending_send = None);
    drop(rx);
    until("the caps", || h.broker.kills("asked") + h.broker.kills("turn") + h.broker.kills("pending") == 3).await;
}

/// `claude-code-ask-clocks`: a turn that writes, or was just answered, is not wedged.
#[tokio::test(flavor = "multi_thread")]
async fn the_cap_does_not_count_an_answered_wait_as_silence() {
    let h = H::new();
    h.stub("answered");
    let _t = tape(&h, "answered");
    h.pp("answered", |pp| pp.last_event_at = now() - 5_000);
    h.host.hold("answered");
    cap(&h, "answered", 20, 10, 1_000);
    pause(60).await;
    h.host.release("answered");
    pause(60).await;
    assert_eq!(h.broker.kills("answered"), 0);

    h.stub("writing");
    h.pp("writing", |pp| {
        pp.declined_turn = true;
        pp.last_event_at = now() - 5_000;
    });
    cap(&h, "writing", 40, 10, 1_000);
    for i in 0..20 {
        h.feed("writing", said(&format!("working {i}")));
        pause(5).await;
    }
    assert_eq!(h.broker.kills("writing"), 0);
}

/// `claude-code-ask-clocks`: a wedged turn ends on its handler as a watchdog stop.
#[tokio::test(flavor = "multi_thread")]
async fn a_wedged_turn_killed_by_the_cap_says_so() {
    let h = H::new();
    h.stub("w");
    let t = tape(&h, "w");
    h.pp("w", |pp| pp.last_event_at = now() - 1_000);
    cap(&h, "w", 20, 10, 200);
    until("the cap", || !t.methods().is_empty()).await;
    assert_eq!(t.aborted()[0]["cause"], "watchdog");
    assert!(!h.pooled("w"));
    assert!(lock(&h.obs.ended).contains(&("w".into(), "lifetime-cap", false)));
}

/// `claude-code-inactivity`: the lifetime cap waits for background work too.
#[tokio::test(flavor = "multi_thread")]
async fn the_cap_waits_for_background_work() {
    let h = H::new();
    h.stub("bg");
    fold(&h, "bg", false);
    cap(&h, "bg", 10, 10, 10);
    pause(60).await;
    assert_eq!(h.broker.kills("bg"), 0);
    fold(&h, "bg", true);
    until("the cap", || h.broker.kills("bg") == 1).await;
}

/// `claude-code-inactivity`, `claude-code-ask-clocks`: a config change never kills work.
#[tokio::test(flavor = "multi_thread")]
async fn a_config_change_waits_for_the_turn_and_the_work() {
    let h = H::new();
    let refresh = |key: &str| h.p.refresh_session_config(key, &mut Vec::new());
    assert_eq!(refresh("none"), "none");
    for key in ["pending", "declined", "woken", "bg"] {
        h.stub(key);
    }
    let (tx, _rx) = tokio::sync::oneshot::channel();
    h.pp("pending", |pp| pp.pending_send = Some(tx));
    h.pp("declined", |pp| pp.declined_turn = true);
    h.pp("woken", |pp| pp.woken_buffer = Some(Vec::new()));
    fold(&h, "bg", false);
    assert_eq!(["pending", "declined", "woken"].map(refresh), ["deferred-turn"; 3]);
    assert_eq!(refresh("bg"), "deferred-background");
    assert_eq!(h.broker.kills("bg"), 0);
    h.pp("pending", |pp| pp.pending_send = None);
    assert_eq!(refresh("pending"), "applied");
    // The change it was too busy to take is applied at the next idle send.
    let busy = h.inner().get_or_create(&mut h.inner().lock(), "bg").unwrap();
    assert_eq!(h.broker.kills("bg"), 0);
    fold(&h, "bg", true);
    let fresh = h.inner().get_or_create(&mut h.inner().lock(), "bg").unwrap();
    assert!(fresh != busy && h.broker.kills("bg") == 1);
}

/// `deferred-turn`: the owed change is said once, when the turn's work appears,
/// and only what the running child lacks is owed.
#[tokio::test(flavor = "multi_thread")]
async fn a_change_owed_by_a_turn_is_said_when_its_work_appears() {
    let h = H::new();
    h.stub("o");
    let db = topics_server_core::rusqlite::Connection::open(&h.db).unwrap();
    db.execute("INSERT INTO topics (session_key, effort, autonomy_level) VALUES ('o', 'high', 'ask')", []).unwrap();
    let _t = tape(&h, "o");
    h.pp("o", |pp| {
        pp.spawned_with = Some(crate::turn::persistent_process::SpawnedWith { autonomy: Some("ask".into()), model: None, effort: None })
    });
    let mut owed = vec![OwedChange::Autonomy, OwedChange::Effort];
    assert_eq!(h.p.refresh_session_config("o", &mut owed), "deferred-turn");
    assert_eq!(owed, [OwedChange::Effort]);
    assert!(lock(&h.obs.owed).is_empty());
    let task = json!({ "type": "system", "subtype": "background_tasks_changed", "tasks": [{ "task_id": "b", "task_type": "local_bash", "description": "x" }] });
    h.feed("o", task.clone());
    h.feed("o", task);
    assert_eq!(lock(&h.obs.owed).clone(), [("o".to_owned(), vec![OwedChange::Effort])]);
}

/// `claude-code-ask-clocks`: `/clear` leaves no question behind.
#[tokio::test(flavor = "multi_thread")]
async fn reset_releases_the_persons_hold() {
    let h = H::new();
    h.stub("c");
    h.host.hold("c");
    h.p.reset_session("c").await;
    assert!(!h.host.is_human_hold("c") && !h.pooled("c"));
}
