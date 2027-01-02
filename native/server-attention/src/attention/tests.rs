//! The cases of Bun's tests for these files that decide something, on stand-in ports.

use serde_json::{json, Value};

use super::drive;
use super::fake::Fake;
use super::store::{AttentionStore, TurnEnd};

fn run(seed: Value, steps: Value) -> Vec<Value> {
    let out = drive("store", &json!({ "seed": seed, "steps": steps })).unwrap_or_default();
    out["trace"].as_array().cloned().unwrap_or_default()
}

fn count(trace: &[Value], kind: &str) -> usize {
    trace.iter().flat_map(|t| t["effects"].as_array().cloned().unwrap_or_default()).filter(|e| e[0] == kind).count()
}

fn done(subject: &str, turn: &str) -> Value {
    json!({ "op": "turnEnded", "subject": subject, "end": { "turnId": turn, "outcome": "done" } })
}

#[test]
fn a_new_cause_is_one_epoch_one_row_and_one_push() {
    let trace = run(json!({}), json!([done("topic:a", "m1"), done("topic:a", "m1"), { "op": "get", "subject": "topic:a" }]));
    assert_eq!(trace[2]["result"]["epoch"], 1);
    assert_eq!((count(&trace, "record"), count(&trace, "push")), (1, 1));
}

/// NOTIF-ONE-02: what is lit is not all waiting for the person.
#[test]
fn the_push_badge_counts_only_what_waits_for_the_person() {
    let trace = run(json!({}), json!([
        done("topic:a", "m1"),
        { "op": "lit" },
        { "op": "setCard", "subject": "task:r", "card": { "status": "review", "since": "2026-12-21T08:00:00.000Z" } },
        { "op": "setCard", "subject": "task:p", "card": { "status": "parked", "since": "2026-12-21T08:00:00.000Z" } },
        { "op": "lit" },
        { "op": "openHold", "subject": "topic:b", "source": "question", "hold": { "kind": "question", "id": "q", "since": "2026-12-21T08:00:00.000Z" } },
        { "op": "setCard", "subject": "task:n", "card": { "status": "needs-input", "since": "2026-12-21T08:00:00.000Z" } },
        { "op": "lit" },
    ]));
    assert_eq!(trace[1]["result"], json!([1, 0]), "a finished turn waits for nobody");
    assert_eq!(trace[4]["result"], json!([3, 0]), "nor does a card in review or parked");
    assert_eq!(trace[7]["result"], json!([5, 2]));
}

#[test]
fn an_epoch_born_in_front_of_the_person_is_seen_and_pushes_nothing() {
    let trace = run(json!({}), json!([{ "op": "focus", "socket": "s", "focus": { "subject": "topic:a", "awake": true } }, done("topic:a", "m1"), { "op": "get", "subject": "topic:a" }]));
    assert_eq!(trace[2]["result"]["lit"], false);
    assert_eq!((count(&trace, "record"), count(&trace, "push")), (1, 0));
}

#[test]
fn the_end_of_the_last_task_waits_the_grace_before_it_announces() {
    let steps = json!([
        { "op": "background", "subject": "topic:a", "tasks": { "b": { "kind": "bash", "label": "x", "startedAt": "s" } } },
        done("topic:a", "m1"),
        { "op": "finish", "subject": "topic:a", "ids": ["b"] },
        { "op": "tick" },
        { "op": "get", "subject": "topic:a" },
    ]);
    let trace = run(json!({}), steps);
    assert_eq!(count(&trace[..3], "push"), 0);
    assert_eq!(trace[3]["effects"].as_array().map(|e| e.iter().filter(|e| e[0] == "push").count()), Some(1));
    assert_eq!(trace[4]["result"]["state"], "finished");
}

#[test]
fn a_late_report_of_a_turn_closed_under_this_server_still_announces() {
    let fake = Fake::default();
    let mut store = AttentionStore::new(Box::new(fake.clone()));
    let tasks = json!({ "b": { "kind": "bash", "label": "x", "startedAt": "s" } });
    let tasks = tasks.as_object().cloned().unwrap_or_default();
    store.turn_ended("topic:a", TurnEnd { turn_id: Some("m1".into()), outcome: Some("done".into()), background: Some(tasks), ..Default::default() });
    fake.world().log.clear();
    assert!(store.finish_background_tasks("topic:a", &["b".to_string()], true));
    assert_eq!(store.get_attention("topic:a")["state"], "working");
    store.run_timers(i64::MAX);
    assert_eq!(fake.world().log.iter().filter(|e| e[0] == "push").count(), 1);
}

