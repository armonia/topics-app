//! `server/routes/browser-bridge.ts`: the routes a CLI drives the browser pane
//! with. This server has no browser service wired, so no page is ever live:
//! what drives one answers 501, what only names or closes a pane is answered.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::http::{HeaderMap, Method, Uri};
use axum::response::Response;
use axum::routing::{any, post};
use axum::Router;
use serde_json::{json, Value};
use tokio::task::block_in_place;
use topics_server_chat::checks::global_orchestrator_session as orchestrator;
use topics_server_chat_around::browser_bridge::{Announce, BrowserBridge};
use topics_server_chat_around::ports::{BrowserHost, OpenPaneOutcome, OpenPaneRequest, Request, RouteAnswer, TerminalRef, Thrown};
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::{Ctx, Reply};
use topics_server_prompt::{slug_tab_name, task_tab_context_id};

use super::http::topic_by_session_key;
use crate::App;

const NO_SERVICE: &str = "not wired: server-browser::BrowserService";

/// The tools of the browser spec that are served over MCP, by endpoint.
const BRIDGED: [&str; 17] = [
    "open", "observe", "act", "extract", "get-text", "screenshot", "verify", "read-screen", "console", "network", "eval",
    "save-state", "load-state", "point", "import-chrome", "status", "upload",
];

/// How long a detached login is remembered without a `login-done`.
const DETACHED_TTL_MS: i64 = 31 * 60_000;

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
                    "parentId": text(5)?, "mcpPolicy": text(6)?, "spawned": r.get::<_, bool>(7)? }))
            })
            .optional()
            .ok()
            .flatten()
        })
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
    /// The service of this build exists; it holds no context until it is wired.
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
    fn terminal_session(&self, _id: &str) -> Option<TerminalRef> {
        None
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
        topic["spawned"] == true || filled(&topic["parentId"]).is_some() || topic["mcpPolicy"] == "bridge-only"
    }
    fn browser_host_topic_of(&self, _topic: &Value) -> Option<String> {
        None
    }
    fn mark_navigated(&self, _topic_id: &str) {}
    /// Only the open of a task's tab saves, and opening is not wired.
    fn save_topic(&self, _topic: &Value) -> Result<(), Thrown> {
        Err(Thrown(self.missing(NO_SERVICE)))
    }
    fn persist_task_tab(&self, _task_id: &str, _context_id: &str, _url: &str, _title: &str) {
        self.missing(NO_SERVICE);
    }
    fn attach_login_handle(&self, _context_id: &str, _handle: &str) {}
    fn broadcast(&self, frame: Value) {
        self.ctx.events.publish(frame);
    }
    fn now_ms(&self) -> i64 {
        now_ms()
    }
    fn pane_attached(&self, _context_id: &str) -> bool {
        false
    }
    fn native_pane(&self, _context_id: &str) -> bool {
        false
    }
    /// Which addresses an agent may open is the browser's to say.
    fn resolve_agent_url(&self, _url: &str) -> Result<String, String> {
        Err(self.missing(NO_SERVICE))
    }
    async fn open_pane(&self, _request: OpenPaneRequest) -> Result<OpenPaneOutcome, Thrown> {
        Err(Thrown(self.missing(NO_SERVICE)))
    }
    async fn focus_pane(&self, _context_id: &str) -> Result<bool, Thrown> {
        Ok(false)
    }
    async fn destroy_context(&self, _context_id: &str) -> Result<(), String> {
        Ok(())
    }
    fn bridged_tool(&self, endpoint: &str) -> Option<String> {
        BRIDGED.contains(&endpoint).then(|| format!("browser_{}", endpoint.replace('-', "_")))
    }
    async fn dispatch_tool(&self, _tool: &str, _args: Value, _context_id: &str) -> Result<Value, String> {
        Err(self.missing(NO_SERVICE))
    }
    async fn auto_open_for_page_op(&self, _tool: &str, _topic: &Value, _context_id: &str, _is_task_topic: bool, _last_attempt: Option<i64>, _announce: Announce) -> Result<Option<i64>, Thrown> {
        Ok(None)
    }
    fn live_context_ids(&self) -> Vec<String> {
        Vec::new()
    }
    async fn list_tabs(&self, _own: Option<&str>) -> Result<Value, String> {
        Ok(json!([]))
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
        if let Some(topic) = topic {
            frame["topicId"] = topic.into();
        }
        self.broadcast(frame);
        eprintln!("[solo] not wired: server-attention::recordHistoryRow (login notice)");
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

async fn route(state: Arc<(BrowserBridge, Arc<Logins>)>, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let request = Request {
        method: method.as_str().to_string(),
        path: uri.path().to_string(),
        headers: headers.iter().filter_map(|(n, v)| Some((n.as_str().to_string(), v.to_str().ok()?.to_string()))).collect(),
        body: body.to_vec(),
    };
    let host = Host { ctx, logins: state.1.clone(), headers, unwired: Mutex::default() };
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

pub(super) fn router(_app: &Arc<App>) -> Router<Ctx> {
    let mut bridge = BrowserBridge::default();
    bridge.task_browser_disabled = std::env::var("TOPICS_TASK_BROWSER").is_ok_and(|v| v == "0");
    let state = Arc::new((bridge, Arc::new(Logins::default())));
    let serve = move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| route(state.clone(), ctx, method, uri, headers, body);
    Router::new()
        .route("/api/topics/{id}/browser", any(serve.clone()))
        .route("/api/sessions/{sessionKey}/browser", any(serve.clone()))
        .route("/api/topics/{id}/browser/{endpoint}", post(serve.clone()))
        .route("/api/sessions/{sessionKey}/browser/{endpoint}", post(serve))
}
