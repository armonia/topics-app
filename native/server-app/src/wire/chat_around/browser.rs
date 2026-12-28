//! `server/routes/browser-bridge.ts`: the routes a CLI drives the browser pane
//! with, over the engine and the pane sockets of the browser wiring.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::http::{HeaderMap, Method, Uri};
use axum::response::Response;
use axum::routing::{any, post};
use axum::Router;
use serde_json::{json, Value};
use tokio::task::block_in_place;
use topics_server_attention::api::AttentionStore;
use topics_server_browser::socket::PaneHub;
use topics_server_browser::{BrowserEngine as _, ChromiumEngine};
use topics_server_chat::checks::global_orchestrator_session as orchestrator;
use topics_server_chat_around::browser_bridge::{wait_for_attached_pane, Announce, BrowserBridge, PANE_WAIT_MS};
use topics_server_chat_around::tab_inventory::{fallback_label, tabs_answer, task_prefix_of, Tab, TabKind};
use topics_server_chat_around::ports::{BrowserHost, OpenPaneOutcome, OpenPaneRequest, Request, RouteAnswer, TerminalRef, Thrown};
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::{Ctx, Reply};
use topics_server_mcp::api::login_notice_input;
use topics_server_prompt::api::find_topic_id_by_browser_context_id;
use topics_server_prompt::{slug_tab_name, task_tab_context_id};
use topics_server_tasks::side::runs::tab_persist;
use topics_server_terminals::api::TerminalsHandle;

use super::browser_open;
use super::http::topic_by_session_key;
use crate::wire::browser::pages;
use crate::wire::tasks::Board;
use crate::App;

const NO_BOARD: &str = "not wired: server-tasks::TaskService (the tab of a card is not saved)";
const NO_PANES: &str = "not wired: server-browser::socket::PaneHub";

/// The tools of the browser spec that are served over MCP, by endpoint.
const BRIDGED: [&str; 14] = [
    "observe", "act", "extract", "get-text", "screenshot", "verify", "read-screen", "console", "network", "eval",
    "save-state", "load-state", "status", "upload",
];

/// How long a detached login is remembered without a `login-done`.
const DETACHED_TTL_MS: i64 = 31 * 60_000;

/// How long a native pane has to say which page it shows.
const STATUS_WAIT: Duration = Duration::from_millis(2000);

/// Topics with a login popped out into its own window: its tabs and since when.
#[derive(Default)]
struct Logins(Mutex<HashMap<String, (HashSet<String>, i64)>>);

impl Logins {
    fn live(&self, topic: &str, now: i64) -> std::sync::MutexGuard<'_, HashMap<String, (HashSet<String>, i64)>> {
        let mut all = self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if all.get(topic).is_some_and(|(_, at)| now - at > DETACHED_TTL_MS) {
            all.remove(topic);
        }
        all
    }
}

struct Host {
    app: Arc<App>,
    ctx: Ctx,
    logins: Arc<Logins>,
    headers: HeaderMap,
    unwired: Mutex<Option<String>>,
}

impl Host {
    fn missing(&self, what: &str) -> String {
        eprintln!("[solo] {what}");
        self.unwired.lock().unwrap_or_else(std::sync::PoisonError::into_inner).get_or_insert_with(|| what.to_string());
        what.to_string()
    }

    fn hub(&self) -> Option<Arc<PaneHub>> {
        self.app.services.find::<PaneHub>()
    }

    fn engine(&self) -> Option<Arc<ChromiumEngine>> {
        self.app.services.find::<ChromiumEngine>()
    }

    fn read<T: Default>(&self, query: impl FnOnce(&Connection) -> T) -> T {
        block_in_place(|| self.ctx.db.read_blocking(|db| Ok(query(db))).unwrap_or_default())
    }

