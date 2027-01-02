//! The dependency system, point by point: several blockers, the agent of a todo
//! card, what a still card waits for, orphan steps and the chain as read.

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use crate::api::{CreateTaskInput, UpdateArgs};
use crate::fake::FakePorts;
use crate::service::write::tests::database;
use crate::TaskService;

const T0: &str = "2026-12-23T10:00:00.000Z";
const OLD: &str = "2026-12-23T08:00:00.000Z";

fn board() -> Connection {
    let db = database();
    db.execute_batch(&format!(
        "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'p', 'p', '/w/p', '{T0}', '{T0}');
         UPDATE app_settings SET auto_dispatch = 1;
         INSERT OR IGNORE INTO app_settings (id, auto_dispatch) VALUES (1, 1);"
    ))
    .unwrap();
    db
}

fn add(db: &Connection, id: &str, status: &str) {
    db.execute(
        "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES (?1, 'p', ?1, ?2, ?3, ?3)",
        [id, status, OLD],
    )
    .unwrap();
}

fn sql(db: &Connection, statement: &str) {
    db.execute_batch(statement).unwrap();
}

fn patch(db: &Connection, id: &str, patch: Value) -> crate::api::Result<crate::api::Task> {
    let args: UpdateArgs = serde_json::from_value(json!({ "taskId": id, "actor": "human", "by": "attilio", "patch": patch })).unwrap();
    TaskService::new(db, &FakePorts::at(T0)).update(&args)
}

fn blocked(db: &Connection, id: &str) -> bool {
    TaskService::new(db, &FakePorts::at(T0)).is_dispatch_blocked(id).unwrap()
}

fn read(db: &Connection, id: &str) -> Value {
    let detail = TaskService::new(db, &FakePorts::at(T0)).get(id, None).unwrap().unwrap();
    serde_json::to_value(detail).unwrap()["task"].clone()
}

fn column(db: &Connection, id: &str, name: &str) -> Option<String> {
    db.query_row(&format!("SELECT CAST({name} AS TEXT) FROM tasks WHERE id = ?1"), [id], |r| r.get(0)).unwrap()
}

fn heal(db: &Connection) -> Vec<String> {
    let healed = TaskService::new(db, &FakePorts::at(T0)).chain_heal(&|_| false).unwrap();
    healed.enter_todo.iter().map(|t| t.id.clone()).collect()
}

fn breaks(db: &Connection) -> Vec<(String, String)> {
    TaskService::new(db, &FakePorts::at(T0)).chain_check().unwrap().into_iter().map(|b| (b.task_id, b.kind.to_string())).collect()
}

// 1. Several blockers.

#[test]
fn a_card_starts_only_when_every_blocker_is_finished() {
    let db = board();
    add(&db, "a", "in_progress");
    add(&db, "b", "in_progress");
    add(&db, "c", "todo");
    patch(&db, "c", json!({ "blockedByTaskIds": ["a", "b"] })).unwrap();
    assert!(blocked(&db, "c"));
    sql(&db, "UPDATE tasks SET status = 'done' WHERE id = 'a'");
    assert!(blocked(&db, "c"), "b is still open");
    let claim = TaskService::new(&db, &FakePorts::at(T0)).claim(&json!({ "taskId": "c", "maxAttempts": 2 })).unwrap();
    assert!(claim.is_none(), "claimed with an open blocker");
    sql(&db, "UPDATE tasks SET status = 'done' WHERE id = 'b'");
    assert!(!blocked(&db, "c"));
}

#[test]
fn a_cycle_is_refused_when_written_through_any_blocker() {
    let db = board();
    for id in ["a", "b", "c", "d"] {
        add(&db, id, "todo");
    }
    patch(&db, "c", json!({ "blockedByTaskIds": ["a", "b"] })).unwrap();
    patch(&db, "d", json!({ "blockedByTaskId": "c" })).unwrap();
    assert!(patch(&db, "b", json!({ "blockedByTaskId": "d" })).is_err(), "b -> d -> c -> b");
    assert!(patch(&db, "a", json!({ "blockedByTaskIds": ["d"] })).is_err());
    assert!(patch(&db, "a", json!({ "blockedByTaskIds": ["a"] })).is_err());
    // Nothing of a refused list is written.
    assert!(patch(&db, "a", json!({ "blockedByTaskIds": ["d", "b"] })).is_err());
    assert!(!blocked(&db, "a"));
}

