//! `POST /api/topics/:id/auto-name` on the real router: the chat is made and
//! named over HTTP as the window does it, only the model is scripted. The
//! `topic:updated` frame is held by `server-chat-around/parity.routes.test.ts`.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::Request;
use axum::routing::any_service;
use serde_json::{json, Value};
use topics_server_core::Caller;
use topics_server_prompt::service::PromptService;
use topics_server_prompt::thread::Author;
use topics_server_providers::registry::ports::{ProviderFactory, ProviderHolds, RegistrySettings};
use topics_server_providers::registry::{ProviderConfig, Registry};
use topics_server_providers::{Capability, ChatMessage, CompletionOptions, CompletionResult, Handler, Provider, ProviderError, SendOptions, SendOutcome};

use crate::App;

/// Answers every completion with the same name, once `open` lets it.
struct Namer {
    asked: AtomicUsize,
    open: tokio::sync::Semaphore,
    said: Mutex<String>,
}

#[async_trait::async_trait]
impl Provider for Namer {
    fn name(&self) -> &str {
        "fake"
    }
    fn capabilities(&self) -> &[Capability] {
        &[]
    }
    fn connected(&self) -> bool {
        true
    }
    fn start(&self) {}
    async fn send_chat(&self, _: &str, _: &str, _: Handler, _: SendOptions) -> Result<SendOutcome, ProviderError> {
        Ok(SendOutcome::default())
    }
    async fn complete(&self, _: Vec<ChatMessage>, _: CompletionOptions) -> Result<CompletionResult, ProviderError> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        self.open.acquire().await.expect("open").forget();
        Ok(CompletionResult { content: self.said.lock().expect("said").clone(), ..CompletionResult::default() })
    }
}

struct Makes(Arc<Namer>);

impl ProviderFactory for Makes {
    fn create(&self, _: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
        Ok(self.0.clone())
    }
    fn update(&self, _: &Arc<dyn Provider>, _: &ProviderConfig) -> Result<(), String> {
        Ok(())
    }
}

impl RegistrySettings for Makes {
    fn ai_provider(&self) -> Option<String> {
        None
    }
    fn agent_runtime(&self) -> String {
        "cli".into()
    }
}

impl ProviderHolds for Makes {
    fn is_held(&self, _: &str) -> bool {
        false
    }
}

fn server(name: &str) -> (Arc<App>, Arc<Namer>) {
    let app = crate::wire::nodes::test_app(name);
    let namer = Arc::new(Namer { asked: AtomicUsize::new(0), open: tokio::sync::Semaphore::new(0), said: Mutex::new("<chat-name>Trip to the lake</chat-name>".into()) });
    let makes = Arc::new(Makes(namer.clone()));
    let registry = Registry::new(makes.clone(), makes.clone(), makes);
    registry.register(&ProviderConfig::new("openai")).expect("fake");
    registry.set_default("fake").expect("default");
    app.services.swap(Arc::new(registry));
    (app, namer)
}

async fn ask(app: &Arc<App>, method: &str, path: &str, body: Value) -> Value {
    let router = app.router().with_state(app.ctx.clone());
    let mut request = Request::builder().method(method).uri(path).header("content-type", "application/json").body(Body::from(body.to_string())).expect("request");
    request.extensions_mut().insert(Caller::new(None, std::net::IpAddr::from([127, 0, 0, 1]), false));
    let response = axum::handler::Handler::call(any_service(router), request, ()).await;
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.expect("body");
    assert!(status.is_success(), "{method} {path}: {status} {}", String::from_utf8_lossy(&bytes));
    serde_json::from_slice(&bytes).expect("json")
}

/// A chat as the window makes it: "New Chat", then the first words as a
/// provisional name, then a question and its answer. Returns its id.
async fn new_chat(app: &Arc<App>) -> String {
    let made = ask(app, "POST", "/api/topics", json!({ "name": "New Chat", "nameSource": "auto" })).await;
    let id = made["id"].as_str().expect("id").to_string();
    ask(app, "PATCH", &format!("/api/topics/{id}"), json!({ "name": "Nn trovo la stessa ui", "nameSource": "auto" })).await;
    let key = made["sessionKey"].as_str().expect("key").to_string();
    say(app, &key, "user", "Nn trovo la stessa ui di ieri").await;
    say(app, &key, "assistant", "Eccola.").await;
    id
}

async fn say(app: &Arc<App>, key: &str, role: &'static str, text: &'static str) {
    let prompt = app.services.find::<PromptService>().expect("prompt");
    let key = key.to_string();
    app.ctx
        .db
        .write(move |db| {
            prompt.thread(db).append_local_message(&key, role, text, &Author::default(), None, None).expect("row");
            Ok(())
        })
        .await
        .expect("write");
}

/// `(name, name_source, name_rounds)` of the row.
fn stored(app: &App, id: &str) -> (String, String, i64) {
    let id = id.to_string();
    app.ctx
        .db
        .read_blocking(move |db| db.query_row("SELECT name, name_source, name_rounds FROM topics WHERE id = ?", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))))
        .expect("topic")
}

async fn until(mut done: impl FnMut() -> bool, what: &str) {
    for _ in 0..400 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never: {what}");
}

/// Whether something happens within half a second.
async fn soon(mut done: impl FnMut() -> bool) -> bool {
    for _ in 0..50 {
        if done() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_provisional_name_is_replaced_once() {
    let (app, namer) = server("name-once");
    let id = new_chat(&app).await;
    let path = format!("/api/topics/{id}/auto-name");

    // Two windows ask at the end of the same turn, while the model is still answering.
    ask(&app, "POST", &path, json!({})).await;
    ask(&app, "POST", &path, json!({})).await;
    until(|| namer.asked.load(Ordering::SeqCst) == 1, "the model is asked").await;
    assert!(!soon(|| namer.asked.load(Ordering::SeqCst) > 1).await, "one request at a time");
    namer.open.add_permits(1);
    until(|| stored(&app, &id) == ("Trip to the lake".into(), "auto".into(), 1), "the name is written").await;

    // The next turn: nothing is owed.
    ask(&app, "POST", &path, json!({})).await;
    assert!(!soon(|| namer.asked.load(Ordering::SeqCst) > 1).await, "a second request at the next turn");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_name_the_person_wrote_is_never_changed() {
    let (app, namer) = server("name-person");
    namer.open.add_permits(10);
    let id = new_chat(&app).await;
    ask(&app, "PATCH", &format!("/api/topics/{id}"), json!({ "name": "Mia" })).await;
    ask(&app, "POST", &format!("/api/topics/{id}/auto-name"), json!({})).await;
    assert!(!soon(|| namer.asked.load(Ordering::SeqCst) > 0).await, "the model is not asked");
    assert_eq!(stored(&app, &id), ("Mia".into(), "user".into(), 0));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rename_during_the_call_wins() {
    let (app, namer) = server("name-meanwhile");
    let id = new_chat(&app).await;
    ask(&app, "POST", &format!("/api/topics/{id}/auto-name"), json!({})).await;
    until(|| namer.asked.load(Ordering::SeqCst) == 1, "the model is asked").await;
    ask(&app, "PATCH", &format!("/api/topics/{id}"), json!({ "name": "Mia" })).await;
    namer.open.add_permits(1);
    assert!(!soon(|| stored(&app, &id).0 != "Mia").await, "the person's name was overwritten");
    assert_eq!(stored(&app, &id), ("Mia".into(), "user".into(), 0));
}