    /// The topic columns the bridge looks at, under their wire names.
    fn topic(&self, column: &str, value: &str) -> Option<Value> {
        let sql = format!("SELECT id, name, session_key, project_path, browser_state, parent_id, mcp_policy, EXISTS(SELECT 1 FROM subagents s WHERE s.session_key = topics.session_key) FROM topics WHERE {column} = ?");
        self.read(|db| {
            db.query_row(&sql, [value], |r| {
                let text = |i: usize| r.get::<_, Option<String>>(i);
                let state = text(4)?.and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or(Value::Null);
                Ok(json!({ "id": text(0)?, "name": text(1)?, "sessionKey": text(2)?, "projectPath": text(3)?, "browserState": state,
                    "parentId": text(5)?, "mcpPolicy": text(6)?, "subagentOf": r.get::<_, bool>(7)? }))
            })
            .optional()
            .ok()
            .flatten()
        })
    }

    fn with_board(&self, write: impl FnOnce(&Connection, &Board) -> bool) {
        let Some(board) = self.app.services.find::<Board>() else {
            self.missing(NO_BOARD);
            return;
        };
        if let Err(error) = block_in_place(|| self.ctx.db.write_blocking(|db| Ok(write(db, &board)))) {
            eprintln!("[task-tabs] {error}");
        }
    }

