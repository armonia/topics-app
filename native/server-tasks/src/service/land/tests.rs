use serde_json::json;
use topics_server_core::rusqlite::Connection;

use crate::fake::FakePorts;
use crate::{ReviewDecisionArgs, TaskService};

/// The server's own schema, from its migrations.
fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runtime/db/migrations");
    let mut files: Vec<_> = std::fs::read_dir(dir).unwrap().map(|f| f.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "sql")).collect();
    files.sort();
    for file in files {
        db.execute_batch(&std::fs::read_to_string(&file).unwrap()).unwrap_or_else(|e| panic!("{}: {e}", file.display()));
    }
    db.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    db
}

fn card(db: &Connection, id: &str, status: &str, set: &str) {
    db.execute(
        "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES (?1, 'p', ?1, ?2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
        (id, status),
    )
    .unwrap();
    if !set.is_empty() {
        db.execute(&format!("UPDATE tasks SET {set} WHERE id = ?1"), [id]).unwrap();
    }
}

fn column(db: &Connection, id: &str, name: &str) -> Option<String> {
    db.query_row(&format!("SELECT CAST({name} AS TEXT) FROM tasks WHERE id = ?1"), [id], |r| r.get(0)).unwrap()
}

fn thread(db: &Connection, id: &str) -> Vec<String> {
    let mut q = db.prepare("SELECT content FROM task_comments WHERE task_id = ?1 ORDER BY rowid").unwrap();
    let found = q.query_map([id], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
    found
}

fn decision(task: &str, decision: &str, comment: Option<&str>) -> ReviewDecisionArgs {
    ReviewDecisionArgs { task_id: task.into(), by: "user".into(), decision: decision.into(), comment: comment.map(Into::into), ..Default::default() }
}

#[test]
fn an_approval_closes_the_card_and_is_refused_over_open_steps() {
    let db = database();
    let ports = FakePorts::at("2026-02-01T00:00:00.000Z");
    let svc = TaskService::new(&db, &ports);
    card(&db, "a", "review", "dispatch_state = 'needs_input', land_intent = 'human'");
    card(&db, "step", "todo", "parent_task_id = 'a'");
    assert_eq!(svc.review_decision(&decision("a", "approve", None)).unwrap_err().code, "open_subtasks");
    db.execute("UPDATE tasks SET status = 'done' WHERE id = 'step'", []).unwrap();
    let done = svc.review_decision(&decision("a", "approve", Some("good"))).unwrap();
    assert_eq!((done.status.as_str(), done.done_actor.as_deref(), done.dispatch_state), ("done", Some("human"), None));
    assert_eq!(column(&db, "a", "land_intent"), None);
    assert!(thread(&db, "a").contains(&"good".to_string()));
    assert_eq!(svc.review_decision(&decision("a", "approve", None)).unwrap_err().code, "invalid_transition");
    let mut elsewhere = decision("a", "approve", None);
    elsewhere.project_id = Some("other".into());
    assert_eq!(svc.review_decision(&elsewhere).unwrap_err().code, "not_found");
}

#[test]
fn a_rejection_keeps_the_delivery_as_the_prior_one() {
    let db = database();
    let ports = FakePorts::at("2026-02-01T00:00:00.000Z");
    let svc = TaskService::new(&db, &ports);
    card(&db, "a", "review", "delivery_branch = 'topics/a', delivery_commit = 'abc', dispatch_attempts = 2, land_intent = 'human'");
    let back = svc.review_decision(&decision("a", "reject", Some("again"))).unwrap();
    assert_eq!((back.status.as_str(), back.dispatch_attempts), ("in_progress", 0));
    assert_eq!(back.delivery_branch, None);
    assert_eq!(column(&db, "a", "prior_branch").as_deref(), Some("topics/a"));
    assert_eq!(column(&db, "a", "prior_commit").as_deref(), Some("abc"));
    assert_eq!(column(&db, "a", "past_delivery_branches").as_deref(), Some("topics/a"));
    assert_eq!(column(&db, "a", "reopened_actor").as_deref(), Some("human"));
    assert_eq!(column(&db, "a", "land_intent"), None);
}

/// A wait is a return to the queue like any other: the card does not start its next round with
/// the delivery of the one before.
///
/// @covers KANBAN-137
#[test]
fn a_card_that_leaves_review_to_wait_keeps_the_delivery_as_the_prior_one() {
    let db = database();
    let ports = FakePorts::at("2026-02-01T00:00:00.000Z");
    let svc = TaskService::new(&db, &ports);
    let delivered = "delivery_branch = 'topics/a', delivery_commit = 'new', prior_commit = 'old', checks_state = 'pass'";
    card(&db, "a", "review", delivered);
    card(&db, "measured", "in_progress", delivered);
    let wait = |id: &str| {
        let seat = svc.wait_seat(id).unwrap().ask_branch(&ports);
        svc.defer_for_wait(&json!({ "taskId": id, "reason": "the other card", "minutes": 20 }), &seat).unwrap().ok().unwrap()
    };
    assert_eq!(wait("a").status, "todo");
    let of = |id: &str| ["delivery_commit", "delivery_branch", "checks_state", "prior_commit", "prior_branch"].map(|name| column(&db, id, name));
    assert_eq!(of("a"), [None, None, None, Some("new".into()), Some("topics/a".into())]);
    // A delivery nobody has seen yet is still the one of this round.
    wait("measured");
    assert_eq!(of("measured")[..2], [Some("new".into()), Some("topics/a".into())]);
}

#[test]
fn a_refused_send_back_leaves_the_card_in_review() {
    let db = database();
    let mut ports = FakePorts::at("2026-02-01T00:00:00.000Z");
    ports.answers = json!({ "bounce": { "refused": true, "description": "ask the owner" } });
    let svc = TaskService::new(&db, &ports);
    card(&db, "a", "review", "");
    let held = svc.review_decision(&decision("a", "reject", Some("red"))).unwrap();
    assert_eq!((held.status.as_str(), held.description.as_deref()), ("review", Some("ask the owner")));
    assert!(thread(&db, "a").contains(&"red".to_string()));
}

/// @covers KANBAN-58
#[test]
fn a_merge_moves_thread_steps_and_waiters_and_archives_the_card() {
    let db = database();
    let ports = FakePorts::at("2026-02-01T00:00:00.000Z");
    let svc = TaskService::new(&db, &ports);
    card(&db, "loser", "backlog", "");
    card(&db, "winner", "backlog", "blocked_by_task_id = 'loser'");
    card(&db, "step", "backlog", "parent_task_id = 'loser'");
    card(&db, "waiter", "todo", "blocked_by_task_id = 'loser'");
    db.execute("INSERT INTO task_comments (id, task_id, author, content, created_at) VALUES ('c', 'loser', 'user', 'hello', '2026-01-02')", []).unwrap();
    assert_eq!(svc.merge("loser", "loser", "user", None).unwrap_err().code, "invalid_input");
    assert_eq!(svc.merge("loser", "step", "user", None).unwrap_err().code, "invalid_transition");
    let out = svc.merge("loser", "winner", "user", Some("p")).unwrap();
    assert_eq!((out.moved_comments, out.moved_children, out.moved_blockers), (1, 1, 1));
    assert!(out.merged.archived && !out.survivor.archived);
    assert_eq!(out.survivor.subtask_count, 1);
    assert_eq!(column(&db, "step", "archived").as_deref(), Some("0"));
    assert_eq!(column(&db, "waiter", "blocked_by_task_id").as_deref(), Some("winner"));
    assert_eq!(column(&db, "winner", "blocked_by_task_id"), None);
    assert_eq!(thread(&db, "loser"), ["Fusa nella card winner, «winner»."]); // allow-italian
    assert!(thread(&db, "winner").iter().any(|c| c.ends_with("ora aspetta questa."))); // allow-italian
    assert_eq!(svc.merge("loser", "winner", "user", None).unwrap_err().code, "invalid_transition");
}

#[test]
fn a_card_with_a_live_agent_is_not_merged() {
    let db = database();
    let ports = FakePorts::default();
    let svc = TaskService::new(&db, &ports);
    card(&db, "a", "in_progress", "dispatch_state = 'working'");
    card(&db, "b", "backlog", "");
    assert_eq!(svc.merge("a", "b", "user", None).unwrap_err().code, "invalid_transition");
}

#[test]
fn the_delivery_branch_and_the_landing_state() {
    let db = database();
    let ports = FakePorts::default();
    let svc = TaskService::new(&db, &ports);
    card(&db, "a", "review", "delivery_branch = 'one'");
    svc.set_delivery_branch("a", "two").unwrap();
    svc.set_delivery_branch("a", "two").unwrap();
    assert_eq!(column(&db, "a", "delivery_branch").as_deref(), Some("two"));
    assert_eq!(column(&db, "a", "past_delivery_branches").as_deref(), Some("one"));

    svc.record_landing_state("a", "landed", "t1", true).unwrap();
    svc.record_landing_state("a", "landed", "t2", false).unwrap();
    assert_eq!(column(&db, "a", "landing_checked_at").as_deref(), Some("t2"));
    assert_eq!(column(&db, "a", "landing_witnessed").as_deref(), Some("1"));
    let marks: i64 = db.query_row("SELECT COUNT(*) FROM activity_log WHERE title = 'landed'", [], |r| r.get(0)).unwrap();
    assert_eq!(marks, 1);
}

#[test]
fn a_deploy_runs_once_per_proposal() {
    let db = database();
    let ports = FakePorts::default();
    let svc = TaskService::new(&db, &ports);
    card(&db, "a", "done", "");
    assert_eq!(svc.begin_deploy("a").unwrap(), None);
    assert!(svc.propose_deploy("nothing", "make").unwrap().is_none());
    assert_eq!(svc.propose_deploy("a", "  ").unwrap().unwrap().deploy_state, None);
    let proposed = svc.propose_deploy("a", " make deploy ").unwrap().unwrap();
    assert_eq!(proposed.deploy_state.as_deref(), Some("proposed"));
    assert_eq!(svc.begin_deploy("a").unwrap().as_deref(), Some("make deploy"));
    assert_eq!(svc.begin_deploy("a").unwrap(), None);
    let done = svc.finish_deploy("a", false, "exit 1").unwrap();
    assert_eq!(done.deploy_state.as_deref(), Some("failed"));
    assert!(thread(&db, "a").iter().any(|c| c.starts_with("Deploy fallito.\n\nexit 1"))); // allow-italian
    assert_eq!(svc.finish_deploy("nothing", true, "").unwrap_err().code, "not_found");
}

#[test]
fn a_send_back_the_cap_refuses_does_not_write_that_it_was_sent_back() {
    let db = database();
    let mut ports = FakePorts::at("2026-02-01T00:00:00.000Z");
    ports.answers = json!({ "bounce": { "refused": true, "note": "stopped" } });
    let svc = TaskService::new(&db, &ports);
    card(&db, "a", "review", "");
    let mut sent = decision("a", "reject", Some("Rimandata da sola all'agente: i check sono rossi (giro 1)."));
    sent.by = "system".into();
    svc.review_decision(&sent).unwrap();
    assert_eq!(thread(&db, "a"), vec!["stopped".to_string()]);
    // A person's words are kept.
    svc.review_decision(&decision("a", "reject", Some("try again"))).unwrap();
    assert!(thread(&db, "a").contains(&"try again".to_string()));
}
