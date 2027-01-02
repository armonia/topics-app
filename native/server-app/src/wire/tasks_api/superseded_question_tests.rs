//! @covers OUTBOUND-03
//!
//! A board label pressed on a question that is over runs nothing. The ports that
//! execute (the reserved replies, a land) are a fake that records; every other
//! port, the thread and the rules are the server's own.

use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use topics_server_tasks::pure::board_parking::{BOARD_ACTION_LABELS, PUBLISH_ACTION_LABEL};
use topics_server_tasks::side::runs::ask_routing::RoutedAsks;
use topics_server_tasks_api::{Forward, Request, TasksApi};
use tower::ServiceExt;

use super::owners_tests::app;
use super::{call, Env};
use crate::wire::tasks::Board;
use crate::App;

type Orders = Arc<Mutex<Vec<String>>>;

fn door(app: &Arc<App>, orders: &Orders) -> Arc<TasksApi> {
    let (env, orders) = (Env { app: app.clone() }, orders.clone());
    let ports = move |name: &str, args: Vec<Value>| {
        // What stands before a land on a real card: this one has no branch to gate.
        if matches!(name, "pass_queue_gate" | "sight_ok_hold") {
            return Ok(Value::Null);
        }
        if matches!(name, "intercept_board_action" | "land_direct" | "land_after_person_ok" | "enqueue_land") {
            orders.lock().unwrap().push(name.to_string());
            return Ok(json!({ "status": 202, "body": {} }));
        }
        call(&env, name, args)
    };
    Arc::new(TasksApi::new(Arc::new(Forward { call: ports, db: app.ctx.db.clone() })))
}

async fn post(api: &Arc<TasksApi>, path: &str, body: Value) -> (u16, Value) {
    let api = api.clone();
    let headers = vec![("x-topics-action-origin".into(), "interface".into())];
    let request = Request { method: "POST".into(), path: path.into(), headers, body: body.to_string().into_bytes(), ..Default::default() };
    let outcome = tokio::task::spawn_blocking(move || api.handle(&request)).await.unwrap().expect("a route");
    (outcome.reply.status, serde_json::from_slice(&outcome.reply.body).unwrap())
}

/// A card in review, on a server with its own database.
async fn card(name: &str) -> (Arc<App>, Arc<TasksApi>, Orders) {
    let app = app(name);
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
    let orders = Orders::default();
    let api = door(&app, &orders);
    (app, api, orders)
}

/// A question the card's agent asks, offering `label`; its row id.
async fn ask(api: &Arc<TasksApi>, question: &str, label: &str) -> String {
    let (code, said) = post(api, "/api/sessions/topic:t/tasks/c/comments", json!({ "content": question, "options": [label, "Not now"], "humanAskShort": question, "humanAskYes": "The work goes on." })).await;
    assert!(code < 300, "{said}");
    said["id"].as_str().unwrap().to_string()
}

async fn press(api: &Arc<TasksApi>, label: &str, block: &str) -> Value {
    post(api, "/api/boards/p/tasks/c/comments", json!({ "content": label, "answerTo": block })).await.1
}

fn count(orders: &Orders) -> usize {
    orders.lock().unwrap().len()
}

/// The same database under new services, as after a restart.
fn restart(app: &Arc<App>, orders: &Orders) -> (Arc<App>, Arc<TasksApi>) {
    let new = App::build(app.ctx.clone(), app.root.clone(), 1);
    let api = door(&new, orders);
    (new, api)
}

