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

pub(super) async fn call(app: &Arc<App>, method: &str, uri: &str, body: Value) -> (u16, Value) {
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
            let body = json!({ "questions": [{ "question": "Do I paint the door blue or red?", "class": "visual", "options": [{ "label": "Blue" }, { "label": "Red" }] }], "legMs": 20_000 });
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
    let body = json!({ "question": "Which colour do I paint it?", "class": "visual", "options": [{ "label": "Blue", "recommended": true }, { "label": "Red" }] });
    let (status, said) = call(&app, "POST", "/api/sessions/topic%3Aof-card/open-questions", body).await;
    assert!((200..300).contains(&status), "{status} {said}");
    until(&app, "task:busy", SOON, "needs-you", Some("question")).await;
    app.ctx.db.write(|db| db.execute("UPDATE open_questions SET status = 'withdrawn' WHERE task_id = 'busy'", [])).await.unwrap();
    until(&app, "task:busy", SOON, "idle", None).await;
}

pub(super) const TORN: &str = "The copies take 6 GB. Do I delete the old copies tonight?";
const PIN_DOOR: &str = "/api/sessions/topic%3Aof-card/open-questions";
const ASK_DOOR: &str = "/api/sessions/topic%3Aof-card/ask-user";

pub(super) fn two_answers() -> Value {
    json!([{ "label": "Yes", "recommended": true }, { "label": "No" }])
}
fn pin(question: &str, class: &str) -> Value {
    json!({ "question": question, "class": class, "options": two_answers() })
}
/// One leg of the question that stops the agent.
fn leg(question: &str, class: &str) -> Value {
    json!({ "questions": [pin(question, class)], "legMs": 100 })
}
fn rows(app: &Arc<App>, sql: &'static str) -> i64 {
    app.ctx.db.read_blocking(move |db| db.query_row(sql, [], |r| r.get(0))).unwrap()
}
fn pinned(app: &Arc<App>) -> i64 {
    rows(app, "SELECT COUNT(*) FROM open_questions WHERE task_id = 'busy' AND status = 'open'")
}
fn in_thread(app: &Arc<App>) -> i64 {
    rows(app, "SELECT COUNT(*) FROM task_comments WHERE task_id = 'busy' AND content LIKE '%```question%'")
}
/// Why the card at work is not among the person's requests.
pub(super) async fn aside(app: &Arc<App>) -> Option<&'static str> {
    let (status, said) = call(app, "GET", "/api/boards/p/tasks/busy", Value::Null).await;
    assert_eq!(status, 200, "{said}");
    let card = serde_json::from_value(said["task"].clone()).expect("a card");
    topics_server_tasks::pure::person_wait::why_not_person(&card, topics_server_core::js::now_ms())
}
/// The example a refusal gives, as an agent reads it off its text.
fn example(refusal: &str) -> String {
    refusal.split("e.g. \"").nth(1).and_then(|rest| rest.split('"').next()).expect("an example").to_string()
}

/// The refusal says what is missing and how to send it: the next call, made of the example in its own text, is taken.
/// A chat with no card shows the question whole, and refuses nothing.
///
/// @covers KANBAN-REVIEW-OPTIONS-01
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_question_is_taken_when_it_is_asked_as_the_refusal_says() {
    let app = server("live-torn-example").await;
    let (status, said) = call(&app, "POST", PIN_DOOR, pin(TORN, "decision")).await;
    let why = said["error"].as_str().unwrap_or_default().to_string();
    assert!(status == 400 && why.contains("ask again now") && pinned(&app) == 0, "{status} {said}");
    // One way it names: the sentence beside the same question.
    let short = why.split("short=\"").nth(1).and_then(|rest| rest.split('"').next()).expect("a short");
    let mut with_short = pin(TORN, "decision");
    with_short["short"] = json!(short);
    let (status, said) = call(&app, "POST", PIN_DOOR, with_short).await;
    assert_eq!((status, pinned(&app), aside(&app).await), (201, 1, None), "{said}");

    // The other, where there is no such field: the question opens with the example.
    let (_, said) = call(&app, "POST", ASK_DOOR, leg("The new copies take 9 GB. Do I delete the new copies tonight?", "decision")).await;
    assert!(said["cancelled"] == true && in_thread(&app) == 0, "{said}");
    let right = format!("{} They take 9 GB.", example(said["reason"].as_str().unwrap_or_default()));
    for _leg in 0..2 {
        let (_, said) = call(&app, "POST", ASK_DOOR, leg(&right, "decision")).await;
        assert_eq!((said["pending"].as_bool(), in_thread(&app)), (Some(true), 1), "{said}");
    }

    let (status, said) = call(&app, "POST", "/api/sessions/topic%3Achat/open-questions", pin(TORN, "decision")).await;
    assert_eq!(status, 201, "{said}");
}

