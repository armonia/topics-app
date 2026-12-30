//! One mail wait per card, over the server as it is built.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_dispatcher::engine::Handle;
use topics_server_tasks_api::{Request, TasksApi};

use super::owners_tests::{app, one};
use crate::wire::dispatcher::DispatcherHost;
use crate::App;

async fn post(app: &Arc<App>, path: &str, body: Value) -> (u16, Value) {
    let api = app.services.get::<TasksApi>();
    let request = Request { method: "POST".into(), path: path.into(), body: body.to_string().into_bytes(), ..Default::default() };
    let outcome = tokio::task::spawn_blocking(move || api.handle(&request)).await.unwrap().expect("a route");
    (outcome.reply.status, serde_json::from_slice(&outcome.reply.body).unwrap())
}

/// The second wait took the card over: the first mail woke nothing and the card slept until
/// the second one or the deadline. The card was launched, so its attempt is still running.
///
/// @covers RUSTSRV-10
#[tokio::test(flavor = "multi_thread")]
async fn a_second_mail_wait_on_a_card_is_refused_and_names_the_first() {
    let app = app("second-mail");
    app.services.put(Arc::new(Handle::spawn(Arc::new(DispatcherHost { app: app.clone() })).unwrap()));
    let boxes = json!([{ "name": "work", "addresses": ["me@example.com"], "agentsMayWait": true }]).to_string();
    let path = app.ctx.data_dir.to_string_lossy().into_owned();
    app.ctx
        .db
        .write(move |db| {
            db.execute("INSERT OR IGNORE INTO app_settings (id) VALUES (1)", [])?;
            db.execute("UPDATE app_settings SET mailboxes_json = ? WHERE id = 1", [boxes])?;
            db.execute("INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES ('one', 'one', 'one', 'topic:one', ?, 'x', 'x')", [path])
        })
        .await
        .unwrap();
    let (made, card) = post(&app, "/api/sessions/topic:one/tasks", json!({ "text": "Ask the supplier for the invoice" })).await;
    assert_eq!(made, 201, "{card}");
    let id = card["id"].as_str().unwrap().to_string();
    let bound = id.clone();
    app.ctx
        .db
        .write(move |db| {
            db.execute("UPDATE tasks SET status = 'in_progress', dispatch_state = 'working', assigned_topic_id = 'one' WHERE id = ?", [&bound])?;
            db.execute("INSERT INTO task_attempts (id, task_id, idx, topic_id, state, created_at) VALUES ('a1', ?, 1, 'one', 'running', '2026-01-01')", [&bound])
        })
        .await
        .unwrap();
    let ask = |from: &str| json!({ "task_id": id, "mailbox": "work", "from": from, "expires_in_minutes": 60 });

    let (status, first) = post(&app, "/api/sessions/topic:one/mail-waits", ask("them@example.org")).await;
    assert_eq!((status, &first["parked"]), (200, &json!(true)), "{first}");
    let (status, second) = post(&app, "/api/sessions/topic:one/mail-waits", ask("other@example.org")).await;
    assert_eq!((status, &second["code"]), (409, &json!("already_waiting")), "{second}");
    let first = first["waitId"].as_str().unwrap();
    assert!(second["error"].as_str().unwrap().contains(first), "{second}");
    assert_eq!(one::<String>(&app, "SELECT wait_reason FROM tasks"), format!("mail-wait:{first}"));
    assert_eq!(one::<i64>(&app, "SELECT COUNT(*) FROM mail_waits"), 1);
}