#[test]
fn a_new_card_takes_a_list_and_a_single_id_replaces_it() {
    let db = board();
    add(&db, "a", "todo");
    add(&db, "b", "todo");
    let input: CreateTaskInput =
        serde_json::from_value(json!({ "projectId": "p", "text": "after both", "status": "todo", "blockedByTaskIds": ["a", "b"] })).unwrap();
    let made = TaskService::new(&db, &FakePorts::at(T0)).create(&input).unwrap();
    sql(&db, "UPDATE tasks SET status = 'done' WHERE id = 'a'");
    assert!(blocked(&db, &made.id));
    patch(&db, &made.id, json!({ "blockedByTaskId": "a" })).unwrap();
    assert!(!blocked(&db, &made.id), "the single id replaces the whole list");
}

#[test]
fn a_wait_on_cards_is_released_only_when_the_last_one_is_done() {
    let db = board();
    add(&db, "a", "review");
    add(&db, "b", "review");
    add(&db, "c", "todo");
    patch(&db, "c", json!({ "blockedByTaskIds": ["a", "b"] })).unwrap();
    sql(&db, "UPDATE tasks SET wait_source = 'card', wait_reason = 'x', dispatch_state = 'waiting' WHERE id = 'c'");
    patch(&db, "a", json!({ "status": "done" })).unwrap();
    assert_eq!(column(&db, "c", "wait_reason").as_deref(), Some("x"));
    patch(&db, "b", json!({ "status": "done" })).unwrap();
    assert_eq!(column(&db, "c", "wait_reason"), None);
}

// 2. Todo means an agent, and a freed card queues by itself.

#[test]
fn a_card_that_reaches_todo_gets_the_agent() {
    let db = board();
    add(&db, "a", "backlog");
    add(&db, "mine", "backlog");
    sql(&db, "UPDATE tasks SET assigned_to = 'attilio' WHERE id = 'mine'");
    assert_eq!(patch(&db, "a", json!({ "status": "todo" })).unwrap().assigned_to.as_deref(), Some("agent"));
    assert_eq!(patch(&db, "mine", json!({ "status": "todo" })).unwrap().assigned_to.as_deref(), Some("attilio"));
    let input: CreateTaskInput = serde_json::from_value(json!({ "projectId": "p", "text": "born todo", "status": "todo" })).unwrap();
    let made = TaskService::new(&db, &FakePorts::at(T0)).create(&input).unwrap();
    assert_eq!(made.assigned_to.as_deref(), Some("agent"));
}

#[test]
fn a_free_todo_card_that_nobody_queued_is_queued() {
    let db = board();
    add(&db, "blocker", "backlog");
    add(&db, "free", "todo");
    patch(&db, "free", json!({ "blockedByTaskId": "blocker" })).unwrap();
    // The blocker goes away without ever reaching done.
    sql(&db, "UPDATE tasks SET archived = 1 WHERE id = 'blocker'; UPDATE tasks SET assigned_to = NULL, updated_at = '2026-12-23T08:00:00.000Z' WHERE id = 'free'");
    assert!(breaks(&db).iter().any(|(id, _)| id == "free"));
    assert_eq!(heal(&db), vec!["free".to_string()]);
    assert_eq!(column(&db, "free", "assigned_to").as_deref(), Some("agent"));
}

// 3. A still card says what it waits for, and starts again when that goes away.

#[test]
fn a_still_card_says_cards_time_proposal_or_person() {
    let db = board();
    add(&db, "root", "review");
    add(&db, "mid", "todo");
    add(&db, "top", "todo");
    patch(&db, "mid", json!({ "blockedByTaskId": "root" })).unwrap();
    patch(&db, "top", json!({ "blockedByTaskId": "mid" })).unwrap();
    let top = read(&db, "top");
    assert_eq!(top["waitsOn"]["kind"], "cards", "{top}");
    assert_eq!(top["waitsOn"]["cards"][0]["id"], "mid");
    assert_eq!(read(&db, "root")["waitsOn"]["kind"], "person");

    add(&db, "later", "todo");
    sql(&db, "UPDATE tasks SET dispatch_deferred_until = '2026-12-23T12:00:00.000Z' WHERE id = 'later'");
    let later = read(&db, "later");
    assert_eq!((later["waitsOn"]["kind"].as_str(), later["waitsOn"]["until"].as_str()), (Some("time"), Some("2026-12-23T12:00:00.000Z")));

    add(&db, "pr", "todo");
    sql(&db, &format!(
        "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 't', 't', 'topic:t', '{T0}', '{T0}');
         UPDATE tasks SET topic_id = 't' WHERE id = 'pr';
         INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, created_at)
           VALUES ('w', 'topic:t', 'o/r', 7, 'merged', '2026-12-30T00:00:00.000Z', '{T0}')"
    ));
    let pr = read(&db, "pr");
    assert_eq!(pr["waitsOn"]["kind"], "proposal", "{pr}");
    assert_eq!(pr["waitsOn"]["detail"], "o/r#7");

    add(&db, "parked", "backlog");
    assert_eq!(read(&db, "parked")["waitsOn"]["kind"], "person");
}

