//! The cases of the Bun tests that the parity script does not reach (pause, the
//! drain of a woken turn), over the fakes of the parity driver.

#[path = "../src/bin/driver/goals.rs"]
mod fakes;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

fn database(name: &str) -> String {
    let path = std::env::temp_dir().join(format!("chat-around-{name}-{}.db", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = Connection::open(&path).unwrap();
    db.execute_batch("CREATE TABLE topics (id TEXT PRIMARY KEY)").unwrap();
    for migration in ["064-topic-goals.sql", "20260903232650-goal-continuazione.sql"] {
        let sql = std::fs::read_to_string(format!("{}/../../runtime/db/migrations/{migration}", env!("CARGO_MANIFEST_DIR"))).unwrap();
        db.execute_batch(&sql).unwrap();
    }
    db.execute_batch("INSERT INTO topics VALUES ('t1'); INSERT INTO topic_goals (id, topic_id, content, status, created_by, created_at) VALUES ('g1','t1','finish','active','human','x')").unwrap();
    path.to_string_lossy().into_owned()
}

fn call(name: &str, args: &[Value]) -> Vec<Value> {
    fakes::call(name, args).unwrap().as_array().unwrap().clone()
}

fn turn(background: bool) -> Value {
    json!({ "sessionKey": "s", "topicId": "t1", "end": "end_turn", "usedTools": true, "backgroundWork": background, "lastAssistantText": "" })
}

fn count(log: &[Value], wanted: impl Fn(&Value) -> bool) -> usize {
    log.iter().filter(|e| wanted(e)).count()
}

#[test]
fn a_paused_project_buys_no_judge_until_continua() {
    let script = json!([{ "set": { "paused": true }, "turn": turn(false) }, { "set": { "paused": false }, "do": "resume", "key": "goal:s" }]);
    let log = call("goalLoop", &[json!(database("pause")), script]);
    assert_eq!(count(&log, |e| e == "judge"), 1);
    assert_eq!(count(&log, |e| e["held"] == "goal:s"), 1);
    let judge = log.iter().position(|e| e == "judge").unwrap();
    let held = log.iter().position(|e| e["held"] == "goal:s").unwrap();
    assert!(held < judge && log.iter().any(|e| !e["resend"].is_null()));
}

#[test]
fn a_check_in_of_a_paused_project_is_rearmed_and_spends_nothing() {
    let script = json!([{ "turn": turn(true) }, { "set": { "paused": true }, "do": "fire" }, { "set": { "paused": false }, "do": "fire" }]);
    let log = call("goalLoop", &[json!(database("checkin")), script]);
    let timers: Vec<i64> = log.iter().filter_map(|e| e["timer"].as_i64()).collect();
    assert_eq!(timers, [1_800_000, 60_000]);
    assert_eq!(count(&log, |e| e == "judge"), 1);
}

/// Live on 2 January: the clock counted from a wait already over, so the check-in
/// came 30 seconds after the agent had declared a new one.
#[test]
fn a_declared_wait_is_not_checked_in_on_until_it_is_over() {
    let script = json!([
        { "turn": turn(true) },
        { "advance": 1_800_000, "set": { "background": true, "declaredWait": true }, "do": "fire" },
        { "advance": 60_000, "do": "fire" }
    ]);
    let log = call("goalLoop", &[json!(database("declared-wait")), script.clone()]);
    assert_eq!(count(&log, |e| e == "judge" || !e["resend"].is_null()), 0, "{log:?}");
    let timers: Vec<i64> = log.iter().filter_map(|e| e["timer"].as_i64()).collect();
    assert_eq!(timers, [1_800_000, 60_000, 60_000]);

    // Cancelled with no wake to come: the goal is looked at again, as before.
    let mut over = script;
    over.as_array_mut().unwrap().push(json!({ "set": { "background": false, "declaredWait": false }, "do": "fire" }));
    let log = call("goalLoop", &[json!(database("declared-wait-over")), over]);
    assert_eq!(count(&log, |e| e["resend"][1] == "NUDGE false"), 1, "{log:?}");
}

#[test]
fn a_stopped_child_is_not_pushed_on() {
    let script = json!([{ "set": { "stoppedChild": true }, "turn": turn(false) }]);
    let log = call("goalLoop", &[json!(database("child")), script]);
    assert_eq!(log, [json!({ "outcome": "skipped" })]);
}

#[test]
fn a_provider_hold_writes_the_card_and_wakes_after() {
    let result = json!({ "agentId": "a", "name": "n", "turn": 1, "status": "completed", "text": "ok" });
    let script = json!([{ "set": { "waits": 1 } }, { "do": "request", "parent": "p", "id": 1, "result": result }, { "do": "idle" }]);
    let log = call("wake", &[script]);
    assert_eq!(count(&log, |e| e["row"] == 1), 1);
    assert_eq!(count(&log, |e| e["post"]["subagentResultsShown"] == true), 1);
    assert_eq!(count(&log, |e| e["settle"] == 1), 1);
}
