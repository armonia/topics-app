//! The cases of the Bun tests of the sub-agents, on the Rust code with a paused
//! clock (`native-subagent*.test.ts`), plus the timers.

mod subagent_support;

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use subagent_support::*;
use topics_server_core::js;
use topics_server_core::rusqlite::Connection;
use topics_server_native_agent::api::{AbortSignal, StopCause, TurnEnd, TurnEndInfo};
use topics_server_native_agent::ports::SubagentStore;
use topics_server_native_agent::subagent::types::*;
use topics_server_native_agent::subagent::*;

struct Dir(PathBuf);

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn database() -> (Dir, PathBuf) {
    static N: AtomicU32 = AtomicU32::new(0);
    // Windows gives a process number again at once, and keeps a folder whose database is still open.
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("subagent-{}-{now}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("t.db");
    Connection::open(&path).unwrap().execute_batch(&format!("PRAGMA journal_mode = WAL; {SCHEMA}")).unwrap();
    (Dir(dir), path)
}

fn setup(timings: Timings) -> (Dir, Rig) {
    let (dir, path) = database();
    let rig = rig(&path, timings, Arc::new(TokioClock::default()));
    (dir, rig)
}

async fn settle(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

fn add_child(r: &Rig, id: &str, key: &str, parent: &str, state: &str) {
    r.fake.store.exec(
        "INSERT INTO subagents (id, parent_session_key, name, cwd, created_at, runtime, session_key, state) VALUES (?, ?, ?, '/p', ?, 'topics', ?, ?)",
        &[&id, &parent, &id, &js::iso_time(js::now_ms()), &key, &state],
    );
}

fn add_message(r: &Rig, key: &str, cents: f64, age_ms: i64) {
    static N: AtomicU32 = AtomicU32::new(0);
    let id = format!("m{}", N.fetch_add(1, Ordering::Relaxed));
    r.fake.store.exec(
        "INSERT INTO messages (id, session_key, role, content, timestamp, cost_cents) VALUES (?, ?, 'assistant', 'x', ?, ?)",
        &[&id, &key, &js::iso_time(js::now_ms() - age_ms), &cents],
    );
}

fn spawn(r: &Rig, id: &str, cwd: &str) -> String {
    let spawn = NativeSpawn {
        id: id.into(),
        parent_session_key: "topic:parent-chat".into(),
        name: id.into(),
        prompt: "work".into(),
        cwd: cwd.into(),
        model: Some("claude-sonnet-5-5".into()),
        sender: Some(json!({ "sessionKey": "topic:parent-chat" })),
        ..NativeSpawn::default()
    };
    r.subagents.spawn_native_child(&spawn).unwrap().0
}

fn notices(r: &Rig) -> Vec<Value> {
    lock(&r.fake.world).notices.clone()
}

fn state_of(r: &Rig, id: &str) -> String {
    r.fake.store.get(id).map(|row| row.state).unwrap_or_default()
}

fn caps_of(unit: Option<CapUnit>, child: f64, chain: f64, parent: f64) -> Option<SpendCaps> {
    Some(SpendCaps { unit, child, chain, parent: Some(parent) })
}

#[tokio::test(start_paused = true)]
async fn ceilings_and_units() {
    let (_d, r) = setup(Timings::default());
    add_child(&r, "c1", "topic:cap-c1", "topic:cap-chat", "running");
    add_message(&r, "topic:cap-c1", 100.0, 0);
    let verdict = |key: &str, caps| r.spend.verdict(key, caps).unwrap();
    assert!(!verdict("topic:cap-c1", caps_of(None, 5.0, 0.0, 0.0)).over);
    add_message(&r, "topic:cap-c1", 600.0, 0);
    assert!(verdict("topic:cap-c1", caps_of(None, 5.0, 0.0, 0.0)).detail.contains("ceiling"));
    add_child(&r, "g1", "topic:cap-g1", "topic:cap-c1", "running");
    add_message(&r, "topic:cap-g1", 5000.0, 0);
    assert!(verdict("topic:cap-g1", caps_of(None, 0.0, 20.0, 0.0)).detail.contains("chain"));
    add_child(&r, "u", "topic:cur", "topic:u-mother", "running");
    read_quota(&r);
    add_turn(&r, "topic:cur", 1000.0, 2_500.0);
    let pct = verdict("topic:cur", caps_of(Some(CapUnit::Pct), 2.0, 0.0, 0.0)).detail;
    assert!(pct.contains("2.5% of the week") && pct.contains("ceiling 2%") && !pct.contains('$'));
    assert!(!verdict("topic:cur", caps_of(Some(CapUnit::Pct), 3.0, 0.0, 0.0)).over);
    add_child(&r, "par", "topic:par", "topic:u-par", "running");
    add_turn(&r, "topic:par", 2000.0, 5_000.0);
    let parent = caps_of(Some(CapUnit::Pct), 0.0, 0.0, 4.0);
    assert!(verdict("topic:par", parent).detail.contains("per parent chat in 24 hours"));
    assert_eq!(r.spend.raise("topic:u-par").await.unwrap(), 1);
    assert!(!verdict("topic:par", parent).over);
    add_child(&r, "old", "topic:old", "topic:quiet", "running");
    add_message(&r, "topic:old", 9000.0, 3 * 86_400_000);
    assert!(!verdict("topic:old", caps_of(None, 0.0, 0.0, 50.0)).over);
}

/// The first look at the spend comes at once: the slowest machine, where every other task waits.
struct WatchFirst {
    clock: TokioClock,
    looked: std::sync::atomic::AtomicBool,
}

const WATCH_MS: u64 = 4321;

impl Clock for WatchFirst {
    fn now_ms(&self) -> i64 {
        self.clock.now_ms()
    }

    fn sleep(&self, ms: u64) -> Sleep {
        if ms == WATCH_MS && !self.looked.swap(true, Ordering::SeqCst) {
            return Box::pin(std::future::ready(()));
        }
        self.clock.sleep(ms)
    }
}

/// @covers SUBAGENT-39
#[tokio::test(start_paused = true)]
async fn a_child_refused_by_the_ceiling_is_not_also_stopped_by_it() {
    let (_d, path) = database();
    let clock = WatchFirst { clock: TokioClock::default(), looked: false.into() };
    let r = rig(&path, Timings { spend_watch_ms: Some(WATCH_MS), ..Timings::default() }, Arc::new(clock));
    r.fake.store.exec("UPDATE app_settings SET subagent_cap_unit = 'currency', subagent_child_cap = 0, subagent_chain_cap = 0, subagent_parent_cap = 5", &[]);
    add_child(&r, "spent", "topic:spent", "topic:parent-chat", "retired");
    add_message(&r, "topic:spent", 900.0, 0);
    spawn(&r, "refused-1", "/p");
    settle(200).await;
    assert_eq!(state_of(&r, "refused-1"), "retired");
    let told = notices(&r);
    assert_eq!(told.len(), 1, "{told:?}");
    assert!(told[0]["outcome"]["reason"]["detail"].as_str().is_some_and(|d| d.contains("per parent chat in 24 hours")), "{told:?}");
}

#[tokio::test(start_paused = true)]
async fn what_a_node_child_spent_counts_in_the_ceiling_of_its_parent() {
    let (_d, r) = setup(Timings::default());
    r.fake.store.exec("UPDATE app_settings SET subagent_cap_unit = 'currency', subagent_child_cap = 0, subagent_chain_cap = 0, subagent_parent_cap = 5", &[]);
    add_child(&r, "far", "topic:far", "topic:mother", "running");
    r.fake.store.exec("UPDATE subagents SET session_key = NULL WHERE id = 'far'", &[]);
    assert!(!r.spend.spawn_verdict("topic:mother").unwrap().over);
    let usage = RemoteRunUsage { tokens: 200_000.0, cache_read_tokens: 1_000_000.0, cost_cents: 900.0 };
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE subagent_remote_spend (subagent_id TEXT, at INTEGER, cents INTEGER, tokens INTEGER, cache_read_tokens INTEGER, run_id TEXT)").unwrap();
    // The report is absolute: the same one twice files one row, a higher one the rise.
    for (cost_cents, rows, cents) in [(900.0, 1, 900), (900.0, 1, 900), (950.0, 2, 950)] {
        record_remote_child_spend(&db, "far", RemoteRunUsage { cost_cents, ..usage }, 1, None).unwrap();
        let found: (i64, i64) = db.query_row("SELECT COUNT(*), SUM(cents) FROM subagent_remote_spend", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(found, (rows, cents));
    }
    r.fake.store.exec("INSERT INTO subagent_remote_spend VALUES ('far', 9000000000000, 900, 200000, 1000000, NULL)", &[]);
    let over = r.spend.spawn_verdict("topic:mother").unwrap();
    assert!(over.over && over.detail.contains("per parent chat in 24 hours"), "{}", over.detail);
    r.spend.raise("topic:mother").await.unwrap();
    assert!(!r.spend.spawn_verdict("topic:mother").unwrap().over);
}

#[tokio::test(start_paused = true)]
async fn caps_come_from_env_then_settings_then_defaults() {
    let (_d, r) = setup(Timings::default());
    assert_eq!(r.spend.caps().unwrap(), SpendCaps { unit: Some(CapUnit::Pct), child: 4.0, chain: 10.0, parent: Some(12.0) });
    r.fake.store.exec("UPDATE app_settings SET subagent_cap_unit = 'currency', subagent_parent_cap = 80", &[]);
    assert_eq!(r.spend.caps().unwrap(), SpendCaps { unit: Some(CapUnit::Currency), child: 15.0, chain: 40.0, parent: Some(80.0) });
    lock(&r.env).insert("TOPICS_SUBAGENT_CAP_UNIT".into(), "points".into());
    lock(&r.env).insert("TOPICS_SUBAGENT_CAP_PCT".into(), "7".into());
    assert_eq!(r.spend.caps().unwrap().child, 7.0);
}

/// @covers SUBAGENT-04, SUBAGENT-19, SUBAGENT-22, SUBAGENT-37
#[tokio::test(start_paused = true)]
async fn a_spawned_child_files_its_turn_and_tells_the_parent() {
    let (_d, r) = setup(Timings::default());
    lock(&r.fake.world).route.cents = 120.0;
    let key = spawn(&r, "flow-ledger", "/work/darkroom");
    assert_eq!(state_of(&r, "flow-ledger"), "running");
    settle(50).await;
    r.fake.finish(&key, TurnEnd::EndTurn, None, None);
    settle(500).await;
    assert_eq!(notices(&r)[0]["outcome"]["status"], "completed");
    let usage = lock(&r.fake.world).usage.clone();
    assert_eq!((usage.len(), usage[0].project_path.as_deref(), usage[0].purpose), (1, Some("/work/darkroom"), "subagent"));
    assert_eq!(state_of(&r, "flow-ledger"), "retired");
    assert_eq!(lock(&r.fake.world).archived, [key]);
}

#[tokio::test(start_paused = true)]
async fn the_spend_watch_stops_a_child_past_its_ceiling() {
    let (_d, r) = setup(Timings { spend_watch_ms: Some(20), ..Timings::default() });
    lock(&r.env).insert("TOPICS_SUBAGENT_CAP_USD".into(), "0.5".into());
    lock(&r.fake.world).route.cents = 300.0;
    spawn(&r, "flow-cap", "/w");
    settle(2000).await;
    let n = notices(&r);
    assert_eq!(n.len(), 1);
    assert_eq!(n[0]["outcome"]["status"], "failed");
    assert!(n[0]["outcome"]["reason"]["detail"].as_str().unwrap().contains("sub-agent ceiling per sub-agent"));
    assert!(n[0].get("stoppedByParent").is_none());
}

/// @covers SUBAGENT-39
/// A turn the chat opened by itself (a finished command wakes it) is held to the
/// ceiling while it runs (SUBAGENT-39); a person's own message is theirs to spend.
#[tokio::test(start_paused = true)]
async fn the_spend_watch_covers_a_turn_nobody_drives() {
    for (by_person, aborts) in [(false, 1), (true, 0)] {
        let (_d, r) = setup(Timings { spend_watch_ms: Some(20), ..Timings::default() });
        lock(&r.env).insert("TOPICS_SUBAGENT_CAP_USD".into(), "0.5".into());
        add_child(&r, "woken", "topic:woken", "topic:parent-chat", "running");
        lock(&r.fake.world).busy.insert("topic:woken".into());
        r.subagents.on_turn_start("topic:woken", "u1", by_person, None).unwrap();
        r.fake.engine_turn("topic:woken", "u1", "[woken]", 300.0);
        settle(200).await;
        assert_eq!(lock(&r.fake.world).aborts.len(), aborts, "by a person: {by_person}");
        lock(&r.fake.world).busy.clear();
        r.subagents.on_turn_end("topic:woken", &TurnEndInfo { end: TurnEnd::Cancelled, cause: Some(StopCause::User), detail: None, turn_id: Some("u1".into()) });
        settle(500).await;
        let n = notices(&r);
        assert_eq!(n.len(), 1);
        assert_eq!(n[0]["outcome"]["status"], if by_person { "stopped" } else { "failed" });
    }
}

/// While the task waits its place, a message somebody writes in the chat is not
/// the child's turn: the parent hears of the task alone.
#[tokio::test(start_paused = true)]
async fn a_turn_opened_while_the_task_is_in_line_reports_nothing() {
    let (_d, r) = setup(Timings::default());
    let key = spawn(&r, "in-line", "/w");
    let driven = lock(&r.fake.world).streams[&key].0.clone();
    r.subagents.note_task_in_line(&key);
    r.subagents.on_turn_start(&key, "u1", true, None).unwrap();
    r.subagents.on_turn_end(&key, &TurnEndInfo { end: TurnEnd::EndTurn, cause: None, detail: None, turn_id: Some("u1".into()) });
    settle(500).await;
    assert!(notices(&r).is_empty());
    r.subagents.on_turn_start(&key, &driven, false, Some(&driven)).unwrap();
    r.fake.finish(&key, TurnEnd::EndTurn, None, None);
    settle(500).await;
    assert_eq!(notices(&r).len(), 1);
}

/// A retired child resumed while every seat is taken: the caller is answered at once, so
/// it has no reason to send the same task again.
///
/// @covers SUBAGENT-18
#[tokio::test(start_paused = true)]
async fn a_send_that_waits_its_place_is_answered_at_once() {
    let (_d, r) = setup(Timings::default());
    let key = spawn(&r, "queued-kid", "/w");
    settle(10).await;
    r.fake.finish(&key, TurnEnd::EndTurn, None, None);
    settle(500).await;
    lock(&r.fake.world).route = Route { mode: "line".into(), ..Route::default() };
    let row = r.fake.store.get("queued-kid").unwrap();
    let sent = tokio::time::timeout(Duration::from_secs(1), r.subagents.send_to_native_child(&row, "more", None)).await;
    assert!(sent.expect("the send is answered while the task is in line").is_ok());
    assert_eq!(lock(&r.fake.world).chat_calls, 2);
}

#[tokio::test(start_paused = true)]
async fn a_spent_chat_starts_no_other_child() {
    let (_d, r) = setup(Timings::default());
    lock(&r.env).insert("TOPICS_SUBAGENT_PARENT_CAP_USD".into(), "1".into());
    add_child(&r, "sib", "topic:sib", "topic:parent-chat", "retired");
    add_message(&r, "topic:sib", 500.0, 0);
    spawn(&r, "refused", "/w");
    settle(500).await;
    let n = notices(&r);
    assert_eq!(n[0]["outcome"]["status"], "failed");
    assert!(n[0]["outcome"].to_string().contains("parent chat"));
    assert_eq!(lock(&r.fake.world).chat_calls, 0);
}

#[tokio::test(start_paused = true)]
async fn a_send_while_working_is_refused_and_a_refusal_leaves_the_child_as_it_was() {
    let (_d, r) = setup(Timings::default());
    let key = spawn(&r, "send-kid-1", "/w");
    settle(10).await;
    let row = r.fake.store.get("send-kid-1").unwrap();
    assert_eq!(r.subagents.send_to_native_child(&row, "more", None).await.unwrap_err().0, 409);
    r.fake.finish(&key, TurnEnd::EndTurn, None, None);
    settle(500).await;
    lock(&r.fake.world).route = Route { mode: "refuse".into(), status: 409, error: Some("turn in flight".into()), cents: 0.0 };
    let row = r.fake.store.get("send-kid-1").unwrap();
    let refused = r.subagents.send_to_native_child(&row, "more", None).await.unwrap_err();
    assert_eq!(refused, (409, "the chat route answered 409: turn in flight".into()));
    assert_eq!(state_of(&r, "send-kid-1"), "retired");
    lock(&r.fake.world).route = Route { mode: "turn".into(), ..Route::default() };
    let row = r.fake.store.get("send-kid-1").unwrap();
    let steering = json!({ "sessionKey": "topic:parent-chat", "sourceMessageId": "turn" });
    assert_eq!(r.subagents.send_to_native_child(&row, "again", Some(&steering)).await, Ok(Sent { resumed: true, queued: false }));
    // Every prompt of a child says which session wrote it (CHAT-AGENTMSG-02).
    let senders = lock(&r.fake.world).senders.clone();
    assert_eq!((&senders[0], senders.last()), (&Some(json!({ "sessionKey": "topic:parent-chat" })), Some(&Some(steering))));
}

/// A message that waits its place is answered at once (SUBAGENT-43): the caller
/// does not read the wait as a failure and send it again.
/// @covers SUBAGENT-43
#[tokio::test(start_paused = true)]
async fn a_send_over_the_machine_ceiling_is_answered_at_once_and_goes_out_once() {
    for refused in [false, true] {
        let (_d, r) = setup(Timings::default());
        let key = spawn(&r, "queued-kid", "/w");
        settle(10).await;
        r.fake.finish(&key, TurnEnd::EndTurn, None, None);
        settle(500).await;
        let (place, line) = tokio::sync::oneshot::channel();
        lock(&r.fake.world).line = Some(line);
        let row = r.fake.store.get("queued-kid").unwrap();
        // No place yet: the answer does not wait for one.
        let sent = tokio::time::timeout(std::time::Duration::from_secs(45), r.subagents.send_to_native_child(&row, "more", None)).await;
        assert_eq!(sent.expect("answered while still in line"), Ok(Sent { resumed: true, queued: true }));
        assert_eq!(r.subagents.send_to_native_child(&row, "more", None).await.unwrap_err().0, 409);
        assert_eq!(notices(&r).len(), 1);
        if refused {
            let no = topics_server_native_agent::ports::RouteResponse { status: 410, error: Some("gone".into()), stream: None };
            assert!(place.send(Ok(Some(no))).is_ok());
        } else {
            let turn = lock(&r.fake.world).streams[&key].0.clone();
            r.subagents.on_turn_start(&key, &turn, false, Some(&turn)).unwrap();
            r.fake.engine_turn(&key, &turn, "more", 0.0);
            let opened = topics_server_native_agent::ports::RouteResponse { status: 200, error: None, stream: None };
            assert!(place.send(Ok(Some(opened))).is_ok());
            let end = TurnEndInfo { end: TurnEnd::EndTurn, cause: None, detail: None, turn_id: Some(turn) };
            r.subagents.on_turn_end(&key, &end);
        }
        settle(1_000).await;
        let n = notices(&r);
        assert_eq!(n.len(), 2, "the parent hears how the queued message ended");
        assert_eq!(n[1]["outcome"]["status"], if refused { "failed" } else { "completed" });
        // The spawn and the one message.
        assert_eq!(lock(&r.fake.world).chat_calls, 2);
    }
}

#[tokio::test(start_paused = true)]
async fn a_stop_reports_once_and_a_shutdown_leaves_the_turn_for_the_boot() {
    let (_d, r) = setup(Timings::default());
    spawn(&r, "stop-kid", "/w");
    settle(10).await;
    let row = r.fake.store.get("stop-kid").unwrap();
    r.subagents.stop_native_child(&row, false).await.unwrap();
    settle(500).await;
    let n = notices(&r);
    assert_eq!((n.len(), &n[0]["stoppedByParent"]), (1, &json!(true)));

    let (_d2, r) = setup(Timings::default());
    let key = spawn(&r, "cut-kid", "/w");
    settle(10).await;
    r.fake.finish(&key, TurnEnd::Cancelled, Some(StopCause::ServerShutdown), None);
    settle(500).await;
    assert!(notices(&r).is_empty());
    r.subagents.reset();
    r.subagents.adopt_native_children_at_boot(Some(5_000), Some(100)).await;
    assert_eq!(notices(&r)[0]["outcome"]["status"], "lost");
}

#[tokio::test(start_paused = true)]
async fn a_waiting_child_is_closed_when_its_work_ends_or_at_the_deadline() {
    let (_d, r) = setup(Timings { wait_poll_ms: Some(1_000), wait_deadline_ms: Some(3_600_000), ..Timings::default() });
    let key = spawn(&r, "waiting", "/w");
    lock(&r.fake.world).background.insert(key.clone());
    settle(10).await;
    r.fake.finish(&key, TurnEnd::EndTurn, None, None);
    settle(5_000).await;
    assert_eq!((state_of(&r, "waiting").as_str(), r.runtime.child_phase("waiting")), ("running", Some(Phase::WaitingResults)));
    settle(3_600_000).await;
    let n = notices(&r);
    assert_eq!(n[1]["outcome"]["reason"]["detail"], "1 h, waiting for background commands of its own");
    assert_eq!(state_of(&r, "waiting"), "retired");
}

/// "Wake me when the pull request is done" ends the turn, not the child.
#[tokio::test(start_paused = true)]
async fn a_child_that_asked_to_be_woken_keeps_its_chat_until_then() {
    let (_d, r) = setup(Timings { wait_poll_ms: Some(1_000), wait_deadline_ms: Some(3_600_000), ..Timings::default() });
    let keys = ["woken", "forgotten"].map(|name| spawn(&r, name, "/w"));
    lock(&r.fake.world).waits.extend(keys.clone());
    settle(10).await;
    for key in &keys {
        r.fake.finish(key, TurnEnd::EndTurn, None, None);
    }
    settle(5_000).await;
    for name in ["woken", "forgotten"] {
        assert_eq!((state_of(&r, name).as_str(), r.runtime.child_phase(name)), ("running", Some(Phase::WaitingResults)), "{name}");
    }
    assert!(lock(&r.fake.world).archived.is_empty());
    lock(&r.fake.world).waits.remove(&keys[0]);
    settle(5_000).await;
    assert_eq!((state_of(&r, "woken").as_str(), state_of(&r, "forgotten").as_str()), ("retired", "running"));
    assert_eq!(lock(&r.fake.world).archived, [keys[0].clone()]);
    settle(3_600_000).await;
    assert_eq!(notices(&r).last().unwrap()["outcome"]["reason"]["detail"], "1 h, waiting for an event it asked to be woken for");
    assert_eq!(state_of(&r, "forgotten"), "retired");
}

/// The case of `native-subagents.busy.test.ts`: a refused close does not stop
/// the watch.
#[tokio::test(start_paused = true)]
async fn a_busy_database_does_not_lose_the_close() {
    let (_d, r) = setup(Timings { wait_poll_ms: Some(10), ..Timings::default() });
    add_child(&r, "busy", "topic:busy", "topic:parent", "running");
    r.fake.store.exec("INSERT INTO subagent_reported_turns VALUES ('busy', 't1', 'completed', '2026-01-01T00:00:00Z')", &[]);
    lock(&r.fake.world).background.insert("topic:busy".into());
    r.subagents.adopt_native_children_at_boot(Some(0), Some(1)).await;
    {
        let mut world = lock(&r.fake.world);
        world.topic_busy = 1;
        world.background.clear();
    }
    settle(100).await;
    assert_eq!(state_of(&r, "busy"), "retired");
    assert!(lock(&r.fake.world).logs.iter().any(|l| l.contains("database busy")));
}

#[tokio::test(start_paused = true)]
async fn a_busy_archive_is_tried_again() {
    let (_d, r) = setup(Timings::default());
    let key = spawn(&r, "archive", "/w");
    settle(10).await;
    lock(&r.fake.world).archive_busy = 2;
    r.fake.finish(&key, TurnEnd::EndTurn, None, None);
    settle(500).await;
    assert!(lock(&r.fake.world).archived.is_empty());
    settle(4_000).await;
    assert_eq!(lock(&r.fake.world).archived, [key]);
}

/// `native-subagents.ended-sweep.test.ts`.
#[tokio::test(start_paused = true)]
async fn ended_children_leave_the_sidebar() {
    let (_d, r) = setup(Timings::default());
    let now = js::now_ms();
    let topic = |key: &str, archived: bool| {
        lock(&r.fake.world).topics.insert(key.into(), json!({ "sessionKey": key, "archived": archived }).as_object().unwrap().clone());
    };
    for (id, parent, hours) in [("old", "topic:parent", 30), ("recent", "topic:parent", 2), ("orphan", "topic:gone", 1)] {
        add_child(&r, id, &format!("topic:{id}"), parent, "retired");
        r.fake.store.exec("UPDATE subagents SET ended_at = ? WHERE id = ?", &[&js::iso_time(now - hours * 3_600_000), &id]);
        topic(&format!("topic:{id}"), false);
    }
    topic("topic:parent", false);
    topic("topic:gone", true);
    assert_eq!(r.subagents.archive_ended_child_chats(Some(now)), 2);
    assert_eq!(r.subagents.archive_ended_child_chats(Some(now)), 0);
}

/// SUBAGENT-32: a tab open in a saved layout keeps the chat until it is closed.
#[tokio::test(start_paused = true)]
async fn an_ended_childs_open_tab_keeps_its_chat() {
    let (_d, r) = setup(Timings::default());
    add_child(&r, "watched", "topic:watched", "topic:gone", "retired");
    for (key, archived) in [("topic:watched", false), ("topic:gone", true)] {
        let topic = json!({ "id": key, "sessionKey": key, "archived": archived }).as_object().unwrap().clone();
        lock(&r.fake.world).topics.insert(key.into(), topic);
    }
    let save = |key: &str, layout: serde_json::Value| {
        r.fake.store.exec("INSERT OR REPLACE INTO ui_state (key, value) VALUES (?, ?)", &[&key, &layout.to_string()]);
    };
    for (key, layout) in [
        ("pane-store-v2", json!({ "panes": { "topic:watched": { "topicId": "topic:watched" } } })),
        ("topics-project-panes-abc", json!({ "openChatTopicIds": ["topic:watched"] })),
    ] {
        save(key, layout);
        assert_eq!(r.subagents.archive_ended_child_chats(None), 0, "{key}");
        save(key, json!({ "panes": {}, "openChatTopicIds": [] }));
    }
    assert_eq!(r.subagents.archive_ended_child_chats(None), 1);
}

/// @covers SUBAGENT-13
#[tokio::test(start_paused = true)]
async fn a_foreground_call_takes_the_result_and_a_walked_away_one_takes_nothing() {
    let (_d, r) = setup(Timings::default());
    add_child(&r, "fg", "topic:fg", "topic:p", "running");
    let outcome = Outcome { status: "completed".into(), text: "ok".into(), ..Outcome::default() };
    let report = |turn| r.runtime.report_native_child_turn(("fg", "fg", "/w", "topic:p"), turn, outcome.clone(), None, false);
    r.runtime.hold_foreground("fg", "topic:p", 60_000);
    assert!(r.runtime.awaits_foreground_child("topic:p"));
    assert_eq!(r.runtime.wait_foreground_leg("fg", 100, None).await, ForegroundLeg::Running);
    let signal = AbortSignal::default();
    signal.abort(None);
    assert_eq!(r.runtime.wait_foreground_leg("fg", 100, Some(signal)).await, ForegroundLeg::Running);
    let waiting = r.runtime.clone();
    let call = tokio::spawn(async move { waiting.wait_foreground_leg("fg", 10_000, None).await });
    settle(10).await;
    report(1);
    assert!(matches!(call.await.unwrap(), ForegroundLeg::Done { result } if result.turn == 1));
    assert!(notices(&r).is_empty());
    assert_eq!(r.runtime.wait_foreground_leg("fg", 100, None).await, ForegroundLeg::Released);
    // Nobody collects: the deadline sends it to the parent.
    r.runtime.hold_foreground("fg", "topic:p", 1_000);
    report(2);
    assert_eq!(r.runtime.wake_state("topic:p"), "running");
    settle(2_000).await;
    assert_eq!(notices(&r).len(), 1);
}

#[tokio::test(start_paused = true)]
async fn an_engine_removal_fails_the_open_and_the_cut_turns() {
    let (_d, r) = setup(Timings::default());
    let key = spawn(&r, "gone", "/w");
    settle(10).await;
    r.subagents.engine_removed();
    r.subagents.on_turn_end(&key, &TurnEndInfo { end: TurnEnd::Cancelled, cause: Some(StopCause::ServerShutdown), detail: None, turn_id: None });
    settle(500).await;
    assert_eq!(notices(&r)[0]["outcome"]["reason"]["detail"], "error: the Topics engine was removed");
}

#[tokio::test(start_paused = true)]
async fn the_watch_retires_an_idle_child_and_resends_nothing_without_cause() {
    let (_d, r) = setup(Timings::default());
    add_child(&r, "idle", "unused", "topic:p", "running");
    r.fake.store.exec("UPDATE subagents SET runtime = 'claude-code', session_key = NULL, turns_reported = 1, reported_at = ? WHERE id = 'idle'", &[&js::iso_time(js::now_ms())]);
    let child = ChildRef { id: "idle".into(), name: "idle".into(), cwd: "/p".into(), ..ChildRef::default() };
    {
        let mut world = lock(&r.fake.world);
        world.live = vec![child];
        world.park_ok = true;
    }
    r.runtime.set_child_phase("idle", Phase::Finished);
    r.runtime.start_child_watch();
    settle(60_000).await;
    assert_eq!(state_of(&r, "idle"), "running");
    settle(RETIRE_IDLE_MS as u64).await;
    assert_eq!(state_of(&r, "idle"), "retired");
    assert!(notices(&r).is_empty());
}

#[test]
fn a_hold_can_be_taken_from_a_thread_outside_the_runtime() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let (_d, r) = runtime.block_on(async { setup(Timings::default()) });
    r.runtime.hold_foreground("x", "topic:p", 1_000);
    assert!(r.runtime.awaits_foreground_child("topic:p"));
}

/// A task still in line when the server stopped is sent again at boot, and the
/// column is empty once the chat has opened its turn.
#[tokio::test(start_paused = true)]
async fn a_task_that_never_opened_a_turn_is_sent_again_after_a_restart() {
    let (_d, r) = setup(Timings::default());
    add_child(&r, "q", "topic:queued", "topic:parent-chat", "running");
    r.fake.store.set_queued_prompt("q", Some("do the thing"));
    let subagents = r.subagents.clone();
    let adopting = tokio::spawn(async move { subagents.adopt_native_children_at_boot(Some(0), Some(1)).await });
    settle(50).await;
    assert_eq!(lock(&r.fake.world).chat_calls, 1);
    assert_eq!(lock(&r.fake.world).messages["topic:queued"][0].content, "do the thing");
    assert_eq!(r.fake.store.queued_prompt("q"), None);
    r.fake.finish("topic:queued", TurnEnd::EndTurn, None, None);
    settle(500).await;
    adopting.await.unwrap();
    assert_eq!(notices(&r)[0]["outcome"]["status"], "completed");
}

/// While the route has not answered, the task is on the row.
#[tokio::test(start_paused = true)]
async fn the_task_of_a_child_is_on_its_row_only_until_the_route_answers() {
    let (_d, r) = setup(Timings::default());
    lock(&r.fake.world).route.mode = "throw".into();
    spawn(&r, "lost", "/work/darkroom");
    assert_eq!(r.fake.store.queued_prompt("lost").as_deref(), Some("work"));
    settle(500).await;
    assert_eq!(r.fake.store.queued_prompt("lost"), None);
}

/// What a fresh server reads of a week: 1 point every 1000 of weight.
fn read_quota(r: &Rig) {
    lock(&r.fake.world).quota = Some(vec![(Some(10.0), 10_000.0)]);
}

/// A turn of `tokens` fresh input tokens: their weight is the same figure.
fn add_turn(r: &Rig, key: &str, cents: f64, tokens: f64) {
    add_message(r, key, cents, 0);
    r.fake.store.exec("UPDATE messages SET usage_prompt_tokens = ? WHERE session_key = ? AND cost_cents = ?", &[&tokens, &key, &cents]);
}

#[tokio::test(start_paused = true)]
async fn with_no_quota_reading_there_is_no_verdict() {
    let (_d, r) = setup(Timings::default());
    add_child(&r, "c", "topic:cold", "topic:mother", "running");
    // The figures of 27/12: 265 USD, read as 66% of a week at a made-up 4 USD per point.
    add_turn(&r, "topic:cold", 26_552.0, 1000.0);
    add_child(&r, "far", "topic:far", "topic:mother", "running");
    r.fake.store.exec("UPDATE subagents SET session_key = NULL WHERE id = 'far'", &[]);
    r.fake.store.exec("INSERT INTO subagent_remote_spend VALUES ('far', 9000000000000, 90000, 200000, 1000000)", &[]);
    for unit in [CapUnit::Pct, CapUnit::Points] {
        assert_eq!(r.spend.verdict("topic:cold", caps_of(Some(unit), 1.0, 1.0, 1.0)).unwrap(), CapVerdict::default());
    }
    assert_eq!(r.spend.spawn_verdict("topic:mother").unwrap(), CapVerdict::default());
    // A reading that cannot tell (no rise in the week) is no reading either.
    lock(&r.fake.world).quota = Some(vec![(None, 10_000.0), (Some(0.0), 5.0)]);
    assert_eq!(r.spend.spawn_verdict("topic:mother").unwrap(), CapVerdict::default());
}

#[tokio::test(start_paused = true)]
async fn the_last_good_ratio_is_kept_and_read_again_after_a_restart() {
    let (_d, path) = database();
    let start = || rig(&path, Timings::default(), Arc::new(TokioClock::default()));
    let r = start();
    add_child(&r, "c", "topic:kept", "topic:mother", "running");
    add_turn(&r, "topic:kept", 1.0, 20_000.0);
    let caps = caps_of(Some(CapUnit::Pct), 19.0, 0.0, 0.0);
    read_quota(&r);
    let measured = r.spend.verdict("topic:kept", caps).unwrap();
    assert!(measured.over && measured.detail.contains("20% of the week (ceiling 19%)"), "{}", measured.detail);
    assert!(!r.spend.verdict("topic:kept", caps_of(Some(CapUnit::Pct), 20.0, 0.0, 0.0)).unwrap().over);
    for blind in [None, Some(vec![(None, 10_000.0)])] {
        lock(&r.fake.world).quota = blind;
        assert_eq!(r.spend.verdict("topic:kept", caps).unwrap(), measured);
        // The copy the routes hold is the same memory.
        assert_eq!(r.spend.clone().verdict("topic:kept", caps).unwrap(), measured);
    }
    // A restarted server knows nothing until its first reading of the history.
    let restarted = start();
    assert!(!restarted.spend.verdict("topic:kept", caps).unwrap().over);
    read_quota(&restarted);
    assert_eq!(restarted.spend.verdict("topic:kept", caps).unwrap(), measured);
}

#[tokio::test(start_paused = true)]
async fn the_spend_watch_stops_nobody_before_the_first_reading() {
    let (_d, r) = setup(Timings { spend_watch_ms: Some(20), ..Timings::default() });
    lock(&r.fake.world).route.cents = 26_552.0;
    spawn(&r, "cold-kid", "/w");
    settle(2000).await;
    assert!(notices(&r).is_empty(), "{:?}", notices(&r));
}

/// `capDetail`: a ceiling saved in currency is said in quota, or in tokens while
/// no rate can turn it into quota. Never in money.
#[tokio::test(start_paused = true)]
async fn the_sentence_of_a_currency_ceiling_never_speaks_of_money() {
    let (_d, r) = setup(Timings::default());
    add_child(&r, "c", "topic:money", "topic:mother", "running");
    add_turn(&r, "topic:money", 1000.0, 1_000_000.0);
    let said = || r.spend.verdict("topic:money", caps_of(Some(CapUnit::Currency), 5.0, 0.0, 0.0)).unwrap().detail;
    let head = "sub-agent ceiling per sub-agent, grandchildren included reached";
    let tail = ". To go on, the parent chat can raise it: send_to_agent with raise_cap:true";
    assert_eq!(said(), format!("{head}: 1 M tokens (ceiling ≈500 k tokens){tail}"));
    lock(&r.fake.world).points_per_usd = Some(0.5);
    assert_eq!(said(), format!("{head}: ≈5.0% wk (ceiling ≈2.5% wk){tail}"));
    lock(&r.fake.world).points_per_usd = Some(0.000_5);
    assert_eq!(said(), format!("{head}: <0.01% wk (ceiling <0.01% wk){tail}"));
    // Nothing that can be told: the sentence carries no figure.
    lock(&r.fake.world).points_per_usd = None;
    r.fake.store.exec("UPDATE messages SET usage_prompt_tokens = 0", &[]);
    assert_eq!(said(), format!("{head}{tail}"));
}

/// @covers WORKTREE-20
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_coming_back_holds_no_other_sub_agent() {
    for by_tool in [false, true] {
        let (_dir, r) = setup(Timings::default());
        add_child(&r, "slow", "topic:slow", "topic:parent-chat", "stopped");
        add_child(&r, "other", "topic:other", "topic:parent-chat", "running");
        let (release, waits) = std::sync::mpsc::channel::<()>();
        {
            let topic = json!({ "id": "slow", "sessionKey": "topic:slow", "archived": true });
            let mut world = lock(&r.fake.world);
            world.topics.insert("topic:slow".into(), topic.as_object().unwrap().clone());
            world.restore_waits = Some(waits);
        }
        let row = r.fake.store.by_session_key("topic:slow").unwrap();
        let (subagents, handle) = (r.subagents.clone(), tokio::runtime::Handle::current());
        // Both roads that reopen a child: a person's message, and `send_to_agent`.
        let slow = tokio::task::spawn_blocking(move || {
            if by_tool {
                handle.block_on(subagents.send_to_native_child(&row, "go on", None)).map(|_| ()).map_err(|e| e.1)
            } else {
                subagents.on_turn_start("topic:slow", "u1", true, None).map_err(|e| e.message)
            }
        });
        for _ in 0..500 {
            if lock(&r.fake.world).restoring {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(lock(&r.fake.world).restoring, "the folder is being brought back (by_tool: {by_tool})");
        let (done, other) = std::sync::mpsc::channel();
        let subagents = r.subagents.clone();
        tokio::task::spawn_blocking(move || done.send(subagents.on_turn_start("topic:other", "u2", false, None).is_ok()));
        let free = other.recv_timeout(Duration::from_secs(5));
        release.send(()).unwrap();
        slow.await.unwrap().unwrap();
        assert_eq!(free, Ok(true), "another child waited for the folder (by_tool: {by_tool})");
    }
}
