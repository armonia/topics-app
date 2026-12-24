//! `server/routes/live-terminals.ts`: every live terminal of the machine. The
//! tmux panes and the Terminal.app tabs are read here; Topics' own PTYs are
//! asked to the `TopicsPtys` of the agents-around wiring.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError, Weak};

use axum::body::Bytes;
use axum::http::Uri;
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Extension, Router};
use serde_json::{json, Value};
use topics_server_core::{js, Ctx, Reply};
use topics_server_system_around::integrations::jsx;
use topics_server_system_around::processes::live_terminals::{ChangeLog, LiveTerminal, LiveTerminals, Outside, SystemRunner};
use topics_server_system_around::processes::ports::TopicsTerminalsPort;

use crate::wire::agents_around::TopicsPtys;
use crate::App;

const MAX_SEND_UNITS: usize = 16_000;

/// Topics' own PTYs, found when asked.
struct Ptys(Weak<App>);

impl Ptys {
    fn found(&self) -> Option<Arc<TopicsPtys>> {
        self.0.upgrade()?.services.find::<TopicsPtys>()
    }
}

impl TopicsTerminalsPort for Ptys {
    fn topics(&self) -> Option<Vec<LiveTerminal>> {
        self.found()?.topics()
    }
    fn topics_screen(&self, session_id: &str) -> Result<Option<String>, String> {
        self.found().ok_or("not wired: wire::agents_around::TopicsPtys")?.topics_screen(session_id)
    }
    fn topics_send(&self, session_id: &str, data: &str) -> bool {
        self.found().is_some_and(|p| p.topics_send(session_id, data))
    }
}

/// `createChangeLog`: a line is said when what it says changes.
#[derive(Default)]
struct Said(HashMap<String, Option<String>>, Option<String>);

impl ChangeLog for Said {
    fn changed(&mut self, key: &str, line: Option<&str>) {
        let next = line.map(str::to_string);
        if self.0.get(key) != Some(&next) {
            if let Some(line) = line {
                println!("[live-terminals] {line}");
            }
            self.0.insert(key.to_string(), next);
        }
    }
    fn log(&mut self, line: &str) {
        // A source that stays unreadable would repeat this at every scan.
        if self.1.as_deref() != Some(line) {
            println!("[live-terminals] {line}");
            self.1 = Some(line.to_string());
        }
    }
}

/// The one list of the process and what it last said.
#[derive(Clone)]
struct Service {
    app: Weak<App>,
    list: Arc<Mutex<LiveTerminals>>,
    said: Arc<Mutex<Said>>,
}

impl Service {
    /// Runs `work` off the async threads with everything the list reaches.
    async fn with<T: Send + 'static>(&self, work: impl FnOnce(&mut LiveTerminals, &mut Outside) -> T + Send + 'static) -> Result<T, String> {
        let service = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut list = service.list.lock().unwrap_or_else(PoisonError::into_inner);
            let mut said = service.said.lock().unwrap_or_else(PoisonError::into_inner);
            let (mut runner, topics) = (SystemRunner, Ptys(service.app.clone()));
            work(&mut list, &mut Outside { runner: &mut runner, topics: &topics, log: &mut *said, now: js::now_ms() })
        })
        .await
        .map_err(|e| e.to_string())
    }
}

pub(super) fn install(app: &Arc<App>) {
    // The test server keeps Terminal.app off: the real tabs are not its own.
    let terminal_app = cfg!(target_os = "macos") && std::env::var("TOPICS_LIVE_TERMINAL_APP").map_or(true, |v| v != "0");
    let socket = std::env::var("TOPICS_TMUX_SOCKET").ok().filter(|s| !s.is_empty());
    app.services.put(Arc::new(Mutex::new(LiveTerminals::new(true, terminal_app, socket))));
}

fn failed(error: &str) -> Response {
    eprintln!("[live-terminals] {error}");
    Reply::error(500, "Internal server error")
}

async fn list(Extension(service): Extension<Service>, uri: Uri) -> Response {
    let force = uri.query().unwrap_or_default().split('&').find_map(|p| p.strip_prefix("fresh=")) == Some("1");
    let done = service.with(move |list, out| (list.list(force, out), list.terminal_app_read(), list.refresh_due)).await;
    match done {
        Ok((terminals, terminal_app, refresh)) => {
            if refresh {
                // The background read of Terminal.app, once a good list exists.
                let service = service.clone();
                tokio::spawn(async move {
                    if let Err(error) = service.with(|list, out| list.refresh_terminal_app(out)).await {
                        eprintln!("[live-terminals] {error}");
                    }
                });
            }
            Reply::json(json!({ "terminals": terminals, "generatedAt": js::iso_time(js::now_ms()), "terminalApp": terminal_app }))
        }
        Err(error) => failed(&error),
    }
}

/// The `:id` of `/api/live-terminals/:id/<verb>`.
fn id_of(uri: &Uri) -> Option<String> {
    jsx::decode_component(uri.path().split('/').nth(3)?)
}

async fn screen(Extension(service): Extension<Service>, uri: Uri) -> Response {
    let Some(id) = id_of(&uri) else { return Reply::error(400, "bad id") };
    match service.with(move |list, out| list.screen(&id, out)).await {
        Ok(Some(screen)) => Reply::json(screen),
        Ok(None) => Reply::error(404, "terminal not found"),
        Err(error) => failed(&error),
    }
}

async fn send(Extension(service): Extension<Service>, uri: Uri, body: Bytes) -> Response {
    let Some(id) = id_of(&uri) else { return Reply::error(400, "bad id") };
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let text = body["text"].as_str().unwrap_or_default().to_string();
    let enter = body["enter"] != Value::Bool(false);
    if text.is_empty() && !enter {
        return Reply::error(400, "nothing to send");
    }
    if jsx::len16(&text) > MAX_SEND_UNITS {
        return Reply::error(413, "text too long");
    }
    match service.with(move |list, out| list.send(&id, &text, enter, out)).await {
        Ok(Ok(true)) => Reply::json(json!({ "ok": true })),
        Ok(Ok(false)) => Reply::error(404, "terminal not found"),
        Ok(Err(refused)) => Reply::error(422, &refused.0),
        Err(error) => failed(&error),
    }
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let service = Service { app: Arc::downgrade(app), list: app.services.get::<Mutex<LiveTerminals>>(), said: Arc::default() };
    Router::new()
        .route("/api/live-terminals", get(list).fallback(super::unmatched))
        .route("/api/live-terminals/{id}/screen", get(screen).fallback(super::unmatched))
        .route("/api/live-terminals/{id}/send", post(send).fallback(super::unmatched))
        .layer(Extension(service))
}
