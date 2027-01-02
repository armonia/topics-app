//! A session reads the card of another project and writes nothing on it, over
//! the server as it is built: the refusal lives in the service each door calls.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_dispatcher::engine::Handle;
use topics_server_tasks_api::{Request, TasksApi};

use super::owners_tests::{app, one};
use crate::wire::dispatcher::DispatcherHost;
use crate::App;

async fn send(app: &Arc<App>, method: &str, path: &str, body: Value) -> (u16, Value) {
    let api = app.services.get::<TasksApi>();
    let request = Request { method: method.into(), path: path.into(), body: body.to_string().into_bytes(), ..Default::default() };
    let outcome = tokio::task::spawn_blocking(move || api.handle(&request)).await.unwrap().expect("a route");
    (outcome.reply.status, serde_json::from_slice(&outcome.reply.body).unwrap())
}

/// @covers KANBAN-OTHER-BOARD-CARD-01
#[tokio::test(flavor = "multi_thread")]
async fn a_card_of_another_project_is_read_and_never_written() {
    let app = app("other-board");
    app.services.put(Arc::new(Handle::spawn(Arc::new(DispatcherHost { app: app.clone() })).unwrap()));
    let path = app.ctx.data_dir.to_string_lossy().into_owned();
    app.ctx
        .db
        .write(move |db| {
            db.execute("INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES ('one', 'one', 'one', 'topic:one', ?, 'x', 'x')", [path])?;
            db.execute_batch(
                "INSERT INTO tasks (id, project_id, text, description, status, created_at, updated_at) VALUES ('far00000-1', 'alpha-1a2b3c', 'Header', 'Sixteen pixels', 'todo', '2026-01-01', '2026-01-01');
                 INSERT INTO task_comments (id, task_id, author, content, created_at) VALUES ('c1', 'far00000-1', 'agent:x', 'half done', '2026-01-01');",
            )
        })
        .await
        .unwrap();
    let card = "/api/sessions/topic:one/tasks/far00000-1";

    for reference in [card, "/api/sessions/topic:one/tasks/far00000"] {
        let (status, got) = send(&app, "GET", reference, Value::Null).await;
        assert_eq!((status, &got["otherProject"]), (200, &json!("alpha")), "{got}");
        assert_eq!((&got["task"]["description"], &got["comments"][0]["content"]), (&json!("Sixteen pixels"), &json!("half done")), "{got}");
    }

    let row = || one::<String>(&app, "SELECT json_array(t.status, t.text, t.priority, t.dispatch_state, t.updated_at, (SELECT COUNT(*) FROM task_comments), (SELECT COUNT(*) FROM task_labels), (SELECT COUNT(*) FROM card_step_owners)) FROM tasks t");
    let before = row();
    for (method, door, body) in [
        ("PATCH", "", json!({ "text": "Mine now" })),
        ("PATCH", "", json!({ "status": "in_progress" })),
        ("PATCH", "", json!({ "status": "review", "summary": "done" })),
        ("POST", "/comments", json!({ "content": "hello" })),
        ("PUT", "/labels", json!({ "labels": ["bugfix"] })),
        ("POST", "/defer", json!({ "reason": "the CI is running", "minutes": 5 })),
        ("POST", "/person", json!({ "quote": "I will do it" })),
    ] {
        let (status, said) = send(&app, method, &format!("{card}{door}"), body.clone()).await;
        assert_eq!((status, &said["code"]), (404, &json!("not_found")), "{method} {door} {body}: {said}");
        assert_eq!(row(), before, "{method} {door} {body}");
    }
}