#[test]
fn a_reason_that_is_gone_starts_the_card_again() {
    let db = board();
    add(&db, "stale", "todo");
    add(&db, "silent", "in_progress");
    sql(&db, "UPDATE tasks SET dispatch_state = 'waiting' WHERE id = 'stale'; UPDATE tasks SET assigned_to = 'agent'");
    let found = breaks(&db);
    assert!(found.contains(&("stale".into(), "no_reason".into())), "{found:?}");
    assert!(found.contains(&("silent".into(), "no_reason".into())), "{found:?}");
    let entered = heal(&db);
    assert!(entered.contains(&"stale".to_string()) && entered.contains(&"silent".to_string()), "{entered:?}");
    assert_eq!(column(&db, "silent", "status").as_deref(), Some("todo"));
    assert_eq!(column(&db, "stale", "dispatch_state"), None);
}

#[test]
fn a_card_a_person_holds_in_progress_is_left_alone() {
    let db = board();
    add(&db, "hand", "in_progress");
    sql(&db, "UPDATE tasks SET assigned_to = 'attilio' WHERE id = 'hand'");
    assert!(heal(&db).is_empty());
    assert_eq!(read(&db, "hand")["waitsOn"]["kind"], "person");
}

#[test]
fn a_blocker_parked_in_backlog_is_queued_for_who_waits_on_it() {
    let db = board();
    add(&db, "parked", "backlog");
    add(&db, "waits", "todo");
    patch(&db, "waits", json!({ "blockedByTaskId": "parked" })).unwrap();
    sql(&db, "UPDATE tasks SET assigned_to = 'agent'");
    assert!(breaks(&db).contains(&("waits".into(), "stalled_blocker".into())));
    assert_eq!(heal(&db), vec!["parked".to_string()]);
    assert_eq!(column(&db, "parked", "status").as_deref(), Some("todo"));
    assert!(breaks(&db).is_empty(), "{:?}", breaks(&db));
}

