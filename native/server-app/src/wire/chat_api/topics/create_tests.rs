//! A chat born with a limit on its tools, against the real tables and their constraints.
//!
//! @covers CHAT-FORK-06, TOPIC-01

use axum::body::Body;
use axum::handler::Handler;
use axum::http::{header, Request, StatusCode};
use axum::routing::any_service;
use serde_json::{json, Value};
use topics_server_core::Caller;

use super::*;

async fn create(app: &Arc<App>, body: Value) -> (StatusCode, String) {
    let router = app.router().with_state(app.ctx.clone());
    let mut request = Request::builder()
        .method("POST")
        .uri("/api/topics")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .expect("request");
    request.extensions_mut().insert(Caller::new(None, std::net::IpAddr::from([127, 0, 0, 1]), false));
    let response = Handler::call(any_service(router), request, ()).await;
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.expect("body");
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

async fn count(app: &Arc<App>, table: &'static str) -> i64 {
    app.ctx.db.read(move |db| db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))).await.expect("read")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_is_born_with_the_tools_it_may_use() {
    let app = crate::wire::nodes::test_app("chat-tools-born");
    for tools in [json!([]), json!(["Read"])] {
        let (status, body) = create(&app, json!({ "name": "split", "provider": "topics", "tools": tools })).await;
        assert_eq!(status, StatusCode::CREATED, "{tools}: {body}");
        let topic: Value = serde_json::from_str(&body).expect("json");
        assert_eq!(topic["tools"], tools, "{body}");
        let key = topic["sessionKey"].as_str().expect("key").to_string();
        let kept: String = app
            .ctx
            .db
            .read(move |db| db.query_row("SELECT tools FROM chat_tool_limits WHERE session_key = ?", [key], |r| r.get(0)))
            .await
            .expect("the limit is written");
        assert_eq!(kept, tools.to_string());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_limit_that_cannot_be_written_leaves_no_chat_without_it() {
    let app = crate::wire::nodes::test_app("chat-tools-refused");
    let before = count(&app, "topics").await;
    // By a connection of its own: the server's writer changes no schema.
    let file = app.ctx.db.read(|db| Ok(db.path().map(str::to_string))).await.expect("path").expect("a file");
    let schema = Connection::open(file).expect("open");
    schema.execute_batch("CREATE TRIGGER refuse BEFORE INSERT ON chat_tool_limits BEGIN SELECT RAISE(ABORT, 'refused'); END;").expect("trigger");
    drop(schema);
    let (status, body) = create(&app, json!({ "name": "split", "provider": "topics", "tools": [] })).await;
    assert!(!status.is_success(), "{status} {body}");
    assert_eq!((count(&app, "topics").await, count(&app, "chat_tool_limits").await), (before, 0));
}

/// The quality bar runs this one by name (`scripts/quality-bar.ts`).
#[tokio::test(flavor = "multi_thread")]
async fn a_chat_takes_model_and_effort_in_one_post() {
    let app = crate::wire::nodes::test_app("chat-one-call");
    let (status, body) = create(&app, json!({ "name": "one-call", "model": "claude-opus-5-5", "effort": "High" })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let topic: Value = serde_json::from_str(&body).expect("json");
    assert_eq!((&topic["model"], &topic["effort"]), (&json!("claude-opus-5-5"), &json!("high")));

    let before = count(&app, "topics").await;
    let (status, body) = create(&app, json!({ "name": "bad-effort", "effort": "turbo-nonsense" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(count(&app, "topics").await, before, "no chat is created");
}
