//! "Needs you" while the server runs, from the HTTP doors a window and a CLI use.
//! Without the wiring of `live` every one of these stays dark until the next restart.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use topics_server_attention::api::AttentionStore;
use topics_server_core::rusqlite::OptionalExtension;
use tower::ServiceExt;

use super::notices::locked;
use crate::App;

// Two seconds on a computer in use; a loaded Windows runner took longer to write the row.
const SOON: Duration = Duration::from_secs(10);

async fn call(app: &Arc<App>, method: &str, uri: &str, body: Value) -> (u16, Value) {
    let mut request = axum::http::Request::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json")
        .header("x-topics-action-origin", "interface")
        .body(axum::body::Body::from(body.to_string()))
        .unwrap();
    request.extensions_mut().insert(topics_server_core::Caller {
        role: Some(topics_server_core::Role::Owner),
        address: std::net::Ipv4Addr::LOCALHOST.into(),
        via_tunnel: false,
        ..topics_server_core::Caller::unknown()
    });
    let answer = app.router().with_state(app.ctx.clone()).oneshot(request).await.unwrap();
    let status = answer.status().as_u16();
    let said = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&said).unwrap_or_default())
}

/// A server with one chat, its board card's chat, and the attention started and at rest.
async fn server(name: &str) -> Arc<App> {
    let app = crate::wire::nodes::test_app(name);
    let rows = "INSERT INTO topics (id, name, slug, session_key, provider, created_at, updated_at) VALUES
           ('chat', 'A chat', 'c', 'topic:chat', 'claude-code', 'x', 'x'), ('of-card', 'w', 'w', 'topic:of-card', 'claude-code', 'x', 'x');
         INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('busy', 'p', 'At work', 'in_progress', 'of-card', 'x', 'x');";
    app.ctx.db.write(move |db| db.execute_batch(rows)).await.expect("rows");
    super::start(&app);
    // The first card proves the boot is over: until then what moves only waits its turn.
    let (status, first) = card(&app, "warm up", "review").await;
    assert_eq!(status, 200, "{first}");
    let subject = subject_of(&first);
    until(&app, &subject, Duration::from_secs(30), "needs-you", Some("review")).await;
    app
}

fn subject_of(card: &Value) -> String {
    format!("task:{}", card["id"].as_str().expect("a card"))
}

/// Born in the backlog, then moved as a person does on the board.
async fn card(app: &Arc<App>, text: &str, status: &str) -> (u16, Value) {
    let (created, body) = call(app, "POST", "/api/boards/p/tasks", json!({ "text": text, "status": "backlog", "allowDuplicate": true })).await;
    assert!((200..300).contains(&created), "{created} {body}");
    let card = if body["task"].is_object() { body["task"].clone() } else { body };
    let (moved, answer) = moved(app, &card, status).await;
    (moved, if moved == 200 { card } else { answer })
}

async fn moved(app: &Arc<App>, card: &Value, status: &str) -> (u16, Value) {
    call(app, "PATCH", &format!("/api/boards/p/tasks/{}", card["id"].as_str().unwrap()), json!({ "status": status })).await
}

/// What the table says: production is read there.
fn row(app: &Arc<App>, subject: &str) -> (String, Option<String>) {
    let (id, sql) = (subject.to_string(), "SELECT state, reason FROM subject_attention WHERE subject = ?");
    let kept = app.ctx.db.read_blocking(move |db| db.query_row(sql, [id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))).optional()).unwrap();
    kept.unwrap_or_else(|| ("idle".into(), None))
}

