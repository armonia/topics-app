//! Every door a question to a person comes through: badly asked it is refused once, across a restart, and then goes as
//! it is; what asks nothing never passes; a question asked well passes at once.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};
use tower::ServiceExt;

use super::live_tests::{aside, call, two_answers, TORN};
use crate::App;

const BAD: &str = "The old copies take 6 GB. Do I delete them? Do I close the old account?";
const GOOD: &str = "Do I delete the old copies tonight?";
const NOTHING: &str = "The copies are on the new disk. There is nothing to decide.";

struct Door {
    method: &'static str,
    uri: &'static str,
    /// The call that asks these words, with everything a question needs beside it or with nothing.
    body: fn(&str, bool) -> Value,
    /// What the card says of itself once the question went as it is.
    aside: Option<&'static str>,
}

fn panel(question: &str, whole: bool) -> Value {
    let mut one = json!({ "question": question, "class": "decision" });
    if whole {
        one["options"] = two_answers();
    }
    json!({ "questions": [one], "legMs": 100 })
}
fn pin(question: &str, whole: bool) -> Value {
    panel(question, whole)["questions"][0].clone()
}
fn comment(question: &str, whole: bool) -> Value {
    match whole {
        true => json!({ "content": question, "forPerson": true, "options": ["Yes (recommended)", "No"], "humanAskShort": question, "humanAskYes": "They go tonight." }),
        false => json!({ "content": question, "forPerson": true }),
    }
}
fn patch(question: &str, whole: bool) -> Value {
    match whole {
        true => json!({ "human_ask": question, "human_ask_class": "decision", "human_ask_options": ["Yes (recommended)", "No"], "human_ask_short": question, "human_ask_yes": "They go tonight." }),
        // A sentence nobody can be shown is among what is wrong with it.
        false => json!({ "human_ask": question, "human_ask_class": "decision", "human_ask_short": "The copies. The account." }),
    }
}
fn delivery(question: &str, whole: bool) -> Value {
    let mut body = patch(question, whole);
    body["status"] = json!("review");
    body["summary"] = json!("The copies are on the new disk.");
    body
}

/// The chat of the agent writes: no window speaks for it.
async fn by_agent(app: &Arc<App>, door: &Door, body: Value) -> (u16, Value) {
    let mut request = axum::http::Request::builder().method(door.method).uri(door.uri).header("content-type", "application/json").body(axum::body::Body::from(body.to_string())).unwrap();
    request.extensions_mut().insert(topics_server_core::Caller {
        role: Some(topics_server_core::Role::Owner),
        address: std::net::Ipv4Addr::LOCALHOST.into(),
        via_tunnel: false,
        ..topics_server_core::Caller::unknown()
    });
    let answer = app.router().with_state(app.ctx.clone()).oneshot(request).await.unwrap();
    let status = answer.status().as_u16();
    (status, serde_json::from_slice(&axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap()).unwrap_or_default())
}

/// Why it was refused, whichever way the door says it.
async fn refused(app: &Arc<App>, door: &Door, question: &str, whole: bool) -> Option<String> {
    why_refused(app, door, (door.body)(question, whole)).await
}

async fn why_refused(app: &Arc<App>, door: &Door, body: Value) -> Option<String> {
    let (status, said) = by_agent(app, door, body).await;
    let why = if said["cancelled"] == true { &said["reason"] } else { &said["error"] };
    if why.is_null() {
        assert!(status < 300, "{status} {said}");
        return None;
    }
    Some(why.as_str().unwrap_or_default().to_string())
}

