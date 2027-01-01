//! @covers OUTBOUND-03
//!
//! An option pressed in the card's drawer reaches the agent while its block is
//! the question the card waits on, and is dead once it is not.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_tasks_api::{Request, TasksApi};

use super::owners_tests::{app, one};
use crate::App;

async fn post(app: &Arc<App>, path: &str, body: Value, person: bool) -> (u16, Value) {
    let api = app.services.get::<TasksApi>();
    let headers = if person { vec![("x-topics-action-origin".into(), "interface".into())] } else { vec![] };
    let request = Request { method: "POST".into(), path: path.into(), headers, body: body.to_string().into_bytes(), ..Default::default() };
    let outcome = tokio::task::spawn_blocking(move || api.handle(&request)).await.unwrap().expect("a route");
    (outcome.reply.status, serde_json::from_slice(&outcome.reply.body).unwrap())
}

/// A card whose agent asked `questions`, in order. The registry of routed
/// questions is empty, as it is for a block of the agent's own and after a restart.
async fn asked(name: &str, status: &str, questions: &[&str]) -> (Arc<App>, Vec<String>) {
    let app = app(name);
    let host = crate::wire::dispatcher::DispatcherHost { app: app.clone() };
    app.services.put(Arc::new(topics_server_dispatcher::engine::Handle::spawn(Arc::new(host)).unwrap()));
    let seed = format!(
        "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'chat', 'chat', 'topic:t', 'x', 'x');
         INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('c', 'p', 'a', '{status}', 't', '2026-01-01', '2026-01-01');"
    );
    app.ctx.db.write(move |db| db.execute_batch(&seed)).await.unwrap();
    let mut ids = Vec::new();
    for question in questions {
        // The agent's own door: the board's signs the row as the person.
        let body = json!({ "content": question, "options": ["Blue (recommended)", "Grey"], "humanAskShort": question, "humanAskYes": "It is painted." });
        let (code, said) = post(&app, "/api/sessions/topic:t/tasks/c/comments", body, false).await;
        assert!(code < 300, "{said}");
        ids.push(said["id"].as_str().unwrap().to_string());
    }
    assert_eq!(one::<String>(&app, "SELECT status FROM tasks WHERE id = 'c'"), status, "asking moves nothing");
    (app, ids)
}

async fn press(app: &Arc<App>, block: &str) -> Value {
    let (code, said) = post(app, "/api/boards/p/tasks/c/comments", json!({ "content": "Grey", "answerTo": block }), true).await;
    // 201 when the comment goes on to the agent, 200 when it stays a note.
    assert!(code == 200 || code == 201, "{said}");
    said["delivery"].clone()
}

fn explained(app: &Arc<App>) -> i64 {
    one(app, "SELECT COUNT(*) FROM task_comments WHERE author = 'system' AND content LIKE '%non e'' stato consegnato a nessuno%'")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_press_on_the_pending_question_is_delivered_once() {
    let (app, ids) = asked("press-pending", "review", &["Which colour?"]).await;
    assert_eq!((press(&app, &ids[0]).await, explained(&app)), (json!("queued"), 0));
    assert_eq!(one::<String>(&app, "SELECT status FROM tasks WHERE id = 'c'"), "in_progress");
    // The second press of a double click answers nothing.
    assert_eq!(press(&app, &ids[0]).await, json!("note"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_press_on_a_superseded_question_wakes_nobody_and_says_so() {
    let (app, ids) = asked("press-superseded", "review", &["Which colour?", "Which colour for the footer?"]).await;
    assert_eq!((press(&app, &ids[0]).await, explained(&app)), (json!("note"), 1));
    assert_eq!(one::<String>(&app, "SELECT status FROM tasks WHERE id = 'c'"), "review");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_press_after_a_restart_is_delivered_to_the_working_card() {
    let (app, ids) = asked("press-restart", "in_progress", &["Which colour?"]).await;
    assert_eq!((press(&app, &ids[0]).await, explained(&app)), (json!("queued"), 0));
}