#[test]
fn a_quiet_sub_agent_engaged_by_a_chosen_focus_lights_after_the_dwell() {
    let steps = json!([
        done("topic:child", "m1"),
        { "op": "focus", "socket": "s", "focus": { "subject": "topic:child", "awake": true, "chosen": true } },
        { "op": "focus", "socket": "s", "focus": { "subject": "topic:other", "awake": true } },
        { "op": "tick" },
        { "op": "get", "subject": "topic:child" },
        { "op": "focus", "socket": "s", "focus": { "subject": "topic:child", "awake": true, "chosen": true } },
        { "op": "tick" },
    ]);
    let trace = run(json!({ "subagents": ["topic:child"] }), steps);
    assert_eq!(trace[4]["result"]["state"], "idle");
    assert_eq!(count(&trace[..5], "engage"), 0);
    assert_eq!(count(&trace, "engage"), 1);
}

/// @covers ATTN-15
#[test]
fn a_dead_process_is_an_error_with_its_tasks_counted() {
    let steps = json!([
        { "op": "turnStarted", "subject": "terminal:t" },
        { "op": "changes", "subject": "terminal:t", "changes": [{ "op": "add", "id": "b", "task": { "kind": "bash", "label": "x", "startedAt": "s" } }] },
        { "op": "terminalExited", "id": "t", "byPerson": false },
        { "op": "get", "subject": "terminal:t" },
    ]);
    let trace = run(json!({}), steps);
    assert_eq!(trace[3]["result"]["outcome"], "error");
    assert_eq!(trace[3]["result"]["detail"], "Il processo è finito con 1 compito in volo");
}

#[test]
fn a_reader_that_fails_is_reported() {
    struct Broken;
    impl super::store::BootReader for Broken {
        fn cards(&self) -> Result<Vec<Value>, String> {
            Err("no table".into())
        }
    }
    let mut store = AttentionStore::new(Box::new(Fake::default()));
    assert_eq!(store.recompose_on_boot(&Broken), Err("no table".to_string()));
}

#[test]
fn an_announce_says_which_group_of_the_bell_it_belongs_to() {
    let failed = |subject: &str| json!({ "op": "turnEnded", "subject": subject, "end": { "turnId": "m1", "outcome": "error", "detail": "x" } });
    let trace = run(json!({}), json!([done("topic:a", "m1"), failed("topic:b")]));
    let types: Vec<Value> = trace
        .iter()
        .flat_map(|t| t["effects"].as_array().cloned().unwrap_or_default())
        .filter_map(|e| e[1]["announce"]["noticeType"].as_str().map(|t| json!(t)))
        .collect();
    assert_eq!(types, ["finished", "broken"]);
}

/// @covers SUBAGENT-21
/// An answer to the person they have not read stays lit when the agent writes next; read, the agent's turns are silent.
#[test]
fn a_childs_turn_for_its_parent_is_silent_unless_the_person_is_owed_an_answer() {
    let fake = Fake::default();
    fake.world().subagents.insert("topic:a".into());
    fake.world().engaged.insert("topic:a".into());
    let mut store = AttentionStore::new(Box::new(fake.clone()));
    let mut ends = |id: &str, for_parent: bool| {
        fake.world().now += 1000;
        if for_parent {
            fake.world().for_parent.insert("topic:a".into());
        }
        store.turn_ended("topic:a", TurnEnd { turn_id: Some(id.into()), outcome: Some("done".into()), ..Default::default() });
        let lit = store.get_attention("topic:a")["lit"].clone();
        fake.world().now += 1000;
        let row = store.get_attention("topic:a");
        (lit, row)
    };
    assert_eq!(ends("m1", false).0, json!(true), "the person wrote there");
    let (lit, row) = ends("m2", true);
    assert_eq!(lit, json!(true), "their answer is still unread");
    store.mark_seen(&[json!({ "subject": "topic:a", "epoch": row["epoch"], "turnAt": row["lastTurnAt"] })], false);
    fake.world().now += 1000;
    store.turn_ended("topic:a", TurnEnd { turn_id: Some("m3".into()), outcome: Some("error".into()), ..Default::default() });
    assert_eq!(store.get_attention("topic:a")["state"], "idle");
}