    /// `labelForContext`: topic, task, terminal, then whatever the page says.
    fn label_of_context(&self, context_id: &str, url: &str, title: &str) -> (String, TabKind) {
        let topic = self.topic("id", context_id).or_else(|| {
            let id = self.read(|db| find_topic_id_by_browser_context_id(db, context_id).ok().flatten());
            self.topic("id", &id?)
        });
        if let Some(topic) = topic {
            return (topic["name"].as_str().unwrap_or_default().to_string(), TabKind::Topic);
        }
        if let Some(prefix) = task_prefix_of(context_id) {
            let like = format!("{prefix}%");
            let task = self.read(|db| db.query_row("SELECT text FROM tasks WHERE id LIKE ? LIMIT 1", [like], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten());
            if let Some(text) = task {
                let label = text.filter(|t| !t.is_empty()).map_or_else(|| "Task".to_string(), |t| format!("Task: {t}"));
                return (label, TabKind::Other);
            }
        }
        if let Some(term) = context_id.strip_prefix("term-").and_then(|id| self.terminal_session(id)) {
            let dir = term.cwd.split('/').rfind(|part| !part.is_empty()).unwrap_or(&term.cwd);
            let label = if dir.is_empty() { term.name.clone() } else { format!("{} · {dir}", term.name) };
            return (label, TabKind::Terminal);
        }
        (fallback_label(context_id, url, title), TabKind::Other)
    }

    /// `announceLoginDone`: was the topic popped out for this tab?
    fn login_over(&self, context_id: &str, reason: &str, topic_id: &str) -> bool {
        let mut all = self.logins.live(topic_id, now_ms());
        if !all.get(topic_id).is_some_and(|(tabs, _)| tabs.contains(context_id)) {
            return false;
        }
        all.remove(topic_id);
        drop(all);
        self.broadcast(json!({ "type": "browser:login-done", "contextId": context_id, "topicId": topic_id, "reason": reason }));
        true
    }
}

fn filled(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

impl BrowserHost for Host {
    /// As in Bun: the service of this build exists.
    fn has_service(&self) -> bool {
        true
    }
    fn is_orchestrator_session(&self, session_key: &str) -> bool {
        self.read(|db| orchestrator::is_global_orchestrator_session(db, session_key))
    }
    fn is_orchestrator_topic(&self, topic_id: &str) -> bool {
        self.read(|db| orchestrator::is_global_orchestrator_topic(db, topic_id))
    }
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        self.topic("id", id)
    }
    fn topic_by_session_key(&self, session_key: &str) -> Option<Value> {
        self.topic("session_key", session_key)
    }
    fn terminal_session(&self, id: &str) -> Option<TerminalRef> {
        let Some(terminals) = self.app.services.find::<TerminalsHandle>() else {
            eprintln!("[solo] not wired: server-terminals::TerminalPort::get");
            return None;
        };
        terminals.0.get(id).map(|t| TerminalRef { id: t.id, name: t.name, cwd: t.cwd })
    }
    fn context_id_for_topic(&self, topic: &Value) -> String {
        topic["browserState"]["contextId"].as_str().or_else(|| topic["id"].as_str()).unwrap_or_default().to_string()
    }
    fn task_for_topic(&self, topic_id: &str) -> Option<String> {
        self.read(|db| db.query_row("SELECT id FROM tasks WHERE topic_id = ? LIMIT 1", [topic_id], |r| r.get::<_, String>(0)).optional().ok().flatten())
    }
    fn task_tab_context_id(&self, task_id: &str, topic_id: &str, name: Option<&str>) -> String {
        task_tab_context_id(task_id, topic_id, name)
    }
    fn slug_tab_name(&self, name: &str) -> String {
        slug_tab_name(name)
    }
    fn is_agent_owned(&self, topic: &Value) -> bool {
        topic["subagentOf"] == true || filled(&topic["parentId"]).is_some() || topic["mcpPolicy"] == "bridge-only"
    }
    fn browser_host_topic_of(&self, topic: &Value) -> Option<String> {
        self.read(|db| pages::host_chat_of(db, topic["sessionKey"].as_str().unwrap_or_default()))
    }
    fn mark_navigated(&self, topic_id: &str) {
        crate::wire::chat_api::mark_navigated(&self.app, topic_id);
    }
    /// The bridge changes the browser state and nothing else.
    fn save_topic(&self, topic: &Value) -> Result<(), Thrown> {
        let (id, state) = (topic["id"].as_str().unwrap_or_default(), topic["browserState"].clone());
        let saved = block_in_place(|| {
            self.ctx.db.write_blocking(|db| {
                topics_server_chat_around::utils::topics::set_topic_browser_state(db, id, Some(&state));
                Ok(())
            })
        });
        saved.map_err(|error| Thrown(error.to_string()))
    }
    fn persist_task_tab(&self, task_id: &str, context_id: &str, url: &str, title: &str) {
        self.with_board(|db, board| tab_persist::persist_agent_task_tab(db, board, task_id, context_id, url, title));
    }
    fn attach_login_handle(&self, context_id: &str, handle: &str) {
        self.with_board(|db, board| tab_persist::attach_login_handle(db, board, context_id, handle).is_some());
    }
    fn broadcast(&self, frame: Value) {
        self.ctx.events.publish(frame);
    }
    fn now_ms(&self) -> i64 {
        now_ms()
    }
    fn pane_attached(&self, context_id: &str) -> bool {
        self.hub().is_some_and(|hub| hub.pane_attached(context_id))
    }
    fn native_pane(&self, context_id: &str) -> bool {
        self.hub().is_some_and(|hub| hub.delegates().is_delegated(context_id) || hub.delegates().pane_state(context_id).is_some())
    }
    /// Which addresses an agent may open is the browser's to say.
    fn resolve_agent_url(&self, url: &str) -> Result<String, String> {
        crate::wire::browser_api::resolve_agent_url(&self.app, url, "open_browser_pane")
    }
    async fn open_pane(&self, request: OpenPaneRequest) -> Result<OpenPaneOutcome, Thrown> {
        Ok(browser_open::open_pane(&self.app, self, request).await)
    }
    /// `makeFocusPaneFlow`: when nobody attaches, the primary window is nudged
    /// to mount the pane, seeded with the page's current address.
    async fn focus_pane(&self, context_id: &str) -> Result<bool, Thrown> {
        if self.hub().is_none() {
            return Err(Thrown(self.missing(NO_PANES)));
        }
        let wait = Duration::from_millis(PANE_WAIT_MS);
        self.broadcast(json!({ "type": "browser:focus-pane", "contextId": context_id }));
        if wait_for_attached_pane(self, context_id, wait).await {
            return Ok(true);
        }
        let page = self.engine().and_then(|engine| engine.url_of(context_id)).map(|info| json!(info));
        let url = page.as_ref().and_then(|p| p["url"].as_str()).unwrap_or_default();
        self.broadcast(json!({ "type": "browser:force-open", "contextId": context_id, "url": url }));
        Ok(wait_for_attached_pane(self, context_id, wait).await)
    }
    async fn destroy_context(&self, context_id: &str) -> Result<(), String> {
        match self.engine() {
            Some(engine) => engine.destroy_context(context_id).await.map_err(|e| e.0),
            None => Err("not wired: server-browser::ChromiumEngine".into()),
        }
    }
    fn bridged_tool(&self, endpoint: &str) -> Option<String> {
        BRIDGED.contains(&endpoint).then(|| format!("browser_{}", endpoint.replace('-', "_")))
    }
    async fn dispatch_tool(&self, tool: &str, args: Value, context_id: &str) -> Result<Value, String> {
        pages::dispatch(&self.app, tool, args, context_id).await
    }
    async fn auto_open_for_page_op(&self, tool: &str, topic: &Value, context_id: &str, is_task_topic: bool, last_attempt: Option<i64>, announce: Announce) -> Result<Option<i64>, Thrown> {
        // A task's tab lives in its drawer: nothing is mounted elsewhere for it.
        let url = if is_task_topic { None } else { browser_open::auto_open_url(&self.app, self, tool, topic, context_id, last_attempt).await };
        let Some(url) = url else { return Ok(None) };
        let at = now_ms();
        self.mark_navigated(topic["id"].as_str().unwrap_or_default());
        // Never fails the op: without a pane the tool runs headless.
        let request = OpenPaneRequest {
            context_id: context_id.to_string(),
            url,
            title: None,
            project_path: Some(topic["projectPath"].clone()).filter(|p| !p.is_null()),
            surface: None,
            force_open: None,
            navigation_fatal: None,
            host_topic_id: None,
            keep_page: true,
            announce,
        };
        let _ = browser_open::open_pane(&self.app, self, request).await;
        Ok(Some(at))
    }
    /// `collectLiveContextIds`: the native panes, then the engine's contexts.
    fn live_context_ids(&self) -> Vec<String> {
        let mut ids = self.hub().map(|hub| hub.delegates().list_delegated()).unwrap_or_default();
        for context in self.engine().map(|engine| engine.list_contexts()).unwrap_or_default() {
            if !ids.contains(&context.id) {
                ids.push(context.id);
            }
        }
        ids
    }
    /// `listBrowserTabs`: every live context, with its page and its owner.
    async fn list_tabs(&self, own: Option<&str>) -> Result<Value, String> {
        let contexts = self.engine().map(|engine| engine.list_contexts()).unwrap_or_default();
        let hub = self.hub();
        // A native pane is asked for its page, all at once and never for long.
        let asked: Vec<_> = self
            .live_context_ids()
            .into_iter()
            .map(|id| {
                let pane = hub.clone().filter(|hub| hub.delegates().is_delegated(&id));
                tokio::spawn(async move {
                    let status = match pane {
                        Some(hub) => tokio::time::timeout(STATUS_WAIT, hub.delegates().delegate_op(&id, "browser_status", json!({}))).await.ok().filter(|s| s.get("error").is_none()),
                        None => None,
                    };
                    (id, status)
                })
            })
            .collect();
        let mut tabs = Vec::new();
        for one in asked {
            let (id, status) = one.await.map_err(|e| e.to_string())?;
            let text = |key: &str| status.as_ref().and_then(|s| s[key].as_str()).unwrap_or_default().to_string();
            let (mut url, mut title) = (text("url"), text("title"));
            if url.is_empty() && title.is_empty() {
                if let Some(row) = contexts.iter().find(|c| c.id == id) {
                    (url, title) = (row.url.clone(), row.title.clone());
                }
            }
            let (label, kind) = self.label_of_context(&id, &url, &title);
            tabs.push(Tab { context_id: id, url, title, label, kind });
        }
        Ok(tabs_answer(tabs, own))
    }
    fn token_ok(&self, _request: &Request) -> bool {
        let path = topics_server_core::dirs::topics_home().join("daemon-state.json");
        let state: Value = std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
        let Some(token) = filled(&state["token"]) else { return false };
        let header = |name: &str| self.headers.get(name).and_then(|v| v.to_str().ok());
        let same = |given: &str| topics_server_chat_around::utils::timing_safe_equal(given, token);
        let bearer = header("authorization").and_then(|v| v.split_once(char::is_whitespace)).filter(|(s, _)| s.eq_ignore_ascii_case("bearer"));
        bearer.is_some_and(|(_, v)| same(v.trim_start())) || header("x-daemon-token").is_some_and(same)
    }
    fn announce_login_request(&self, context_id: &str, detached: bool, topic_id: Option<&str>, session_key: Option<&str>) -> Result<(), Thrown> {
        let topic = topic_id.map(str::to_string).or_else(|| {
            let found = self.read(|db| topic_by_session_key(db, session_key?).ok().flatten());
            found.and_then(|t| t["id"].as_str().map(str::to_string))
        });
        // One detached window per topic: a second request raises the first one.
        let mut open = false;
        if let Some(topic) = &topic {
            let mut all = self.logins.live(topic, now_ms());
            if let Some((tabs, at)) = all.get_mut(topic) {
                tabs.insert(context_id.to_string());
                *at = now_ms();
                open = true;
            } else if detached {
                all.insert(topic.clone(), (HashSet::from([context_id.to_string()]), now_ms()));
            }
        }
        let mut frame = json!({ "type": "browser:login-request", "contextId": context_id, "url": "", "detached": detached && !open });
        if let Some(topic) = &topic {
            frame["topicId"] = topic.clone().into();
        }
        self.broadcast(frame);
        match self.app.services.find::<Mutex<AttentionStore>>() {
            Some(attention) => {
                let notice = login_notice_input(context_id, "", topic.as_deref());
                block_in_place(|| attention.lock().unwrap_or_else(std::sync::PoisonError::into_inner).record_history_row(&notice));
            }
            None => eprintln!("[solo] not wired: server-attention::AttentionStore (login notice)"),
        }
        Ok(())
    }
    async fn login_done(&self, request: &Request) -> Result<Option<RouteAnswer>, Thrown> {
        let parts: Vec<&str> = request.path.split('/').collect();
        let [_, "api", kind, who, "browser", "login-done"] = parts.as_slice() else { return Ok(None) };
        if request.method != "POST" || !matches!(*kind, "topics" | "sessions") {
            return Ok(None);
        }
        let answer = |status: u16, body: Value| Ok(Some(RouteAnswer { status, body }));
        if !self.token_ok(request) {
            return answer(401, json!({ "error": "unauthorized" }));
        }
        let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
        let Some(context) = filled(&body["contextId"]) else { return answer(400, json!({ "error": "'contextId' (string) is required" })) };
        let reason = if body["reason"] == "timeout" { "timeout" } else { "logged_in" };
        let decoded = |text: &str| {
            let found = topics_server_chat_around::utils::match_route(&format!("/{text}"), "/:v").ok().flatten();
            found.and_then(|m| m.get("v").and_then(Value::as_str).map(str::to_string)).unwrap_or_else(|| text.to_string())
        };
        let topic = match *kind {
            "topics" => Some(decoded(who)),
            _ => {
                let key = decoded(&decoded(who));
                self.read(|db| topic_by_session_key(db, &key).ok().flatten()).and_then(|t| t["id"].as_str().map(str::to_string))
            }
        };
        let reattach = topic.is_some_and(|t| self.login_over(context, reason, &t));
        answer(200, json!({ "ok": true, "reattach": reattach }))
    }
    fn warn(&self, tool: &str, context_id: &str, status: u16, reason: &str) {
        eprintln!("[browser-bridge] {tool} on {context_id}: {status} {reason}");
    }
}

async fn route(app: Arc<App>, state: Arc<(BrowserBridge, Arc<Logins>)>, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let request = Request {
        method: method.as_str().to_string(),
        path: uri.path().to_string(),
        headers: headers.iter().filter_map(|(n, v)| Some((n.as_str().to_string(), v.to_str().ok()?.to_string()))).collect(),
        body: body.to_vec(),
    };
    let host = Host { app, ctx, logins: state.1.clone(), headers, unwired: Mutex::default() };
    let answered = state.0.handle(&request, &host).await;
    if let Some(what) = host.unwired.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take() {
        return Reply::error(501, &what);
    }
    match answered {
        Ok(Some(answer)) => Reply::json_status(answer.status, answer.body),
        Ok(None) => {
            let mut response = Response::new(axum::body::Body::from("Not Found"));
            *response.status_mut() = axum::http::StatusCode::NOT_FOUND;
            response.headers_mut().insert(axum::http::header::CONTENT_TYPE, axum::http::HeaderValue::from_static("text/plain;charset=utf-8"));
            response
        }
        Err(Thrown(why)) => super::http::failed("browser bridge", why),
    }
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let mut bridge = BrowserBridge::default();
    bridge.task_browser_disabled = std::env::var("TOPICS_TASK_BROWSER").is_ok_and(|v| v == "0");
    let state = Arc::new((bridge, Arc::new(Logins::default())));
    let app = app.clone();
    let serve = move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| route(app.clone(), state.clone(), ctx, method, uri, headers, body);
    Router::new()
        .route("/api/topics/{id}/browser", any(serve.clone()))
        .route("/api/sessions/{sessionKey}/browser", any(serve.clone()))
        .route("/api/topics/{id}/browser/{endpoint}", post(serve.clone()))
        .route("/api/sessions/{sessionKey}/browser/{endpoint}", post(serve))
}

#[cfg(test)]
mod tests {
    use topics_server_chat_around::browser_bridge::{announce, Announce};

