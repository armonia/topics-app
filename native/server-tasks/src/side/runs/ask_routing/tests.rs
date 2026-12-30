//! A question and the server restarting under it: one row in the thread.
//!
//! @covers ASK-03

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;

use super::RoutedAsks;
use crate::fake::FakePorts;
use crate::service::write::tests::database;
use crate::{AddCommentArgs, TaskService};

const T0: &str = "2026-12-30T10:00:00.000Z";

fn board() -> Connection {
    let db = database();
    db.execute_batch(&format!(
        "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'p', 'p', '/w/p', '{T0}', '{T0}');
         INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('t', 'p', 't', 'in_progress', '{T0}', '{T0}');"
    ))
    .unwrap();
    db
}

/// The thread, written by the real writer, `minute` after `T0`.
fn say(db: &Connection, minute: u32, id: usize, author: &str, content: &str, options: Vec<String>) {
    let ports = FakePorts::at(&format!("2026-12-30T10:{minute:02}:00.000Z"));
    ports.ids.store(id - 1, std::sync::atomic::Ordering::SeqCst);
    let args = AddCommentArgs {
        task_id: "t".into(),
        author: author.into(),
        content: content.into(),
        question_options: Some(options),
        ..Default::default()
    };
    TaskService::new(db, &ports).add_comment(&args).unwrap();
}

/// One leg of the question; a row it asks for is written as `id-{next}`.
fn ask(db: &Connection, asks: &RoutedAsks, minute: u32, next: usize, question: &Value) -> (String, usize) {
    let mut ports = FakePorts::at(T0);
    ports.answers = json!({ "owners": { "topic:a": { "taskId": "t", "projectId": "p" } }, "commentId": format!("id-{next}") });
    let routed = asks.route(db, &ports, "topic:a", std::slice::from_ref(question)).unwrap();
    assert_eq!((routed.shown, routed.created.is_some()), (true, true));
    let calls = ports.calls.lock().unwrap();
    for call in calls.iter().filter_map(|c| c.get("comment")) {
        let options = call["options"].as_array().unwrap().iter().map(|o| o.as_str().unwrap().to_string()).collect();
        say(db, minute, next, "agent", call["content"].as_str().unwrap(), options);
    }
    (routed.ask_id.unwrap(), calls.len())
}

fn rows(db: &Connection) -> i64 {
    db.query_row("SELECT COUNT(*) FROM task_comments WHERE task_id = 't'", [], |r| r.get(0)).unwrap()
}

fn colour() -> Value {
    json!({ "question": "Which colour?\nPick one.", "header": "colour", "options": [{ "label": "Blue" }, { "label": "Red" }] })
}

#[test]
fn a_restart_takes_back_the_open_question_and_the_answer_reaches_who_waits() {
    for question in [colour(), json!({ "question": "Which colour?\nPick one.", "header": "colour" })] {
        let db = board();
        assert_eq!(ask(&db, &RoutedAsks::default(), 1, 1, &question), ("id-1".into(), 1));
        // The restart: the registry is gone, the thread is not.
        let asks = RoutedAsks::default();
        assert_eq!(ask(&db, &asks, 2, 2, &question), ("id-1".into(), 0));
        assert_eq!(rows(&db), 1);
        let mut ports = FakePorts::at(T0);
        ports.answers = json!({});
        assert!(asks.answer(&ports, "t", "Blue", Some("id-1")).delivered);
        assert_eq!(*ports.calls.lock().unwrap(), [json!({ "deliver": ["topic:a", { "colour": "Blue" }] })]);
    }
}

#[test]
fn an_answered_question_asked_again_is_written_again() {
    let db = board();
    ask(&db, &RoutedAsks::default(), 1, 1, &colour());
    say(&db, 2, 2, "user", "Blue", Vec::new());
    assert_eq!(ask(&db, &RoutedAsks::default(), 3, 3, &colour()).0, "id-3");
    assert_eq!(rows(&db), 3);
    // Answered in the chat: the thread says nothing, the registry remembers.
    let asks = RoutedAsks::default();
    ask(&db, &asks, 4, 4, &colour());
    asks.clear("id-3");
    assert_eq!(ask(&db, &asks, 5, 5, &colour()).0, "id-5");
}

#[test]
fn another_question_is_written() {
    let db = board();
    ask(&db, &RoutedAsks::default(), 1, 1, &colour());
    let size = json!({ "question": "Which size?", "options": [{ "label": "S" }] });
    assert_eq!(ask(&db, &RoutedAsks::default(), 2, 2, &size).0, "id-2");
    assert_eq!(rows(&db), 2);
}