async fn until(app: &Arc<App>, subject: &str, within: Duration, state: &str, reason: Option<&str>) {
    let began = Instant::now();
    loop {
        let now = {
            let (app, subject) = (app.clone(), subject.to_string());
            tokio::task::spawn_blocking(move || row(&app, &subject)).await.unwrap()
        };
        if now.0 == state && now.1.as_deref() == reason {
            let live = locked(&app.services.get::<Mutex<AttentionStore>>()).get_attention(subject);
            assert_eq!(live["state"], state, "the store and its table disagree: {live}");
            return;
        }
        assert!(began.elapsed() < within, "{subject} is {now:?} after {within:?}, not {state} {reason:?}");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_card_in_review_needs_the_person_at_once_and_no_more_when_it_closes() {
    let app = server("live-review").await;
    let (status, delivered) = card(&app, "Look at this", "review").await;
    assert_eq!(status, 200, "{delivered}");
    let subject = subject_of(&delivered);
    until(&app, &subject, SOON, "needs-you", Some("review")).await;
    // The bell keeps a row of it.
    let rang = app.ctx.db.read_blocking(|db| db.query_row("SELECT COUNT(*) FROM notification_log WHERE group_key = ?", [&subject], |r| r.get::<_, i64>(0)));
    assert!(rang.unwrap() >= 1, "nothing in the bell");
    let (status, closed) = moved(&app, &delivered, "done").await;
    assert_eq!(status, 200, "{closed}");
    until(&app, &subject, SOON, "idle", None).await;
}

/// A service that writes the row by itself, with no method and no frame to the windows.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_card_moved_by_a_bare_statement_is_seen_too() {
    let app = server("live-bare").await;
    let sql = "UPDATE tasks SET status = 'review', review_at = '2026-01-01T00:00:00.000Z' WHERE id = 'busy'";
    app.ctx.db.write(move |db| db.execute(sql, [])).await.unwrap();
    until(&app, "task:busy", SOON, "needs-you", Some("review")).await;
    app.ctx.db.write(|db| db.execute("UPDATE tasks SET archived = 1 WHERE id = 'busy'", [])).await.unwrap();
    until(&app, "task:busy", SOON, "idle", None).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_permission_asked_mid_turn_lights_the_chat_until_the_answer() {
    let app = server("live-permission").await;
    let asked = {
        let app = app.clone();
        let body = json!({ "toolName": "Bash", "toolUseId": "tool1", "input": { "command": "ls" }, "legMs": 20_000 });
        tokio::spawn(async move { call(&app, "POST", "/api/sessions/topic%3Achat/permission", body).await })
    };
    until(&app, "topic:chat", SOON, "needs-you", Some("permission")).await;
    let (status, said) = call(&app, "POST", "/api/sessions/topic%3Achat/permission-response", json!({ "toolCallId": "tool1", "decision": "allow" })).await;
    assert_eq!(status, 200, "{said}");
    until(&app, "topic:chat", SOON, "idle", None).await;
    assert_eq!(asked.await.unwrap().1["decision"], "allow");
}

/// ATTN-19: a turn picked up after a restart keeps its hour; a new one has its own, whatever row an old cut turn left open.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_says_when_it_began_also_when_it_is_picked_up() {
    let app = server("live-turn-since").await;
    let write = |sql: &'static str| app.ctx.db.write(move |db| db.execute_batch(sql));
    let since = |open: bool| {
        let store = app.services.get::<Mutex<AttentionStore>>();
        tokio::task::spawn_blocking(move || {
            let mut store = locked(&store);
            if open { store.turn_started("topic:chat", None, None) } else { store.turn_ended("topic:chat", Default::default()) };
            store.get_attention("topic:chat")["turnSince"].as_str().map(str::to_string)
        })
    };
    write("INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order) VALUES ('m1', 'topic:chat', 'assistant', '', 1, '2026-01-01T10:00:00.000Z', 1);").await.unwrap();
    assert_eq!(since(true).await.unwrap().as_deref(), Some("2026-01-01T10:00:00.000Z"));
    assert_eq!(since(false).await.unwrap(), None);
    write("INSERT INTO messages (id, session_key, role, content, partial, timestamp, sort_order) VALUES ('m2', 'topic:chat', 'user', 'go', 0, '2026-01-02T10:00:00.000Z', 2);").await.unwrap();
    let fresh = since(true).await.unwrap().expect("a turn is open");
    assert!(fresh.as_str() > "2026-01-02T10:00:00.000Z", "{fresh}");
}

/// Asked in a chat it lights the chat; asked by a board agent, its card.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_question_that_stops_the_agent_lights_its_chat_or_its_card() {
    let app = server("live-question").await;
    for (session, subject) in [("topic:chat", "topic:chat"), ("topic:of-card", "task:busy")] {
        let asking = {
            let (app, uri) = (app.clone(), format!("/api/sessions/{}/ask-user", session.replace(':', "%3A")));
            let body = json!({ "questions": [{ "question": "Blue or red?", "class": "visual", "options": [{ "label": "Blue" }, { "label": "Red" }] }], "legMs": 20_000 });
            tokio::spawn(async move { call(&app, "POST", &uri, body).await })
        };
        until(&app, subject, SOON, "needs-you", Some("question")).await;
        asking.abort();
    }
    until(&app, "topic:of-card", SOON, "idle", None).await;
}

/// The question an agent leaves on its card while it goes on working.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_question_left_on_a_card_at_work_lights_it_until_it_is_withdrawn() {
    let app = server("live-open-question").await;
    let body = json!({ "question": "Which colour?", "class": "visual", "options": [{ "label": "Blue", "recommended": true }, { "label": "Red" }] });
    let (status, said) = call(&app, "POST", "/api/sessions/topic%3Aof-card/open-questions", body).await;
    assert!((200..300).contains(&status), "{status} {said}");
    until(&app, "task:busy", SOON, "needs-you", Some("question")).await;
    app.ctx.db.write(|db| db.execute("UPDATE open_questions SET status = 'withdrawn' WHERE task_id = 'busy'", [])).await.unwrap();
    until(&app, "task:busy", SOON, "idle", None).await;
}