    use super::*;

    /// Every frame the browser bridge sends a window, from the host that serves the routes.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_windows_are_told_to_open_focus_close_and_log_in() {
        let (app, heard) = crate::wire::nodes::heard_app("browser-frames").await;
        app.ctx.db.write(|db| db.execute("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 'x', 'x')", []).map(drop)).await.unwrap();
        let host = Host { app: app.clone(), ctx: app.ctx.clone(), logins: Arc::default(), headers: HeaderMap::new(), unwired: Mutex::default() };

        host.announce_login_request("c", true, Some("t"), None).unwrap();
        assert_eq!(heard.first("browser:login-request").await["detached"], true);
        assert!(!host.login_over("other", "logged_in", "t"), "a tab nobody asked about");
        assert!(host.login_over("c", "logged_in", "t"));
        assert_eq!(heard.first("browser:login-done").await["contextId"], "c");

        // No window attaches: the focus is suggested, then forced.
        assert!(!host.focus_pane("c").await.unwrap());
        assert_eq!(heard.first("browser:focus-pane").await["contextId"], "c");
        assert_eq!(heard.first("browser:force-open").await["contextId"], "c");

        announce(&Announce::NearPane { terminal_id: "7".into(), context_id: "c".into() }, "http://a.test/", &host);
        assert_eq!(heard.first("browser:open-near-pane").await["paneId"], "terminal:7");
        announce(&Announce::TaskTab { task_id: "k".into(), context_id: "c".into(), title: "T".into() }, "http://a.test/", &host);
        assert_eq!(heard.first("browser:open-task-tab").await["taskId"], "k");
        announce(&Announce::FileSheet { context_id: "c".into(), topic: json!({ "id": "t" }) }, "http://a.test/", &host);
        assert_eq!(heard.first("browser:file-sheet").await["url"], "http://a.test/");

        use tower::ServiceExt;
        let mut request = axum::http::Request::post("/api/topics/t/browser/close-pane").body(axum::body::Body::from(r#"{"contextId":"c"}"#)).unwrap();
        request.extensions_mut().insert(topics_server_core::Caller::unknown());
        assert!(app.router().with_state(app.ctx.clone()).oneshot(request).await.unwrap().status().is_success());
        assert_eq!(heard.first("browser:close-pane").await["closeSheet"], true);
    }
}