/// @covers CHAT-DELETE-01
#[test]
fn a_deleted_subject_is_forgotten_and_the_others_keep_their_own_state() {
    let mut store = AttentionStore::new(Box::new(Fake::default()));
    for subject in ["topic:a", "topic:gone", "topic:z"] {
        store.turn_ended(subject, TurnEnd { turn_id: Some(subject.into()), outcome: Some("done".into()), ..Default::default() });
    }
    store.forget("topic:gone");
    assert_eq!(store.get_attention("topic:gone")["state"], "idle");
    store.set_closed("topic:z", Some(true), None, None);
    assert_eq!((store.get_attention("topic:a")["lit"].clone(), store.get_attention("topic:z")["lit"].clone()), (json!(true), json!(false)));
}

/// The badge of the phone counts what the bell counts (`cardCallOf`, `bellGroups.ts`): the cards nobody
/// else can decide, the chats that ask, the entries not gone stale.
/// @covers HOLD-31
#[test]
fn the_badge_of_the_phone_counts_what_the_bell_counts() {
    use super::needs_you::counts_on_bell;
    const DAY: i64 = 86_400_000;
    let now = 100 * DAY;
    let card = |class: Value, age: i64, reason: &str| json!({ "source": "card", "reason": reason, "class": class, "since": now - age * DAY, "due": null });
    let other = |source: &str, age: i64, due: Value| json!({ "source": source, "reason": "waits", "class": null, "since": now - age * DAY, "due": due });
    for (row, counted) in [
        (card(json!("money"), 30, "human_ask"), true),
        (card(json!("decision"), 6, "human_ask"), true),
        (card(json!("decision"), 8, "human_ask"), false),
        (card(json!("technical"), 1, "human_ask"), false),
        (card(Value::Null, 1, "review"), false),
        (card(json!("visual"), 1, "parked"), false),
        (other("chat", 30, Value::Null), true),
        (other("entry", 6, Value::Null), true),
        (other("entry", 8, Value::Null), false),
        (other("entry", 8, json!(now + DAY)), true),
    ] {
        assert_eq!(counts_on_bell(&row, now), counted, "{row}");
    }
}

/// ATTN-19: a chat with a wait of its own is `working` between its turns too, so
/// the state alone keeps the hour of days ago.
#[test]
fn a_turn_that_opens_over_a_wait_says_when_it_began() {
    let fake = Fake::default();
    let mut store = AttentionStore::new(Box::new(fake.clone()));
    let wait = json!({ "local:w": { "kind": "local", "label": "x.done", "startedAt": "2026-12-31T17:48:24.000Z" } });
    let wait = wait.as_object().cloned().unwrap_or_default();
    store.set_background_tasks("topic:a", &wait);
    let waiting = store.get_attention("topic:a");
    assert_eq!((&waiting["state"], waiting.get("turnSince")), (&json!("working"), None));

    fake.world().began = Some("2027-01-02T11:12:30.000Z".into());
    fake.world().log.clear();
    store.turn_started("topic:a", None, None);
    let open = store.get_attention("topic:a");
    assert_eq!((&open["turnSince"], &open["since"]), (&json!("2027-01-02T11:12:30.000Z"), &waiting["since"]));
    assert_eq!(fake.world().log.iter().filter(|e| e[0] == "frame").count(), 1, "the windows hear of it");

    // Said twice, it is the same turn.
    fake.world().began = Some("2027-01-02T12:00:00.000Z".into());
    store.turn_started("topic:a", None, None);
    assert_eq!(store.get_attention("topic:a")["turnSince"], "2027-01-02T11:12:30.000Z");

    store.turn_ended("topic:a", TurnEnd { turn_id: Some("m1".into()), outcome: Some("done".into()), ..Default::default() });
    let closed = store.get_attention("topic:a");
    assert_eq!((&closed["state"], closed.get("turnSince")), (&json!("working"), None));
    store.turn_started("topic:a", None, None);
    assert_eq!(store.get_attention("topic:a")["turnSince"], "2027-01-02T12:00:00.000Z");
}