#[test]
fn a_delivery_waiting_for_ci_says_so_and_is_not_queued_again() {
    let db = board();
    add(&db, "ci", "in_progress");
    add(&db, "step", "todo");
    add(&db, "node", "in_progress");
    sql(&db, "UPDATE tasks SET assigned_to = 'agent', dispatch_state = 'delivered' WHERE id IN ('ci', 'node');
              UPDATE tasks SET review_wait_key = 'run:abc', review_wait_until = '2026-12-23T11:00:00.000Z' WHERE id = 'ci';
              UPDATE tasks SET machine_id = 'm' WHERE id = 'node';
              UPDATE tasks SET parent_task_id = 'ci' WHERE id = 'step'");
    assert!(breaks(&db).is_empty(), "{:?}", breaks(&db));
    assert!(heal(&db).is_empty());
    let ci = read(&db, "ci");
    assert_eq!(
        (ci["waitsOn"]["kind"].as_str(), ci["waitsOn"]["why"].as_str(), ci["waitsOn"]["until"].as_str()),
        (Some("time"), Some("ci"), Some("2026-12-23T11:00:00.000Z")),
        "{ci}"
    );
    // Past the ceiling, or with none written, a node delivery still waits for its check.
    let node = read(&db, "node");
    assert_eq!((node["waitsOn"]["kind"].as_str(), node["waitsOn"]["why"].as_str()), (Some("proposal"), Some("delivery")), "{node}");
}

#[test]
fn a_card_waiting_for_its_delivery_is_not_also_called_stuck() {
    let db = board();
    add(&db, "ci", "in_progress");
    add(&db, "stopped", "in_progress");
    sql(&db, "UPDATE tasks SET assigned_to = 'agent', dispatch_state = 'delivered' WHERE id = 'ci';
              UPDATE tasks SET review_wait_until = '2026-12-23T11:00:00.000Z' WHERE id = 'ci';
              UPDATE tasks SET dispatch_state = 'needs_input' WHERE id = 'stopped'");
    let no_agent = json!({ "kind": "no_agent", "tone": "stalled", "key": "board.queue.noAgent" });
    let ports = FakePorts { answers: json!({ "queueReason": no_agent }), ..FakePorts::at(T0) };
    let reason = |id: &str| {
        let detail = TaskService::new(&db, &ports).get(id, None).unwrap().unwrap();
        serde_json::to_value(detail).unwrap()["task"]["queueReason"].clone()
    };
    assert_eq!(reason("ci"), Value::Null);
    assert_eq!(reason("stopped")["kind"], "no_agent", "a card a person has to look at keeps the warning");
}

#[test]
fn every_parked_blocker_is_queued_not_only_the_one_down_the_first_link() {
    let db = board();
    add(&db, "running", "in_progress");
    add(&db, "parked", "backlog");
    add(&db, "deep", "backlog");
    add(&db, "middle", "todo");
    add(&db, "waits", "todo");
    sql(&db, "UPDATE tasks SET assigned_topic_id = 'chat', dispatch_state = 'working' WHERE id = 'running'");
    patch(&db, "middle", json!({ "blockedByTaskId": "deep" })).unwrap();
    patch(&db, "waits", json!({ "blockedByTaskIds": ["running", "parked", "middle"] })).unwrap();
    sql(&db, "UPDATE tasks SET assigned_to = 'agent'");
    // The link shown is the one that is stuck, not the one at work.
    assert_eq!(read(&db, "waits")["waitsOn"]["holding"]["id"], "parked");
    let entered = heal(&db);
    assert!(entered.contains(&"parked".to_string()) && entered.contains(&"deep".to_string()), "{entered:?}");
    assert_eq!(column(&db, "parked", "status").as_deref(), Some("todo"));
    assert_eq!(column(&db, "deep", "status").as_deref(), Some("todo"));
}

// 4. A step nobody works becomes a normal card.

#[test]
fn a_step_nobody_works_becomes_a_card_of_its_own() {
    let db = board();
    add(&db, "closed", "done");
    add(&db, "running", "in_progress");
    add(&db, "s1", "todo");
    add(&db, "s2", "todo");
    sql(&db, "UPDATE tasks SET parent_task_id = 'closed' WHERE id = 's1';
              UPDATE tasks SET parent_task_id = 'running' WHERE id = 's2';
              UPDATE tasks SET assigned_topic_id = 'chat', dispatch_state = 'working' WHERE id = 'running'");
    assert!(breaks(&db).contains(&("s1".into(), "orphan_step".into())));
    assert_eq!(heal(&db), vec!["s1".to_string()]);
    assert_eq!(column(&db, "s1", "parent_task_id"), None);
    assert_eq!(column(&db, "s2", "parent_task_id").as_deref(), Some("running"));
}

#[test]
fn the_checklist_of_a_parked_card_and_a_card_dragged_by_hand_stay_where_they_are() {
    let db = board();
    add(&db, "parked", "backlog");
    add(&db, "step", "todo");
    add(&db, "dragged", "in_progress");
    sql(&db, "UPDATE tasks SET parent_task_id = 'parked' WHERE id = 'step'");
    assert!(breaks(&db).is_empty(), "{:?}", breaks(&db));
    assert!(heal(&db).is_empty());
    assert_eq!(read(&db, "dragged")["waitsOn"]["kind"], "person");
}

// 6. The chain, both ways, and the link that holds it.

#[test]
fn the_card_reads_what_comes_before_after_and_what_holds_it() {
    let db = board();
    add(&db, "a", "backlog");
    add(&db, "b", "done");
    add(&db, "c", "todo");
    add(&db, "d", "todo");
    patch(&db, "c", json!({ "blockedByTaskIds": ["a", "b"] })).unwrap();
    patch(&db, "d", json!({ "blockedByTaskId": "c" })).unwrap();
    let c = read(&db, "c");
    let ids = |v: &Value| v.as_array().unwrap().iter().map(|x| x["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(ids(&c["blockers"]), ["a", "b"]);
    assert_eq!(c["blockers"][1]["done"], true);
    assert_eq!(ids(&c["blocking"]), ["d"]);
    let d = read(&db, "d");
    assert_eq!(d["waitsOn"]["holding"]["id"], "a", "{d}");
    assert_eq!(d["waitsOn"]["holding"]["why"], "parked");
}

// The first round on real data: what must stay where it is.

#[test]
fn the_steps_of_a_card_in_review_stay_with_it() {
    let db = board();
    add(&db, "delivered", "review");
    add(&db, "todo-step", "todo");
    add(&db, "busy-step", "in_progress");
    sql(&db, "UPDATE tasks SET parent_task_id = 'delivered' WHERE id IN ('todo-step', 'busy-step'); UPDATE tasks SET assigned_to = 'agent'");
    assert!(breaks(&db).is_empty(), "{:?}", breaks(&db));
    assert!(heal(&db).is_empty());
    assert_eq!(column(&db, "todo-step", "parent_task_id").as_deref(), Some("delivered"));
    assert_eq!(column(&db, "busy-step", "status").as_deref(), Some("in_progress"));
}

#[test]
fn a_blocker_put_in_the_backlog_by_hand_or_by_an_agent_stays_there() {
    for by in ["user", "agent:abc"] {
        let db = board();
        add(&db, "parked", "backlog");
        add(&db, "waits", "todo");
        patch(&db, "waits", json!({ "blockedByTaskId": "parked" })).unwrap();
        sql(&db, &format!(
            "UPDATE tasks SET assigned_to = 'agent';
             INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('s', 'parked', '{by}', 'todo→backlog', 'status', '{OLD}')"
        ));
        assert!(breaks(&db).is_empty(), "{by}: {:?}", breaks(&db));
        assert!(heal(&db).is_empty());
        assert_eq!(column(&db, "parked", "status").as_deref(), Some("backlog"), "{by}");
    }
}

#[test]
fn a_card_in_progress_waiting_for_ci_is_not_queued_again_whatever_its_chip() {
    let db = board();
    add(&db, "ci", "in_progress");
    sql(&db, "UPDATE tasks SET assigned_to = 'agent', review_wait_key = 'entry', review_wait_until = '2026-12-23T11:00:00.000Z' WHERE id = 'ci'");
    assert!(breaks(&db).is_empty(), "{:?}", breaks(&db));
    sql(&db, "UPDATE tasks SET review_wait_until = '2026-12-23T09:00:00.000Z' WHERE id = 'ci'");
    assert_eq!(breaks(&db), vec![("ci".to_string(), "no_reason".to_string())]);
}

/// On 28/12 the view read every card for each question about one, and the
/// dispatcher took most of a processor on a board of 10,500 cards.
#[test]
fn a_question_about_one_card_never_reads_them_all() {
    let db = board();
    let questions = [
        "SELECT blocker_id FROM task_dependencies WHERE task_id = 'a'",
        "SELECT task_id FROM task_dependencies WHERE blocker_id = 'a'",
        "SELECT d.blocker_id, COUNT(*) FROM task_dependencies d JOIN tasks t ON t.id = d.task_id \
         WHERE d.blocker_id IN (SELECT value FROM json_each('[\"a\"]')) AND t.archived = 0 GROUP BY d.blocker_id",
    ];
    for question in questions {
        let mut plan = db.prepare(&format!("EXPLAIN QUERY PLAN {question}")).unwrap();
        let steps: Vec<String> = plan.query_map([], |r| r.get(3)).unwrap().map(Result::unwrap).collect();
        assert!(!steps.iter().any(|s| s.starts_with("SCAN tasks") || s.starts_with("SCAN task_blockers")), "{question}: {steps:?}");
    }
}

#[test]
fn a_pair_written_in_both_places_is_told_once() {
    let db = board();
    add(&db, "a", "todo");
    add(&db, "b", "backlog");
    sql(&db, "UPDATE tasks SET blocked_by_task_id = 'b' WHERE id = 'a'; INSERT INTO task_blockers (task_id, blocker_id) VALUES ('a', 'b')");
    let told: i64 = db.query_row("SELECT COUNT(*) FROM task_dependencies", [], |r| r.get(0)).unwrap();
    assert_eq!(told, 1);
}

/// Read a card at a time, the chain of a board of 350 open cards was a thousand
/// queries at every read of it, and 2 to 6% of a processor (31/12).
#[test]
fn a_longer_board_asks_no_more_queries() {
    let db = board();
    let grow = |from: usize, to: usize| {
        for n in from..to {
            let (root, middle, top) = (format!("root{n}"), format!("middle{n}"), format!("top{n}"));
            add(&db, &root, "in_progress");
            add(&db, &middle, "backlog");
            add(&db, &top, "todo");
            db.execute("UPDATE tasks SET assigned_topic_id = 't' || id, dispatch_state = NULL WHERE id = ?1", [&root]).unwrap();
            db.execute("UPDATE tasks SET blocked_by_task_id = ?1 WHERE id = ?2", [&root, &middle]).unwrap();
            db.execute("INSERT INTO task_blockers (task_id, blocker_id) VALUES (?1, ?2)", [&top, &middle]).unwrap();
        }
    };
    let asked = || {
        let before = crate::service::core::ASKED.get();
        let ports = FakePorts::at(T0);
        let cards = TaskService::new(&db, &ports).list(&serde_json::from_value(json!({ "scope": "all" })).unwrap()).unwrap();
        let top = cards.iter().find(|c| c.id == "top1").map(|c| serde_json::to_value(c).unwrap()).unwrap();
        // The chain is still told whole: what the card waits for, and who holds it.
        assert_eq!(top["waitsOn"]["cards"][0]["id"], "middle1", "{top}");
        assert_eq!(top["waitsOn"]["holding"]["id"], "root1", "{top}");
        crate::service::core::ASKED.get() - before
    };
    grow(0, 3);
    let few = asked();
    grow(3, 40);
    assert_eq!(asked(), few);
}

#[test]
fn a_query_asked_again_is_not_prepared_again_and_sees_a_new_column() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use topics_server_core::rusqlite::hooks::{AuthContext, Authorization};
    let mut db = board();
    add(&db, "a", "todo");
    let prepared = std::sync::Arc::new(AtomicUsize::new(0));
    let count = prepared.clone();
    // SQLite asks the authorizer while it prepares a statement, never while it runs one.
    db.authorizer(Some(move |_: AuthContext<'_>| {
        count.fetch_add(1, Ordering::Relaxed);
        Authorization::Allow
    }))
    .unwrap();
    let read = || crate::service::core::rows(&db, "SELECT * FROM tasks", &[]).unwrap().remove(0);
    assert!(read().get("fresh").is_none());
    let first = prepared.load(Ordering::Relaxed);
    read();
    assert_eq!(prepared.load(Ordering::Relaxed), first);
    sql(&db, "ALTER TABLE tasks ADD COLUMN fresh TEXT DEFAULT 'here'");
    assert_eq!(read().get("fresh"), Some(&json!("here")));
}

/// @covers PERF-ROUNDS-02
#[test]
fn a_card_alone_is_the_one_told_with_its_thread() {
    let db = board();
    add(&db, "a", "backlog");
    add(&db, "step", "todo");
    add(&db, "b", "backlog");
    sql(&db, "UPDATE tasks SET parent_task_id = 'a' WHERE id = 'step'; UPDATE tasks SET dispatch_state = 'queued' WHERE id = 'b'");
    sql(&db, &format!("INSERT INTO task_comments (id, task_id, author, content, created_at) VALUES ('c', 'a', 'system', 'said', '{T0}')"));
    let ports = FakePorts::at(T0);
    let svc = TaskService::new(&db, &ports);
    let asked = |ask: &dyn Fn() -> Value| {
        let before = crate::service::core::ASKED.get();
        (ask(), crate::service::core::ASKED.get() - before)
    };
    let (whole, for_all) = asked(&|| serde_json::to_value(svc.get("a", None).unwrap().unwrap()).unwrap());
    let (alone, for_one) = asked(&|| serde_json::to_value(svc.card("a").unwrap().unwrap()).unwrap());
    assert_eq!((&alone, for_one < for_all), (&whole["task"], true), "{for_one} queries, {for_all} with the thread");
    assert!(svc.card("none").unwrap().is_none());

    let queued = svc.list(&serde_json::from_value(json!({ "scope": "all", "status": "backlog", "dispatchState": "queued" })).unwrap()).unwrap();
    assert_eq!(queued.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["b"]);
}