/// Refused once and no more: it comes back without its sentence, touched up, through either door and after a restart, and
/// it is on the card, to be rewritten. The one after it is another question.
///
/// @covers KANBAN-REVIEW-OPTIONS-01, HOLD-31
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_question_is_refused_once_and_then_waits_to_be_rewritten_even_across_a_restart() {
    let dir = std::env::temp_dir().join(format!("wire-torn-restart-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let app = crate::wire::nodes::test_app_in(dir.clone());
    let seed = "INSERT INTO topics (id, name, slug, session_key, provider, created_at, updated_at) VALUES ('of-card', 'w', 'w', 'topic:of-card', 'claude-code', 'x', 'x');
         INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('busy', 'p', 'At work', 'in_progress', 'of-card', 'x', 'x');";
    app.ctx.db.write(move |db| db.execute_batch(seed)).await.unwrap();
    let (status, said) = call(&app, "POST", PIN_DOOR, pin(TORN, "decision")).await;
    assert_eq!((status, pinned(&app)), (400, 0), "{said}");
    drop(app);

    let app = crate::wire::nodes::test_app_in(dir);
    let (status, said) = call(&app, "POST", PIN_DOOR, pin("The old copies take 6 GB. Do I delete them?", "decision")).await;
    assert_eq!((status, pinned(&app), aside(&app).await), (201, 1, Some("unclear")), "{said}");
    app.ctx.db.write(|db| db.execute("UPDATE open_questions SET status = 'withdrawn'", [])).await.unwrap();

    // Another question, by the door that stops the agent: its own refusal, then on the card, and its legs go on waiting.
    let (_, said) = call(&app, "POST", ASK_DOOR, leg(TORN, "decision")).await;
    assert!(said["cancelled"] == true && in_thread(&app) == 0, "{said}");
    for _leg in 0..3 {
        let (_, said) = call(&app, "POST", ASK_DOOR, leg(TORN, "decision")).await;
        assert_eq!((said["pending"].as_bool(), in_thread(&app)), (Some(true), 1), "{said}");
    }
    assert_eq!(aside(&app).await, Some("unclear"));
}

/// @covers KANBAN-REVIEW-OPTIONS-01
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_question_about_money_or_what_cannot_be_undone_is_never_refused_for_its_sentence() {
    let app = server("live-torn-money").await;
    let (_, said) = call(&app, "POST", ASK_DOOR, leg(TORN, "irreversible")).await;
    assert_eq!((said["pending"].as_bool(), in_thread(&app)), (Some(true), 1), "{said}");
    assert_eq!(aside(&app).await, None, "and it stays in the list, by the class its thread says");
    for (at, class) in ["Money ", "irreversible"].into_iter().enumerate() {
        let (status, said) = call(&app, "POST", PIN_DOOR, pin(&format!("The copies take {at} GB. Do I delete them?"), class)).await;
        assert_eq!((status, pinned(&app)), (201, at as i64 + 1), "{class}: {said}");
    }
    // The control: the same words under another class are refused.
    let (status, said) = call(&app, "POST", PIN_DOOR, pin(TORN, "public")).await;
    assert_eq!(status, 400, "{said}");
}