#[tokio::test(flavor = "multi_thread")]
async fn superseded_question_runs_no_label_and_says_so() {
    for (i, label) in BOARD_ACTION_LABELS.iter().enumerate() {
        let (app, api, orders) = card(&format!("superseded-{i}")).await;
        let old = ask(&api, "Shall I?", label).await;
        let new = ask(&api, "Shall I, with the new one?", label).await;
        assert_eq!((press(&api, label, &old).await["stale"].clone(), count(&orders)), (json!("superseded"), 0), "{label}");
        let (_app, api) = restart(&app, &orders);
        assert_eq!((press(&api, label, &old).await["stale"].clone(), count(&orders)), (json!("superseded"), 0), "{label}, restarted");
        // The newer question still takes its answer: the stale press did not bury it.
        press(&api, label, &new).await;
        assert_eq!(count(&orders), 1, "{label}, the pending one");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn superseded_or_used_a_label_runs_once_however_often_it_is_pressed() {
    for (i, label) in BOARD_ACTION_LABELS.iter().enumerate() {
        let (app, api, orders) = card(&format!("used-{i}")).await;
        let block = ask(&api, "Shall I?", label).await;
        let (first, second) = tokio::join!(press(&api, label, &block), press(&api, label, &block));
        assert_eq!(count(&orders), 1, "{label}, double press: {first} {second}");
        let (_app, api) = restart(&app, &orders);
        assert_eq!((press(&api, label, &block).await["stale"].clone(), count(&orders)), (json!("answered"), 1), "{label}, used");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn superseded_by_a_press_on_the_card_the_drawer_runs_nothing_more() {
    let label = BOARD_ACTION_LABELS[0];
    let (_app, api, orders) = card("used-on-card").await;
    let block = ask(&api, "Shall I?", label).await;
    post(&api, "/api/boards/p/tasks/c/review", json!({ "decision": "reject", "comment": label })).await;
    assert_eq!(count(&orders), 1);
    assert_eq!((press(&api, label, &block).await["stale"].clone(), count(&orders)), (json!("answered"), 1));
}

/// A label sent without naming a question is the card's own button: as before.
#[tokio::test(flavor = "multi_thread")]
async fn superseded_thread_still_takes_a_label_that_names_no_question() {
    let label = BOARD_ACTION_LABELS[0];
    let (_app, api, orders) = card("no-answer-to").await;
    ask(&api, "Shall I?", label).await;
    ask(&api, "Which colour?", "Blue").await;
    post(&api, "/api/boards/p/tasks/c/comments", json!({ "content": label })).await;
    assert_eq!(count(&orders), 1);
}

/// The card's buttons say which question they were drawn from, as the drawer does.
async fn button(api: &Arc<TasksApi>, route: &str, label: &str, block: &str) -> (u16, Value) {
    let body = match route {
        "review" => json!({ "decision": "reject", "comment": label, "answerTo": block }),
        _ => json!({ "said": label, "answerTo": block }),
    };
    post(api, &format!("/api/boards/p/tasks/c/{route}"), body).await
}

#[tokio::test(flavor = "multi_thread")]
async fn superseded_question_on_a_stale_card_runs_no_label() {
    for (i, label) in BOARD_ACTION_LABELS.iter().enumerate() {
        let (app, api, orders) = card(&format!("stale-card-{i}")).await;
        let old = ask(&api, "Shall I?", label).await;
        let new = ask(&api, "Shall I, with the new one?", label).await;
        for route in ["review", "land"] {
            let (code, said) = button(&api, route, label, &old).await;
            assert_eq!((code, said["code"].clone(), count(&orders)), (409, json!("question_superseded"), 0), "{label} by {route}");
        }
        let (_app, api) = restart(&app, &orders);
        assert_eq!((button(&api, "review", label, &old).await.0, count(&orders)), (409, 0), "{label}, restarted");
        // «Landa e pubblica» is never a button of a block.
        if *label != PUBLISH_ACTION_LABEL {
            button(&api, "review", label, &new).await;
            assert_eq!(count(&orders), 1, "{label}, the pending one");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn superseded_or_used_a_card_button_runs_once() {
    let label = BOARD_ACTION_LABELS[0];
    for route in ["review", "land"] {
        let (app, api, orders) = card(&format!("button-once-{route}")).await;
        let block = ask(&api, "Shall I?", label).await;
        let (first, second) = tokio::join!(button(&api, route, label, &block), button(&api, route, label, &block));
        assert_eq!(count(&orders), 1, "{route}, double press: {first:?} {second:?}");
        assert_eq!((press(&api, label, &block).await["stale"].clone(), count(&orders)), (json!("answered"), 1), "{route}, then the drawer");
        let (_app, api) = restart(&app, &orders);
        assert_eq!((button(&api, route, label, &block).await.0, count(&orders)), (409, 1), "{route}, restarted");
    }
}

/// An answer given in the chat closes the card's row: a label pressed there afterwards runs nothing.
#[tokio::test(flavor = "multi_thread")]
async fn superseded_question_answered_in_the_chat_takes_no_more_presses() {
    let label = BOARD_ACTION_LABELS[0];
    let (app, api, orders) = card("answered-in-chat").await;
    let (asks, board) = (app.services.get::<RoutedAsks>(), app.services.get::<Board>());
    let question = json!({ "question": "Shall I?", "class": "visual", "options": [{ "label": label }, { "label": "Not now" }] });
    let on = app.clone();
    let routed = tokio::task::spawn_blocking(move || on.ctx.db.read_blocking(|db| Ok(asks.route(db, &*board, "topic:t", &[question]))))
        .await
        .unwrap()
        .unwrap()
        .expect("the session has a card");
    let id = routed.ask_id.expect("the question row");
    crate::wire::chat_api::approvals::answered_in_chat(&app, &id);
    assert_eq!((press(&api, label, &id).await["stale"].clone(), count(&orders)), (json!("answered"), 0));
}

/// The person's answer to a question of the chat, as the app sends it.
async fn answer_in_the_chat(app: &Arc<App>, label: &str) -> Value {
    let body = json!({ "sessionKey": "topic:t", "toolCallId": "ask1", "response": { "kind": "questions", "answers": { "Shall I?": label } } });
    let mut request = axum::http::Request::builder()
        .method("POST")
        .uri("/api/chat/tool-response")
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
    let said = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
    serde_json::from_slice(&said).unwrap()
}

/// A restart cuts the turn that asks: the registry is empty and the asker never comes back. The
/// answer given in the chat closes the card's row all the same; without one the row still works.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn superseded_question_answered_in_the_chat_after_a_restart_takes_no_more_presses() {
    let label = BOARD_ACTION_LABELS[0];
    for answered in [true, false] {
        let (app, _, orders) = card(&format!("answered-after-restart-{answered}")).await;
        let question = json!({ "question": "Shall I?", "header": "Land", "class": "decision", "options": [{ "label": label }, { "label": "Not now", "description": "it waits" }] });
        let blocks = json!([{ "kind": "tool", "toolCall": {
            "id": "ask1", "name": "ask_user_question", "status": "waiting_for_input", "args": { "questions": [question] }, "startedAt": 1,
            "userInputSchema": { "kind": "questions", "questions": [question] },
        } }]);
        // The row as the start leaves it before it looks at its tools: closed, and cut by the restart.
        app.ctx
            .db
            .write(move |db| {
                db.execute(
                    "INSERT INTO messages (id, session_key, role, content, blocks, partial, end_reason, timestamp, sort_order) VALUES ('m1', 'topic:t', 'assistant', '', ?1, 0, 'cut-by-restart', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1)",
                    [blocks.to_string()],
                )
            })
            .await
            .unwrap();
        let (board, asks) = (app.services.get::<Board>(), app.services.get::<RoutedAsks>());
        let routed = crate::wire::chat_around::outbound::route_on_card(&app.ctx, &board, &asks, "topic:t", vec![question]).unwrap().expect("the session has a card");
        let id = routed.ask_id.expect("the question row");

        let (app, api) = restart(&app, &orders);
        crate::wire::chat::orphans::start_after_a_crash(&app);
        if answered {
            let said = answer_in_the_chat(&app, "Not now").await;
            assert_eq!(said["deliveredAs"], "message", "nobody waits for it: {said}");
            let told = "SELECT COUNT(*) FROM task_comments WHERE content LIKE '%dalla chat.%' OR content LIKE '%from the chat.%'";
            let lines = app.ctx.db.read(move |db| db.query_row(told, [], |r| r.get::<_, i64>(0))).await.unwrap();
            assert_eq!(lines, 1, "the card says it once, whichever rule closes the question");
        }
        let pressed = press(&api, label, &id).await;
        let expected = if answered { (json!("answered"), 0) } else { (Value::Null, 1) };
        assert_eq!((pressed["stale"].clone(), count(&orders)), expected, "answered in the chat: {answered}; {pressed}");
    }
}
