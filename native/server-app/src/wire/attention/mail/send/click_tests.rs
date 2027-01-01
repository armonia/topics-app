//! @covers OUTBOUND-03
//!
//! A «Conferma» pressed in the card's drawer runs nothing once its request gave
//! up or was used. Actions are counted where they are ordered: the sends the mail
//! service schedules (held, because a test server never calls `start`), and the
//! card leaving review for its agent. The rows of the thread are written by the
//! writers the gate uses.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_attention::api::{MailSender, MailTask, MAIL_DELIVERY_KIND};
use topics_server_metering::schedule::deliver::registry;
use topics_server_tasks::ports::RunPorts;
use topics_server_tasks_api::{Request, TasksApi};

use super::{locked, Board, Boot};
use crate::wire::tasks_api::owners_tests::{app, one};
use crate::App;

const NOT_SENT: &str = "Invio NON partito (work a them@example.org, oggetto \"Invoice\"): the person did not confirm";

/// The same database under new services: what a restart keeps and what it loses.
fn restart(old: &Arc<App>) -> Arc<App> {
    let new = App::build(old.ctx.clone(), old.root.clone(), 1);
    with_dispatcher(&new);
    new
}

fn with_dispatcher(app: &Arc<App>) {
    let host = crate::wire::dispatcher::DispatcherHost { app: app.clone() };
    app.services.put(Arc::new(topics_server_dispatcher::engine::Handle::spawn(Arc::new(host)).unwrap()));
}

/// A card in review whose thread asks «Conferma» or «Annulla», and the id of that row.
async fn confirmation(name: &str) -> (Arc<App>, String) {
    for (key, value) in [("TOPICS_MAIL_CLI", "/bin/false"), ("TOPICS_MAIL_ACCOUNT", "work"), ("TOPICS_MAIL_FROM", "me@example.com"), ("TOPICS_MAIL_ACCOUNTS", "work:me@example.com")] {
        std::env::set_var(key, value);
    }
    let app = app(name);
    with_dispatcher(&app);
    app.ctx
        .db
        .write(|db| {
            db.execute_batch(
                "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'chat', 'chat', 'topic:t', 'x', 'x');
                 INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('c', 'p', 'a', 'review', 't', '2026-01-01', '2026-01-01');",
            )
        })
        .await
        .unwrap();
    let board = app.services.get::<Board>();
    let comment = json!({ "taskId": "c", "projectId": "p", "sessionKey": "topic:t", "content": "Invio una mail dall'account work.", "options": ["Conferma", "Annulla"] });
    let id = tokio::task::spawn_blocking(move || board.ask_comment(comment)).await.unwrap().expect("the question row");
    (app, id)
}

/// The row of the register a mail waits in, as the route holds it before asking.
async fn hold_mail(app: &Arc<App>, ask_id: &str) {
    let payload = json!({ "sessionKey": "topic:t", "account": "work", "to": "them@example.org", "subject": "Invoice", "body": "x", "frozen": { "dir": "", "files": [] }, "askId": ask_id });
    let held = app.ctx.db.write(move |db| Ok(registry::hold(db, "k", MAIL_DELIVERY_KIND, &payload, 1).unwrap())).await.unwrap();
    assert!(held);
}

/// The gate gave up: the row leaves `pending` and the thread gets its quiet line.
async fn give_up(app: &Arc<App>) {
    let sender = app.services.get::<MailSender>();
    tokio::task::spawn_blocking(move || {
        assert!(sender.ledger.registry.drop_pending("k", "nobody confirmed").unwrap());
        assert!(sender.ports.trace("topic:t", NOT_SENT));
    })
    .await
    .unwrap();
}

async fn press(app: &Arc<App>, ask_id: &str) -> Value {
    let api = app.services.get::<TasksApi>();
    let body = json!({ "content": "Conferma", "answerTo": ask_id }).to_string().into_bytes();
    let headers = vec![("x-topics-action-origin".into(), "interface".into())];
    let request = Request { method: "POST".into(), path: "/api/boards/p/tasks/c/comments".into(), headers, body, ..Default::default() };
    let outcome = tokio::task::spawn_blocking(move || api.handle(&request)).await.unwrap().expect("a route");
    let said: Value = serde_json::from_slice(&outcome.reply.body).unwrap();
    // 201 when the comment goes on to the agent, 200 when it stays a note or answers a mail.
    assert!(matches!(outcome.reply.status, 200 | 201), "{said}");
    said["delivery"].clone()
}

fn sends(app: &Arc<App>) -> usize {
    let boot = app.services.get::<Boot>();
    let held = locked(&boot.held);
    held.as_ref().expect("never started").iter().filter(|(task, ..)| matches!(task, MailTask::Send { .. })).count()
}

fn status(app: &Arc<App>) -> String {
    one(app, "SELECT status FROM tasks WHERE id = 'c'")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_confirm_on_a_mail_that_gave_up_sends_nothing_before_and_after_a_restart() {
    let (app, ask) = confirmation("mail-expired").await;
    hold_mail(&app, &ask).await;
    give_up(&app).await;
    // The shape of the gate's line: the agent's, and quiet, so the block is still the pending one.
    let row: String = one(&app, &format!("SELECT author || ' ' || kind || ' ' || quiet FROM task_comments WHERE content LIKE 'Invio NON partito%' AND id != '{ask}'"));
    assert_eq!(row, "agent comment 1");
    assert_eq!((press(&app, &ask).await, sends(&app), status(&app).as_str()), (json!("note"), 0, "review"));
    let app = restart(&app);
    assert_eq!((press(&app, &ask).await, sends(&app), status(&app).as_str()), (json!("note"), 0, "review"));
}

/// A Google call keeps no register row: once its request is over, the word reaches nobody.
#[tokio::test(flavor = "multi_thread")]
async fn a_confirm_with_no_register_row_runs_nothing_and_wakes_nobody() {
    let (app, ask) = confirmation("google-expired").await;
    let sender = app.services.get::<MailSender>();
    tokio::task::spawn_blocking(move || assert!(sender.ports.trace("topic:t", NOT_SENT))).await.unwrap();
    assert_eq!((press(&app, &ask).await, sends(&app), status(&app).as_str()), (json!("note"), 0, "review"));
    let app = restart(&app);
    assert_eq!((press(&app, &ask).await, sends(&app), status(&app).as_str()), (json!("note"), 0, "review"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_double_confirm_on_a_waiting_mail_sends_once_and_a_used_one_never_again() {
    let (app, ask) = confirmation("mail-twice").await;
    hold_mail(&app, &ask).await;
    let app = restart(&app);
    let (first, second) = tokio::join!(press(&app, &ask), press(&app, &ask));
    assert_eq!(sends(&app), 1, "{first} {second}");
    press(&app, &ask).await;
    assert_eq!((sends(&app), status(&app).as_str()), (1, "review"));
    let app = restart(&app);
    assert_eq!((press(&app, &ask).await, sends(&app)), (json!("note"), 0));
}