fn dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("wire-ask-once-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// A server with a chat and a card at work in another.
async fn server(dir: &std::path::Path) -> Arc<App> {
    let app = crate::wire::nodes::test_app_in(dir.to_path_buf());
    let rows = "INSERT INTO topics (id, name, slug, session_key, provider, created_at, updated_at) VALUES
           ('chat', 'A chat', 'c', 'topic:chat', 'claude-code', 'x', 'x'), ('of-card', 'w', 'w', 'topic:of-card', 'claude-code', 'x', 'x');
         INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('busy', 'p', 'At work', 'in_progress', 'of-card', 'x', 'x');";
    app.ctx.db.write(move |db| db.execute_batch(rows)).await.expect("rows");
    app
}

async fn refuses_once(name: &str, door: Door) {
    let well = server(&dir(&format!("{name}-well"))).await;
    assert_eq!(refused(&well, &door, GOOD, true).await, None, "asked well");
    let with_answers = "The two covers are ready: say which one goes out.";
    if door.aside.is_none() || door.uri.contains("/tasks/") {
        assert_eq!(refused(&well, &door, with_answers, true).await, None, "its answers say what it asks");
    }

    let home = dir(name);
    let app = server(&home).await;
    let why = refused(&app, &door, BAD, false).await.expect("refused the first time");
    assert!(why.contains("asks 2 things") && !why.contains("next time"), "{why}");
    drop(app);

    let app = crate::wire::nodes::test_app_in(home);
    for time in 2..5 {
        assert_eq!(refused(&app, &door, BAD, false).await, None, "time {time}");
    }
    if door.uri.contains("of-card") || door.uri.contains("busy") {
        assert_eq!(aside(&app).await, door.aside);
    }
    // In a chat what asks nothing goes in the reply, and is refused every time. On a card it may be all an agent can say.
    let on_a_card = door.uri.contains("/tasks/");
    for time in 1..4 {
        // A comment that asks nothing is a note: it is the fields of a question that make it one.
        let mut body = (door.body)(NOTHING, false);
        if body["content"].is_string() {
            body["humanAskYes"] = json!("They stay there.");
        }
        match why_refused(&app, &door, body).await {
            Some(why) => assert!((time == 1 || !on_a_card) && why.contains("«nothing to decide»"), "time {time}: {why}"),
            None => assert!(time > 1 && on_a_card, "passed at time {time}"),
        }
    }
}

const ASK_IN_CHAT: &str = "/api/sessions/topic%3Achat/ask-user";
const ASK_ON_CARD: &str = "/api/sessions/topic%3Aof-card/ask-user";
const PIN_ON_CARD: &str = "/api/sessions/topic%3Aof-card/open-questions";
const CARD: &str = "/api/sessions/topic%3Aof-card/tasks/busy";

macro_rules! door {
    ($name:ident, $method:literal, $uri:expr, $body:ident, $aside:expr) => {
        /// @covers KANBAN-REVIEW-OPTIONS-01, HOLD-31
        #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
        async fn $name() {
            refuses_once(stringify!($name), Door { method: $method, uri: $uri, body: $body, aside: $aside }).await;
        }
    };
}

door!(a_question_that_stops_a_chat_is_refused_once, "POST", ASK_IN_CHAT, panel, None);
door!(a_question_that_stops_a_card_is_refused_once, "POST", ASK_ON_CARD, panel, Some("unclear"));
door!(a_question_pinned_in_a_chat_is_refused_once, "POST", "/api/sessions/topic%3Achat/open-questions", pin, None);
door!(a_question_pinned_on_a_card_is_refused_once, "POST", PIN_ON_CARD, pin, Some("unclear"));
door!(a_comment_that_asks_is_refused_once, "POST", "/api/sessions/topic%3Aof-card/tasks/busy/comments", comment, Some("unclear"));
door!(a_comment_that_asks_through_the_board_is_refused_once, "POST", "/api/boards/p/tasks/busy/comments", comment, Some("unclear"));
door!(a_delivery_that_asks_is_refused_once, "PATCH", CARD, delivery, Some("unclear"));
door!(a_question_written_on_the_card_is_refused_once, "PATCH", CARD, patch, Some("unclear"));

/// Two rules read a question on a card, and it hears of them in one refusal: told of its answers, it is not refused again
/// for the sentence its line would show. Money is refused once like any other.
///
/// @covers KANBAN-REVIEW-OPTIONS-01
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_two_rules_of_a_card_make_one_refusal_in_all() {
    for (at, (uri, body)) in [(ASK_ON_CARD, panel as fn(&str, bool) -> Value), (PIN_ON_CARD, pin)].into_iter().enumerate() {
        let app = server(&dir(&format!("one-in-all-{at}"))).await;
        let door = Door { method: "POST", uri, body, aside: None };
        assert!(refused(&app, &door, GOOD, false).await.is_some(), "no answers");
        assert_eq!(refused(&app, &door, TORN, true).await, None);
        assert_eq!(aside(&app).await, Some("unclear"));
    }
    let app = server(&dir("money")).await;
    let of_money = |question: &str| {
        let mut body = pin(question, true);
        body["class"] = json!("money");
        body
    };
    let door = Door { method: "POST", uri: PIN_ON_CARD, body: pin, aside: None };
    for (time, status) in [(1, 400), (2, 201)] {
        let (got, said) = by_agent(&app, &door, of_money(BAD)).await;
        assert_eq!(got, status, "time {time}: {said}");
    }
}

/// What nobody could be shown is not written: the card keeps the question and says it has to be said again.
///
/// @covers KANBAN-REVIEW-OPTIONS-01, HOLD-31
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_question_that_goes_as_it_is_leaves_out_what_nobody_could_be_shown() {
    let app = server(&dir("left-out")).await;
    let door = Door { method: "PATCH", uri: CARD, body: patch, aside: None };
    assert!(refused(&app, &door, BAD, false).await.is_some());
    assert_eq!(refused(&app, &door, BAD, false).await, None);
    let (_, said) = call(&app, "GET", "/api/boards/p/tasks/busy", Value::Null).await;
    assert_eq!((&said["task"]["humanAsk"], &said["task"]["humanAskShort"]), (&json!(BAD), &Value::Null));
}

/// An agent on another computer, or one with an older tool: it sends what it always sent, learns nothing from the refusal
/// and makes the very same call again. It carries no proof of its chat either. Its question is on the card all the same.
///
/// @covers KANBAN-REVIEW-OPTIONS-01, HOLD-31
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_tool_that_knows_none_of_the_fields_passes_with_the_same_call_sent_twice() {
    let asked = "Merge. Or wait for the payment?";
    let calls: [(&str, &'static str, &'static str, Value); 5] = [
        ("delivery", "PATCH", CARD, json!({ "status": "review", "summary": "The form is ready.", "human_ask": asked, "human_ask_class": "decision" })),
        ("patch", "PATCH", CARD, json!({ "human_ask": asked, "human_ask_class": "decision" })),
        ("comment", "POST", "/api/sessions/topic%3Aof-card/tasks/busy/comments", json!({ "content": asked, "options": ["Merge", "Wait"] })),
        ("pin", "POST", PIN_ON_CARD, json!({ "question": asked, "class": "decision", "options": two_answers() })),
        ("panel", "POST", ASK_ON_CARD, json!({ "questions": [{ "question": asked, "class": "decision", "options": two_answers() }], "legMs": 100 })),
    ];
    for (name, method, uri, body) in calls {
        let app = server(&dir(&format!("old-tool-{name}"))).await;
        let door = Door { method, uri, body: patch, aside: None };
        assert!(why_refused(&app, &door, body.clone()).await.is_some(), "{name}: refused the first time");
        assert_eq!(why_refused(&app, &door, body).await, None, "{name}: the same call again");
        assert_eq!(aside(&app).await, Some("unclear"), "{name}");
    }
}

/// A question in free words has no buttons, and waits on the card all the same, with its sentence.
///
/// @covers KANBAN-REVIEW-OPTIONS-01, HOLD-31
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_comment_that_asks_in_free_words_waits_for_the_person() {
    let app = server(&dir("free-words")).await;
    let door = Door { method: "POST", uri: "/api/sessions/topic%3Aof-card/tasks/busy/comments", body: comment, aside: None };
    let said = json!({ "content": "The letter is ready.\n\nWhat do I write under it?", "forPerson": true, "humanAskKind": "open", "humanAskShort": "Which name goes under the letter to the bank?" });
    assert_eq!(why_refused(&app, &door, said).await, None);
    assert_eq!(aside(&app).await, None, "it is among the person's");
    let (_, read) = call(&app, "GET", "/api/boards/p/tasks/busy", Value::Null).await;
    assert_eq!(read["task"]["humanAskShort"], "Which name goes under the letter to the bank?");
}

/// An agent with an older tool can only say it so: it is refused with the example, delivers the same words again, and the
/// card is in review with its request.
///
/// @covers KANBAN-REVIEW-OPTIONS-01, HOLD-31
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_delivery_that_says_look_at_the_photos_goes_the_second_time() {
    let app = server(&dir("look")).await;
    let asked = "Guarda le foto prima e dopo"; // allow-italian: the words of a real delivery
    let body = json!({ "status": "review", "summary": "The photos are on the card.", "human_ask": asked, "human_ask_class": "visual" });
    let door = Door { method: "PATCH", uri: CARD, body: patch, aside: None };
    let why = why_refused(&app, &door, body.clone()).await.expect("refused the first time");
    assert!(why.contains(&format!("human_ask_short=\"{asked}\"")) || why.contains("e.g. human_ask_short="), "{why}");
    assert_eq!(why_refused(&app, &door, body).await, None);
    let (_, read) = call(&app, "GET", "/api/boards/p/tasks/busy", Value::Null).await;
    assert_eq!((&read["task"]["status"], &read["task"]["humanAsk"]), (&json!("review"), &json!(asked)));
    assert_eq!(aside(&app).await, Some("unclear"), "among those to be rewritten");
}

/// A plan is approved or sent back, never rewritten: it goes the first time, and its card is among the person's. So is a
/// merge beside another answer. An answer that only resembles an order is a question like any other.
///
/// @covers KANBAN-REVIEW-OPTIONS-01, HOLD-31
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_plan_or_an_order_of_the_server_goes_at_once_and_is_never_to_be_rewritten() {
    let plan = "I read the code: here is the plan, before I touch a file.\n\nOne page, then its proofs.";
    for (at, uri) in ["/api/sessions/topic%3Aof-card/tasks/busy/comments", "/api/boards/p/tasks/busy/comments"].into_iter().enumerate() {
        let door = Door { method: "POST", uri, body: comment, aside: None };
        // The chat's door writes the answers under the words; at the board's they stand in the text already, as its buttons read them.
        let said = |options: &[&str]| {
            let content = if uri.starts_with("/api/boards/") { topics_server_tasks::pure::board_questions::question_block(plan, options) } else { plan.to_string() };
            json!({ "content": content, "options": options })
        };
        // allow-italian: the labels the server compares by value
        for (of, options) in [["Approva il piano", "Da rivedere"], ["Landa su main", "Wait for Ada"], ["Landa e pubblica", "Wait for Ada"]].into_iter().enumerate() {
            let app = server(&dir(&format!("order-{at}-{of}"))).await;
            assert_eq!(why_refused(&app, &door, said(&options)).await, None, "{uri} {options:?}");
            assert_eq!(aside(&app).await, None, "{uri} {options:?}");
        }
        let app = server(&dir(&format!("like-order-{at}"))).await;
        let like = said(&["Landa su main after the proof", "Wait for Ada"]); // allow-italian: one of those labels and more
        assert!(why_refused(&app, &door, like.clone()).await.is_some(), "{uri}");
        assert_eq!(why_refused(&app, &door, like).await, None, "{uri}: once");
        assert_eq!(aside(&app).await, Some("unclear"), "{uri}");
    }
}
