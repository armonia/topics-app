//! @covers OPENQ-16
//!
//! A question somebody else reads the answer of (```` ```question no-resume ````):
//! neither asking it nor pressing its buttons moves the card or wakes its agent.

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

#[tokio::test(flavor = "multi_thread")]
async fn a_no_resume_question_and_its_button_leave_the_card_in_review() {
    let app = app("no-resume");
    // The engine of the dispatcher, with no beat: without one no comment ever moves a card.
    let host = crate::wire::dispatcher::DispatcherHost { app: app.clone() };
    app.services.put(Arc::new(topics_server_dispatcher::engine::Handle::spawn(Arc::new(host)).unwrap()));
    app.ctx
        .db
        .write(|db| {
            db.execute_batch(
                "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'chat', 'chat', 'topic:t', 'x', 'x');
                 INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at)
                   VALUES ('commented', 'p', 'a', 'review', 't', '2026-01-01', '2026-01-01'), ('sent', 'p', 'b', 'review', 't', '2026-01-01', '2026-01-01');",
            )
        })
        .await
        .unwrap();
    let question = "Approved, but it touches the interface.\n```question no-resume\nMerge it?\n- Yes, merge (recommended)\n- No, wait\n```";
    let status = |id: &str| one::<String>(&app, &format!("SELECT status FROM tasks WHERE id = '{id}'"));
    let system = |id: &str| one::<i64>(&app, &format!("SELECT COUNT(*) FROM task_comments WHERE task_id = '{id}' AND (author = 'system' OR kind = 'status')"));

    for id in ["commented", "sent"] {
        let (code, asked) = post(&app, &format!("/api/boards/p/tasks/{id}/comments"), json!({ "content": question }), false).await;
        assert_eq!((code, status(id).as_str(), system(id)), (201, "review", 0), "asking it: {asked}");
    }
    let asked: String = one(&app, "SELECT id FROM task_comments WHERE task_id = 'commented'");

    let (code, said) = post(&app, "/api/boards/p/tasks/commented/comments", json!({ "content": "Yes, merge (recommended)", "answerTo": asked }), true).await;
    assert_eq!((code, status("commented").as_str(), system("commented")), (201, "review", 0), "{said}");
    // The column sends the label, as a send-back.
    let (code, said) = post(&app, "/api/boards/p/tasks/sent/review", json!({ "decision": "reject", "comment": "Yes, merge" }), true).await;
    assert_eq!((code, status("sent").as_str(), system("sent")), (200, "review", 0), "{said}");
    let answers: i64 = one(&app, "SELECT COUNT(*) FROM task_comments WHERE author = 'user' AND content LIKE 'Yes, merge%'");
    assert_eq!(answers, 2, "the asker finds the person's words in each thread");

    // Words of their own are still a send-back.
    post(&app, "/api/boards/p/tasks/sent/comments", json!({ "content": question }), false).await;
    post(&app, "/api/boards/p/tasks/sent/review", json!({ "decision": "reject", "comment": "change the button first" }), true).await;
    assert_ne!(status("sent"), "review");
}
