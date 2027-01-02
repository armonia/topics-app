//! A card moved to another board never loosens the permissions of its chats
//! (`writeKeepingPolicies` around the topics update of `moveToProject`).

use topics_server_core::rusqlite::Connection;

use crate::fake::FakePorts;
use crate::TaskService;

const T0: &str = "2026-12-23T10:00:00.000Z";

/// The server's own schema, from its migrations.
pub(crate) fn database() -> Connection {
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

#[test]
fn moving_a_card_to_a_looser_board_keeps_the_policy_of_its_chats() {
    let db = database();
    db.execute_batch(&format!(
        "INSERT INTO projects (id, name, slug, path, permission_policy, created_at, updated_at) VALUES
           ('strict', 'strict', 'strict', '/w/strict', 'ask', '{T0}', '{T0}'), ('loose', 'loose', 'loose', '/w/loose', 'yolo', '{T0}', '{T0}');
         INSERT INTO topics (id, name, slug, session_key, project_path, autonomy_level, created_at, updated_at) VALUES
           ('chat', 'chat', 'chat', 'k', '/w/strict', 'ask', '{T0}', '{T0}'), ('pinned', 'pinned', 'pinned', 'k2', '/w/strict', 'ask', '{T0}', '{T0}');
         UPDATE topics SET permission_policy = 'review', autonomy_level = 'auto-apply' WHERE id = 'pinned';
         INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES
           ('root', 'strict', 'root', 'review', 'chat', '{T0}', '{T0}'), ('child', 'strict', 'child', 'review', 'pinned', '{T0}', '{T0}');
         UPDATE tasks SET parent_task_id = 'root' WHERE id = 'child';"
    ))
    .unwrap();

    TaskService::new(&db, &FakePorts::at(T0)).move_to_project("root", "loose", None).unwrap();

    let chat = |id: &str| -> (String, Option<String>, String) {
        db.query_row("SELECT project_path, permission_policy, autonomy_level FROM topics WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap()
    };
    // It followed the board's «ask»: pinned there, though the new board says «yolo».
    assert_eq!(chat("chat"), ("/w/loose".into(), Some("ask".into()), "ask".into()));
    // A chat with its own policy is not widened by the move, so nothing rewrites it.
    assert_eq!(chat("pinned"), ("/w/loose".into(), Some("review".into()), "auto-apply".into()));
}

#[test]
fn a_card_that_changes_board_leaves_the_versions_of_the_old_one() {
    let db = database();
    db.execute_batch(&format!(
        "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('a', 'a', 'a', '/w/a', '{T0}', '{T0}'), ('b', 'b', 'b', '/w/b', '{T0}', '{T0}');
         INSERT INTO plan_areas (id, project_id, name, position, created_at, updated_at) VALUES ('x', 'a', 'X', 0, '{T0}', '{T0}');
         INSERT INTO plan_milestones (id, area_id, title, created_at, updated_at) VALUES ('m', 'x', 'Next', '{T0}', '{T0}');
         INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES
           ('root', 'a', 'root', 'todo', '{T0}', '{T0}'), ('step', 'a', 'step', 'todo', '{T0}', '{T0}'), ('stays', 'a', 'stays', 'todo', '{T0}', '{T0}');
         UPDATE tasks SET parent_task_id = 'root' WHERE id = 'step';
         INSERT INTO plan_task_links (task_id, milestone_id, created_at) VALUES ('root', 'm', '{T0}'), ('stays', 'm', '{T0}');
         INSERT INTO plan_loose_cards (task_id, project_id, title, created_at) VALUES ('step', 'a', 'Next', '{T0}');
         INSERT INTO triage_decisions (id, project_id, task_id, kind, subject, value, reason, state, created_at) VALUES
           ('d', 'a', 'step', 'version', 's1', '{{\"version\":\"Next\"}}', 'why', 'proposed', '{T0}'),
           ('n', 'a', NULL, 'new_version', 's2', '{{\"name\":\"Later\",\"branches\":[{{\"cards\":[{{\"id\":\"root\"}},{{\"id\":\"stays\"}}]}}]}}', 'why', 'proposed', '{T0}'),
           ('o', 'a', NULL, 'new_version', 's3', '{{\"name\":\"Gone\",\"branches\":[{{\"cards\":[{{\"id\":\"step\"}}]}}]}}', 'why', 'proposed', '{T0}');"
    ))
    .unwrap();

    TaskService::new(&db, &FakePorts::at(T0)).move_to_project("root", "b", None).unwrap();

    let all = |query: &str| -> Vec<String> {
        db.prepare(query).unwrap().query_map([], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap()
    };
    assert_eq!(all("SELECT task_id FROM plan_task_links"), ["stays"]);
    assert_eq!(all("SELECT task_id FROM plan_loose_cards"), Vec::<String>::new());
    assert_eq!(all("SELECT id || ':' || state FROM triage_decisions ORDER BY id"), ["d:stale", "n:proposed", "o:stale"]);
    let value = all("SELECT value FROM triage_decisions WHERE id = 'n'");
    assert!(!value[0].contains("root") && value[0].contains("stays"), "{value:?}");
}

#[test]
fn the_last_card_of_a_version_with_no_area_takes_its_conversation_to_nobody_else() {
    let db = database();
    db.execute_batch(&format!(
        "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('a', 'a', 'a', '/w/a', '{T0}', '{T0}'), ('b', 'b', 'b', '/w/b', '{T0}', '{T0}');
         INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('one', 'a', 'one', 'todo', '{T0}', '{T0}'), ('two', 'a', 'two', 'todo', '{T0}', '{T0}');
         INSERT INTO plan_loose_cards (task_id, project_id, title, created_at) VALUES ('one', 'a', 'Next', '{T0}'), ('two', 'a', 'Next', '{T0}');
         INSERT INTO plan_version_comments (id, project_id, title_key, author, content, created_at) VALUES ('c', 'a', 'next', 'user', 'old talk', '{T0}');"
    ))
    .unwrap();
    let left = || -> i64 { db.query_row("SELECT COUNT(*) FROM plan_version_comments", [], |r| r.get(0)).unwrap() };
    let ports = FakePorts::at(T0);
    let svc = TaskService::new(&db, &ports);
    svc.move_to_project("one", "b", None).unwrap();
    assert_eq!(left(), 1, "the other card still holds the version");
    svc.move_to_project("two", "b", None).unwrap();
    assert_eq!(left(), 0);
}

#[test]
fn the_fields_of_a_question_are_read_back_and_drop_with_another_question() {
    let db = database();
    db.execute_batch(&format!(
        "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('card', 'p', 'card', 'review', '{T0}', '{T0}');"
    ))
    .unwrap();
    let ports = FakePorts::at(T0);
    let svc = TaskService::new(&db, &ports);
    let update = |patch: serde_json::Value| {
        let args = serde_json::from_value(serde_json::json!({ "taskId": "card", "actor": "agent", "by": "agent", "patch": patch })).unwrap();
        svc.update(&args).unwrap().ask_fields
    };
    let stored = || db.query_row("SELECT human_ask_fields FROM tasks WHERE id = 'card'", [], |r| r.get::<_, Option<String>>(0)).unwrap();

    let asked = update(serde_json::json!({ "humanAsk": "A or B?", "humanAskOptions": [" A (recommended) ", "B"], "humanAskShort": "A o B?", "humanAskYes": "Parte A." }));
    assert_eq!(asked["humanAskOptions"], serde_json::json!(["A (recommended)", "B"]));
    assert_eq!(asked["humanAskShort"], serde_json::json!("A o B?"));
    assert_eq!(stored().as_deref(), Some(r#"{"ask":"A or B?","options":["A (recommended)","B"],"short":"A o B?","yes":"Parte A.","kind":"choice","by":"agent"}"#));
    // A writer that does not know the column: the old buttons are not read under its question.
    db.execute_batch("UPDATE tasks SET human_ask = 'something else?'").unwrap();
    assert!(update(serde_json::json!({ "priority": 1 })).is_empty());
    // A new question without answers empties the column.
    assert!(update(serde_json::json!({ "humanAsk": "open question?" })).is_empty());
    assert_eq!(stored(), None);
}

/// The instant is a fact of the database: no restart moves it, and the questions of before the update get a whole day.
///
/// @covers HOLD-31
#[test]
fn a_card_with_an_unclear_question_says_until_when_it_is_put_aside() {
    let db = database();
    // `visual`: a `decision` of T0 grows old by the real clock, and an old question is put aside for its age.
    db.execute_batch(&format!(
        "INSERT INTO tasks (id, project_id, text, status, human_ask, human_ask_class, created_at, updated_at) VALUES
           ('torn', 'p', 'a', 'backlog', 'The copies take 6 GB. Do I delete the old ones?', 'visual', '{T0}', '{T0}'),
           ('clear', 'p', 'b', 'backlog', 'Do I delete the old copies now? They take 6 GB.', 'visual', '{T0}', '{T0}'),
           ('money', 'p', 'c', 'backlog', 'The copies take 6 GB. Do I pay for more?', 'money', '{T0}', '{T0}');"
    ))
    .unwrap();
    let mut ports = FakePorts::at(T0);
    ports.answers["waitOnPerson"] = serde_json::json!(true);
    let until = |id: &str| TaskService::new(&db, &ports).get(id, None).unwrap().unwrap().task.unclear_until;
    assert_eq!(until("torn"), None, "a server that does not know when the rule came promises nothing");

    db.execute_batch("INSERT OR REPLACE INTO schema_migrations (version, name, applied_at) VALUES (20261231163000, '20261231163000-human-ask-fields.sql', '2027-01-02T10:00:00.000Z')").unwrap();
    assert_eq!(until("torn").as_deref(), Some("2027-01-03T10:00:00.000Z"));
    assert_eq!((until("clear"), until("money")), (None, None));
    // Asked after the update: a day from the question.
    db.execute_batch("UPDATE tasks SET updated_at = '2027-01-05T08:00:00.000Z' WHERE id = 'torn'").unwrap();
    assert_eq!(until("torn").as_deref(), Some("2027-01-06T08:00:00.000Z"));
}

#[test]
fn every_read_of_a_card_says_who_asked_its_question() {
    let db = database();
    db.execute_batch(&format!(
        "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('card', 'p', 'card', 'review', '{T0}', '{T0}');"
    ))
    .unwrap();
    let ports = FakePorts::at(T0);
    let svc = TaskService::new(&db, &ports);
    let update = |actor: &str, by: &str, ask: &str| {
        let args = serde_json::from_value(serde_json::json!({ "taskId": "card", "actor": actor, "by": by, "patch": { "humanAsk": ask, "humanAskClass": "decision" } })).unwrap();
        serde_json::to_value(svc.update(&args).unwrap()).unwrap()
    };
    // The list of a board is written as text, without building the objects.
    let listed = || -> serde_json::Value {
        let input = crate::api::ListTasksInput { scope: "project".into(), project_id: Some("p".into()), ..Default::default() };
        serde_json::from_str::<serde_json::Value>(&svc.project_list_json(&input).unwrap()).unwrap()[0].clone()
    };

    assert_eq!(update("agent", "agent", "A or B?")["humanAskAuthor"], serde_json::json!("agent"));
    assert_eq!(listed()["humanAskAuthor"], serde_json::json!("agent"));
    let noticed = update("human", "system", "The card reached its ceiling: run it again?");
    assert_eq!(noticed.get("humanAskAuthor"), Some(&serde_json::Value::Null));
    assert_eq!(listed().get("humanAskAuthor"), Some(&serde_json::Value::Null));
}

/// A scheduled job reopens its alarm card: the fault came back, so an agent works it.
/// @covers KANBAN-SPENT-CARD-01
#[test]
fn a_card_reopened_from_done_by_a_job_starts_a_turn() {
    let db = database();
    db.execute_batch(&format!(
        "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('a', 'a', 'a', '/w/a', '{T0}', '{T0}');
         INSERT INTO tasks (id, project_id, text, status, done_actor, dispatch_attempts, created_at, updated_at) VALUES
           ('alarm', 'a', 'alarm', 'done', 'system', 2, '{T0}', '{T0}');"
    ))
    .unwrap();
    let ports = FakePorts::at(T0);
    let svc = TaskService::new(&db, &ports);
    let reopen = serde_json::from_value(serde_json::json!({ "taskId": "alarm", "actor": "agent", "by": "maintainer", "patch": { "status": "todo" } })).unwrap();
    svc.update(&reopen).unwrap();
    assert!(svc.claim(&serde_json::json!({ "taskId": "alarm", "maxAttempts": 2 })).unwrap().is_some(), "no turn started");
    let attempts: i64 = db.query_row("SELECT dispatch_attempts FROM tasks WHERE id = 'alarm'", [], |r| r.get(0)).unwrap();
    assert_eq!(attempts, 1);
}
