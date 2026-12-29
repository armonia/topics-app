//! A card that waits for a mail, over the server as it is built, with a git that is slow.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_attention::api::MailWaits;
use topics_server_dispatcher::engine::Handle;
use topics_server_tasks_api::{Request, TasksApi};

use super::owners_tests::{app, one};
use crate::wire::dispatcher::DispatcherHost;
use crate::wire::slow_git::{git, SlowGit};
use crate::App;

async fn post(app: &Arc<App>, path: &str, body: Value) -> (u16, Value) {
    let api = app.services.get::<TasksApi>();
    let request = Request { method: "POST".into(), path: path.into(), body: body.to_string().into_bytes(), ..Default::default() };
    let outcome = tokio::task::spawn_blocking(move || api.handle(&request)).await.unwrap().expect("a route");
    (outcome.reply.status, serde_json::from_slice(&outcome.reply.body).unwrap())
}

/// An agent asks to wait for a mail. While git answers the wait becomes `status` and the round
/// that wakes its card runs. The answer, then the card's status, chip and chat.
async fn wait_ended_while_git_is_slow(name: &str, status: &str) -> ((u16, Value), (String, Option<String>, Option<String>)) {
    let app = app(name);
    // The engine `dispatcher::start` spawns, with no beat: the wait goes through it.
    app.services.put(Arc::new(Handle::spawn(Arc::new(DispatcherHost { app: app.clone() })).unwrap()));
    let repo = app.ctx.data_dir.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-qb", "main"]);
    git(&repo, &["commit", "-qm", "first", "--allow-empty"]);
    git(&repo, &["checkout", "-qb", "card/one"]);
    git(&repo, &["commit", "-qm", "second", "--allow-empty"]);
    let boxes = json!([{ "name": "work", "addresses": ["me@example.com"], "agentsMayWait": true }]).to_string();
    let path = repo.to_string_lossy().into_owned();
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
    app.ctx.db.write(move |db| db.execute("UPDATE tasks SET status = 'in_progress', dispatch_state = 'working', assigned_topic_id = 'one' WHERE id = ?", [bound])).await.unwrap();

    let slow = SlowGit::on(&repo);
    let (asking, body) = (app.clone(), json!({ "task_id": id, "mailbox": "work", "from": "them@example.org", "expires_in_minutes": 60 }));
    let asked = tokio::spawn(async move { post(&asking, "/api/sessions/topic:one/mail-waits", body).await });
    let stopped = tokio::task::spawn_blocking(move || slow.stopped()).await.unwrap();
    assert_eq!(one::<i64>(&app, "SELECT COUNT(*) FROM mail_waits WHERE status = 'open'"), 1, "git was asked before the wait was written");
    let ended = format!("UPDATE mail_waits SET status = '{status}', matched_message_id = 7, wake_state = 'pending', wake_text = 'over'");
    app.ctx.db.write(move |db| db.execute(&ended, [])).await.unwrap();
    app.services.get::<MailWaits>().sweep().await.unwrap();
    assert_eq!(one::<String>(&app, "SELECT wake_state FROM mail_waits"), "delivered");
    drop(stopped);

    let answer = asked.await.unwrap();
    let left = app.ctx.db.read_blocking(|db| db.query_row("SELECT status, dispatch_state, assigned_topic_id FROM tasks", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))).unwrap();
    (answer, left)
}

/// Its wake found no card parked and is not sent twice: parked now, the card would sleep
/// until the deadline.
///
/// @covers RUSTSRV-10
#[tokio::test(flavor = "multi_thread")]
async fn a_mail_that_comes_while_git_answers_does_not_leave_the_card_asleep() {
    let ((status, answer), left) = wait_ended_while_git_is_slow("mail-came", "matched").await;
    assert_eq!(left, ("in_progress".into(), Some("working".into()), Some("one".into())), "{answer}");
    assert_eq!((status, &answer["status"], &answer["matchedMessageId"]), (200, &json!("matched"), &json!(7)), "{answer}");
}

/// Withdrawn from the screen: there is no mail to name, so the agent gets a refusal.
///
/// @covers RUSTSRV-10
#[tokio::test(flavor = "multi_thread")]
async fn a_mail_wait_withdrawn_while_git_answers_is_refused() {
    let ((status, answer), left) = wait_ended_while_git_is_slow("mail-withdrawn", "cancelled").await;
    assert_eq!(left, ("in_progress".into(), Some("working".into()), Some("one".into())), "{answer}");
    assert_eq!((status, &answer["code"]), (409, &json!("wait_over")), "{answer}");
}
