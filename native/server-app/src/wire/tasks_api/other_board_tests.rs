//! A session reads the card of another project and writes nothing on it, unless
//! its chat created it: then it comments on it and starts it, nothing else. Over
//! the server as it is built.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_dispatcher::engine::Handle;
use topics_server_tasks_api::{Request, TasksApi};

use super::owners_tests::{app, one};
use crate::wire::dispatcher::DispatcherHost;
use crate::wire::nodes::session_token_headers;
use crate::App;

async fn send(app: &Arc<App>, method: &str, path: &str, body: Value) -> (u16, Value) {
    send_as(app, None, method, path, body).await
}

/// `speaker`: the session whose token the request carries.
async fn send_as(app: &Arc<App>, speaker: Option<&str>, method: &str, path: &str, body: Value) -> (u16, Value) {
    let api = app.services.get::<TasksApi>();
    let headers = speaker.map(session_token_headers).unwrap_or_default().into_iter().map(|(name, value)| (name.to_string(), value)).collect();
    let request = Request { method: method.into(), path: path.into(), headers, body: body.to_string().into_bytes(), ..Default::default() };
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

/// @covers KANBAN-OTHER-BOARD-CARD-02
#[tokio::test(flavor = "multi_thread")]
async fn the_chat_that_created_a_card_comments_on_it_and_starts_it_from_another_board() {
    let app = app("own-far-card");
    app.services.put(Arc::new(Handle::spawn(Arc::new(DispatcherHost { app: app.clone() })).unwrap()));
    let path = app.ctx.data_dir.to_string_lossy().into_owned();
    app.ctx
        .db
        .write(move |db| {
            for topic in ["one", "two"] {
                db.execute("INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES (?1, ?1, ?1, 'topic:' || ?1, ?2, 'x', 'x')", [topic, &path])?;
            }
            db.execute_batch(
                "INSERT INTO tasks (id, project_id, text, status, created_by_topic_id, created_at, updated_at) VALUES ('far00000-1', 'alpha-1a2b3c', 'Header', 'backlog', 'one', '2026-01-01', '2026-01-01');",
            )
        })
        .await
        .unwrap();
    let row = || one::<String>(&app, "SELECT json_array(t.project_id, t.status, t.text, t.priority, t.dispatch_state, (SELECT COUNT(*) FROM task_comments), (SELECT COUNT(*) FROM task_labels)) FROM tasks t");
    let born = row();

    // Another chat, and a request with no token: refused, and told where the card is.
    for (speaker, chat) in [(Some("topic:two"), "two"), (None, "one")] {
        let card = format!("/api/sessions/topic:{chat}/tasks/far00000-1");
        for (method, door, body) in [("POST", "/comments", json!({ "content": "hello" })), ("PATCH", "", json!({ "status": "todo" }))] {
            let (status, said) = send_as(&app, speaker, method, &format!("{card}{door}"), body).await;
            assert_eq!((status, &said["code"]), (404, &json!("not_found")), "{speaker:?} {method}: {said}");
            assert!(said["error"].as_str().unwrap().contains("«alpha»"), "{said}");
        }
        assert_eq!(send_as(&app, speaker, "GET", &card, Value::Null).await.1["createdHere"], Value::Null);
    }
    assert_eq!(row(), born);

    let card = "/api/sessions/topic:one/tasks/far00000-1";
    let mine = Some("topic:one");
    assert_eq!(send_as(&app, mine, "GET", card, Value::Null).await.1["createdHere"], json!(true));
    for body in [json!({ "text": "Renamed" }), json!({ "status": "review", "summary": "done" }), json!({ "status": "done" }), json!({ "status": "todo", "priority": 0 })] {
        let (status, said) = send_as(&app, mine, "PATCH", card, body.clone()).await;
        assert_eq!((status, &said["code"]), (403, &json!("other_board")), "{body}: {said}");
    }
    for (method, door, body) in [("PUT", "/labels", json!({ "labels": ["bugfix"] })), ("POST", "/defer", json!({ "reason": "the CI is running", "minutes": 5 })), ("POST", "/person", json!({ "quote": "I will do it" }))] {
        assert_eq!(send_as(&app, mine, method, &format!("{card}{door}"), body).await.0, 404, "{door}");
    }
    assert_eq!(row(), born);

    for reference in [card, "/api/sessions/topic:one/tasks/far00000"] {
        let (status, said) = send_as(&app, mine, "POST", &format!("{reference}/comments"), json!({ "content": format!("note on {reference}") })).await;
        assert_eq!((status, &said["taskTitle"]), (201, &json!("Header")), "{said}");
    }
    let (status, started) = send_as(&app, mine, "PATCH", card, json!({ "status": "todo" })).await;
    assert_eq!((status, &started["status"], &started["projectId"]), (200, &json!("todo"), &json!("alpha-1a2b3c")), "{started}");
    assert_eq!(one::<i64>(&app, "SELECT COUNT(*) FROM task_comments WHERE author = 'agent:one'"), 2);
    // Started once: what follows is the work of the other board.
    for status in ["in_progress", "backlog", "review"] {
        assert_eq!(send_as(&app, mine, "PATCH", card, json!({ "status": status })).await.0, 403, "{status}");
    }
    assert_eq!(one::<String>(&app, "SELECT status FROM tasks"), "todo");
}

/// @covers KANBAN-OTHER-BOARD-CARD-02
#[tokio::test(flavor = "multi_thread")]
async fn a_card_born_on_the_board_its_title_names_says_so_to_who_creates_it() {
    let app = app("born-far");
    let here = app.ctx.data_dir.to_string_lossy().into_owned();
    let there = app.ctx.home.join("lighthouse");
    std::fs::create_dir_all(&there).unwrap();
    let there = there.to_string_lossy().into_owned();
    app.ctx
        .db
        .write(move |db| {
            db.execute("INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES ('one', 'one', 'one', 'topic:one', ?, 'x', 'x')", [here])?;
            db.execute("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'lighthouse', 'lighthouse', ?, 'x', 'x')", [there])
        })
        .await
        .unwrap();
    let tasks = "/api/sessions/topic:one/tasks";
    let (status, near) = send_as(&app, Some("topic:one"), "POST", tasks, json!({ "text": "Paint the door" })).await;
    assert_eq!((status, &near["otherProject"]), (201, &Value::Null), "{near}");
    let (status, far) = send_as(&app, Some("topic:one"), "POST", tasks, json!({ "text": "Quality levels on lighthouse" })).await;
    assert_eq!((status, &far["otherProject"]), (201, &json!("lighthouse")), "{far}");
    assert_ne!(far["projectId"], near["projectId"]);
}
