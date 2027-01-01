//! A chat on a key of its own, against a stand-in of the provider's API: the model is
//! offered the browser tools, the server runs the one it calls, and the answer is in the
//! chat (BROWSER-CHAT-04).

use axum::routing::post;
use axum::Json;
use topics_server_providers::openai::ports::OpenAiSettings;
use topics_server_providers::openai::provider::{OpenAiConfig, OpenAiProvider};
use topics_server_shared::shared::tool_detail::TOPICS_BROWSER_TOOLS;

use super::*;
use crate::wire::chat::route;
use crate::wire::chat_api::test_provider::only_provider;

struct Defaults;

impl OpenAiSettings for Defaults {
    fn model(&self) -> Option<String> {
        None
    }
    fn max_tokens(&self) -> Option<f64> {
        None
    }
}

/// Keeps what it is asked, calls `browser_network` and ends the turn there, as the real
/// one does. That tool answers with no page open, so no browser starts.
async fn api(asked: UnboundedSender<Value>) -> String {
    let answer = move |Json(body): Json<Value>| {
        let asked = asked.clone();
        async move {
            let _ = asked.send(body);
            let call = json!({ "index": 0, "id": "call-1", "type": "function", "function": { "name": "browser_network", "arguments": "{}" } });
            let chunk = |delta: Value, finish: Value| format!("data: {}\n\n", json!({ "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }] }));
            let asks = chunk(json!({ "role": "assistant", "tool_calls": [call] }), Value::Null);
            let ends = chunk(json!({}), json!("tool_calls"));
            ([(axum::http::header::CONTENT_TYPE, "text/event-stream")], format!("{asks}{ends}data: [DONE]\n\n"))
        }
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("port");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    let router = axum::Router::new().route("/chat/completions", post(answer));
    tokio::spawn(async move { axum::serve(listener, router).await });
    url
}

async fn read(app: &Arc<App>, path: &str) -> Value {
    let mut body = route::send(app, axum::http::Method::GET, path, String::new()).await.expect("route").into_body();
    let mut text = Vec::new();
    while let Some(chunk) = route::next_chunk(&mut body).await.expect("read") {
        text.extend(chunk);
    }
    serde_json::from_slice(&text).unwrap_or_default()
}

/// The answer of the tool as the chat shows it when the person opens the call.
async fn told(app: &Arc<App>) -> Value {
    let row = app.ctx.db.read_blocking(|db| db.query_row("SELECT id FROM messages WHERE session_key = 'topic:t' AND role = 'assistant'", [], |r| r.get::<_, String>(0)));
    read(app, &format!("/api/messages/{}/tool/call-1/detail", row.expect("row"))).await
}

/// @covers BROWSER-CHAT-04
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chat_on_its_own_key_is_offered_the_browser_and_the_tool_it_calls_is_run_and_answered() {
    let app = crate::wire::nodes::test_app("own-key-browser");
    let (asked, mut requests) = unbounded_channel();
    let config = OpenAiConfig { api_key: "sk-test".into(), model: None, max_tokens: None };
    only_provider(&app, Arc::new(OpenAiProvider::new(config, Arc::new(Defaults)).with_base_url(&api(asked).await)));
    let row = "INSERT INTO topics (id, name, slug, session_key, provider, created_at, updated_at) VALUES ('t', 'Chat', 't', 'topic:t', 'openai', 'x', 'x')";
    app.ctx.db.write(move |db| db.execute_batch(row)).await.expect("topic");
    let body = json!({ "sessionKey": "topic:t", "messages": [{ "role": "user", "content": "What did the page ask for?" }] });
    let answer = route::post(&app, "/api/chat", body.to_string()).await.expect("route").into_body();

    let request = tokio::time::timeout(Duration::from_secs(15), requests.recv()).await.expect("in time").expect("a request");
    let offered: Vec<&str> = request["tools"].as_array().into_iter().flatten().filter_map(|t| t["function"]["name"].as_str()).collect();
    for tool in TOPICS_BROWSER_TOOLS {
        assert!(offered.contains(tool), "{tool} is not offered: {offered:?}");
    }

    tokio::time::timeout(Duration::from_secs(15), route::drain(answer)).await.expect("the answer closes").expect("read");
    let (mut shown, mut tries) = (Value::Null, 0);
    while tries < 100 && !shown.to_string().contains("recorded") {
        tokio::time::sleep(Duration::from_millis(100)).await;
        (shown, tries) = (told(&app).await, tries + 1);
    }
    assert!(shown.to_string().contains(r#"\"recorded\":0"#), "no answer in the chat: {shown}");
}
