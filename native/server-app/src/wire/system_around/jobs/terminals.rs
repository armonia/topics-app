//! `server/routes/live-terminals.ts`: every live terminal of the machine. The
//! tmux panes and the Terminal.app tabs are read here; Topics' own PTYs belong to
//! the terminals crate, which does not offer them.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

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

use crate::App;

const MAX_SEND_UNITS: usize = 16_000;
const NOT_WIRED_SCREEN: &str = "not wired: server-terminals::readTopicsTerminalScreen";
const NOT_WIRED_SEND: &str = "not wired: server-terminals::writeTopicsTerminal";

struct TopicsPtys;

impl TopicsTerminalsPort for TopicsPtys {
    fn topics(&self) -> Option<Vec<LiveTerminal>> {
        None
    }
    fn topics_screen(&self, _session_id: &str) -> Result<Option<String>, String> {
        Err(NOT_WIRED_SCREEN.into())
    }
    fn topics_send(&self, _session_id: &str, _data: &str) -> bool {
        false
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
        // The unwired roster would repeat this at every scan.
        if self.1.as_deref() != Some(line) {
            println!("[live-terminals] {line} (not wired: server-terminals::listTopicsLiveTerminals)");
            self.1 = Some(line.to_string());
        }
    }
}

/// The one list of the process and what it last said.
#[derive(Clone)]
struct Service {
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
            let (mut runner, topics) = (SystemRunner, TopicsPtys);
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
    if id.starts_with("topics:") {
        return Reply::error(501, NOT_WIRED_SCREEN);
    }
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
    if id.starts_with("topics:") {
        return Reply::error(501, NOT_WIRED_SEND);
    }
    match service.with(move |list, out| list.send(&id, &text, enter, out)).await {
        Ok(Ok(true)) => Reply::json(json!({ "ok": true })),
        Ok(Ok(false)) => Reply::error(404, "terminal not found"),
        Ok(Err(refused)) => Reply::error(422, &refused.0),
        Err(error) => failed(&error),
    }
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let service = Service { list: app.services.get::<Mutex<LiveTerminals>>(), said: Arc::default() };
    Router::new()
        .route("/api/live-terminals", get(list))
        .route("/api/live-terminals/{id}/screen", get(screen))
        .route("/api/live-terminals/{id}/send", post(send))
        .layer(Extension(service))
}
