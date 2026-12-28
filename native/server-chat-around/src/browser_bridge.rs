//! The REST routes a CLI drives the browser pane with
//! (`server/routes/browser-bridge.ts`), under `/api/topics/:id/browser/` and
//! `/api/sessions/:sessionKey/browser/`. Their job is resolving the browser
//! context; the browser itself is behind the port.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use crate::command_routing::js_trim;
use crate::ports::{decode_uri_component, match_route, truthy, BrowserHost, OpenPaneRequest, Request, RouteAnswer, Thrown};

pub const PANE_WAIT_MS: u64 = 2500;
const PANE_POLL_MS: u64 = 50;

/// What the router keeps between requests.
#[derive(Default)]
pub struct BrowserBridge {
    /// Last auto-open attempt per context, in milliseconds.
    auto_open_attempts: Mutex<HashMap<String, i64>>,
    /// `TOPICS_TASK_BROWSER=0` switches the task's own browser off.
    pub task_browser_disabled: bool,
}

/// The announcement of an open pane, made before the navigation.
#[derive(Debug, Clone)]
pub enum Announce {
    NearPane { terminal_id: String, context_id: String },
    TaskTab { task_id: String, context_id: String, title: String },
    Navigate { topic_id: String, context_id: String, host_topic_id: Option<String> },
    /// A chat an agent opened: its page is filed in a chat's window, unseen.
    FileSheet { context_id: String, topic: Value },
}

/// Tells the windows about `url`; a task's tab is written before it is announced.
pub fn announce(what: &Announce, url: &str, host: &impl BrowserHost) {
    match what {
        Announce::NearPane { terminal_id, context_id } => host.broadcast(json!({ "type": "browser:open-near-pane", "paneId": format!("terminal:{terminal_id}"), "contextId": context_id, "url": url })),
        Announce::TaskTab { task_id, context_id, title } => {
            host.persist_task_tab(task_id, context_id, url, title);
            host.broadcast(json!({ "type": "browser:open-task-tab", "taskId": task_id, "contextId": context_id, "url": url, "title": title }));
        }
        Announce::Navigate { topic_id, context_id, host_topic_id } => host.broadcast(navigate_frame(topic_id, context_id, url, host_topic_id.as_deref())),
        Announce::FileSheet { context_id, topic } => host.broadcast(json!({ "type": "browser:file-sheet", "contextId": context_id, "url": url, "hostTopicId": filing_chat_of(host, topic) })),
    }
}

fn navigate_frame(topic_id: &str, context_id: &str, url: &str, host_topic_id: Option<&str>) -> Value {
    let mut frame = json!({ "type": "browser:navigate", "topicId": topic_id, "contextId": context_id, "url": url });
    if let Some(shown_in) = host_topic_id {
        frame["hostTopicId"] = shown_in.into();
    }
    frame
}

/// Waits for a pane to attach to the context, or gives up at the deadline.
pub async fn wait_for_attached_pane(host: &impl BrowserHost, context_id: &str, budget: Duration) -> bool {
    let deadline = Instant::now() + budget;
    loop {
        if host.pane_attached(context_id) {
            return true;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return false;
        }
        tokio::time::sleep(left.min(Duration::from_millis(PANE_POLL_MS))).await;
    }
}

/// The task id prefix a `task-<id8>-…` context carries (for the tab inventory).
pub fn task_id_prefix_of(context_id: &str) -> Option<&str> {
    let head = context_id.get(..5).filter(|h| h.eq_ignore_ascii_case("task-"))?;
    let rest = &context_id[head.len()..];
    let end = rest.find('-')?;
    let id = &rest[..end];
    (!id.is_empty() && id.len() <= 32 && id.chars().all(|c| c.is_ascii_hexdigit())).then_some(id)
}

struct Addressed {
    by_topic: Option<String>,
    by_session: Option<String>,
}

impl Addressed {
    /// The two address forms of a route; `None` when neither matches.
    fn find(path: &str, tail: &str) -> Result<Option<(Self, String)>, Thrown> {
        let by_topic = match_route(path, &format!("/api/topics/:id/browser/{tail}"))?;
        let by_session = match_route(path, &format!("/api/sessions/:sessionKey/browser/{tail}"))?;
        let last = by_topic.as_ref().or(by_session.as_ref()).and_then(|p| p.get(1)).cloned().unwrap_or_default();
        let first = |p: Option<Vec<String>>| p.and_then(|p| p.into_iter().next());
        Ok((by_topic.is_some() || by_session.is_some()).then(|| (Addressed { by_topic: first(by_topic), by_session: first(by_session) }, last)))
    }

    /// Bun decodes the session key a second time after `matchRoute`.
    fn session_key(&self) -> Result<Option<String>, Thrown> {
        self.by_session.as_deref().map(decode_uri_component).transpose()
    }

    fn topic(&self, host: &impl BrowserHost) -> Result<Option<Value>, Thrown> {
        Ok(match (&self.by_topic, self.session_key()?) {
            (Some(id), _) => host.topic_by_id(id),
            (None, Some(key)) => host.topic_by_session_key(&key),
            (None, None) => None,
        })
    }

    /// The context of the caller: a chat topic's own, or a terminal tab's `term-<id>`.
    fn context(&self, host: &impl BrowserHost) -> Result<Option<(String, Option<Value>)>, Thrown> {
        if let Some(id) = &self.by_topic {
            return Ok(host.topic_by_id(id).map(|t| (host.context_id_for_topic(&t), Some(t))));
        }
        let Some(key) = self.session_key()? else { return Ok(None) };
        if let Some(topic) = host.topic_by_session_key(&key) {
            return Ok(Some((host.context_id_for_topic(&topic), Some(topic))));
        }
        Ok(host.terminal_session(&key).map(|t| (format!("term-{}", t.id), None)))
    }
}

fn done(status: u16, body: Value) -> Result<Option<RouteAnswer>, Thrown> {
    Ok(Some(RouteAnswer { status, body }))
}

fn fail(status: u16, message: &str) -> Result<Option<RouteAnswer>, Thrown> {
    done(status, json!({ "error": message }))
}

const NO_SERVICE: &str = "Browser service is not enabled in this build";

/// `req.json()`, `null` when the body is not JSON.
fn read_json(request: &Request) -> Value {
    serde_json::from_slice(&request.body).unwrap_or(Value::Null)
}

fn filled(value: &Value) -> Option<String> {
    value.as_str().filter(|v| !v.is_empty()).map(str::to_string)
}

/// The chat whose window takes an agent's page: a sub-agent's is its parent's.
pub fn filing_chat_of(host: &impl BrowserHost, topic: &Value) -> String {
    let parent = if truthy(&topic["subagentOf"]) { host.browser_host_topic_of(topic) } else { None };
    parent.unwrap_or_else(|| id_of(topic))
}

/// The id of a topic as a text.
fn id_of(topic: &Value) -> String {
    topic["id"].as_str().unwrap_or_default().to_string()
}

impl BrowserBridge {
    fn task_context(&self, host: &impl BrowserHost, topic: &Value, name: Option<&str>) -> Option<(String, String)> {
        if self.task_browser_disabled {
            return None;
        }
        let task = host.task_for_topic(&id_of(topic))?;
        let context = host.task_tab_context_id(&task, &id_of(topic), name);
        Some((task, context))
    }

    async fn open(&self, host: &impl BrowserHost, request: OpenPaneRequest) -> Result<Option<RouteAnswer>, Thrown> {
        let context_id = request.context_id.clone();
        let outcome = host.open_pane(request).await?;
        let status = outcome.answer.status;
        if status >= 500 {
            // A thrown navigation is logged from the thrown value, not from the body.
            let reason = outcome.thrown.unwrap_or_else(|| outcome.answer.body["error"].as_str().unwrap_or_default().to_string());
            host.warn("browser_open", &context_id, status, &reason);
        }
        Ok(Some(outcome.answer))
    }

    /// `None` when no route of this module matches. `Thrown` is Bun's uncaught error.
    pub async fn handle(&self, request: &Request, host: &impl BrowserHost) -> Result<Option<RouteAnswer>, Thrown> {
        let (path, post) = (request.path.as_str(), request.method == "POST");
        // The coordinator never controls a browser: the whole namespace is gated first.
        let guarded = |prefix: &str| -> Option<&str> {
            let rest = path.strip_prefix(prefix)?;
            let (segment, tail) = rest.split_once('/')?;
            (!segment.is_empty() && (tail == "browser" || tail.starts_with("browser/"))).then_some(segment)
        };
        let forbidden = || done(403, json!({ "error": "the global coordinator cannot control browser contexts", "code": "orchestrator_topic_invariant" }));
        if let Some(segment) = guarded("/api/sessions/") {
            let Ok(key) = decode_uri_component(segment) else { return fail(400, "invalid session key") };
            if host.is_orchestrator_session(&key) {
                return forbidden();
            }
        }
        if let Some(segment) = guarded("/api/topics/") {
            let Ok(id) = decode_uri_component(segment) else { return fail(400, "invalid topic id") };
            if host.is_orchestrator_topic(&id) {
                return forbidden();
            }
        }

        if let Some((at, _)) = Addressed::find(path, "open-pane")?.filter(|_| post) {
            return self.open_pane_route(&at, request, host).await;
        }

        if let Some((at, _)) = Addressed::find(path, "close-pane")?.filter(|_| post) {
            let body = read_json(request);
            let mut context = filled(&body["contextId"]);
            let topic = at.topic(host)?;
            if context.is_none() {
                context = match &topic {
                    Some(topic) => Some(host.context_id_for_topic(topic)),
                    None => match at.session_key()? {
                        Some(key) => host.terminal_session(&key).map(|t| format!("term-{}", t.id)),
                        None => None,
                    },
                };
            }
            let Some(context) = context.filter(|c| !c.is_empty()) else { return fail(404, "No browser context resolvable for this session (pass contextId)") };
            let mut frame = json!({ "type": "browser:close-pane", "contextId": context, "closeSheet": true });
            if let Some(topic) = &topic {
                frame["hostTopicId"] = filing_chat_of(host, topic).into();
            }
            host.broadcast(frame);
            if host.has_service() {
                // No headless context is a native-only pane.
                let _ = host.destroy_context(&context).await;
            }
            return done(200, json!({ "ok": true, "contextId": context }));
        }

        if let Some((at, _)) = Addressed::find(path, "import-chrome")?.filter(|_| post) {
            // The person's real cookies: our credential is required.
            if !host.token_ok(request) {
                return fail(401, "unauthorized");
            }
            if !host.has_service() {
                return fail(503, NO_SERVICE);
            }
            let Some((context, _)) = at.context(host)? else { return fail(404, "No browser pane bound to this session (open a browser pane first)") };
            let body = read_json(request);
            let domains: Vec<Value> = body["domains"].as_array().into_iter().flatten().map(|d| Value::from(js_string(d))).collect();
            let mut args = Map::new();
            args.insert("domains".into(), domains.into());
            if let Some(profile) = body["profile"].as_str() {
                args.insert("profile".into(), profile.into());
            }
            args.insert("dry_run".into(), truthy(&body["dry_run"]).into());
            if let Some(browser) = body["browser"].as_str() {
                args.insert("browser".into(), browser.into());
            }
            return self.dispatched(host, "browser_import_chrome", &context, Value::Object(args)).await.map(|(answer, _)| Some(answer));
        }

        if let Some((at, endpoint)) = Addressed::find(path, ":tool")?.filter(|_| post) {
            if let Some(tool) = host.bridged_tool(&endpoint) {
                return self.tool_route(&at, &tool, request, host).await;
            }
        }

        if let Some((at, _)) = Addressed::find(path, "list-tabs")?.filter(|_| post) {
            if !host.token_ok(request) {
                return fail(401, "unauthorized");
            }
            if !host.has_service() {
                return fail(503, NO_SERVICE);
            }
            let own = at.context(host)?.map(|(context, _)| context);
            return match host.list_tabs(own.as_deref()).await {
                Ok(tabs) => done(200, json!({ "tabs": tabs })),
                Err(error) => {
                    host.warn("browser_list_tabs", own.as_deref().unwrap_or("-"), 500, &error);
                    fail(500, &error)
                }
            };
        }

        if let Some((at, _)) = Addressed::find(path, "focus-pane")?.filter(|_| post) {
            if !host.token_ok(request) {
                return fail(401, "unauthorized");
            }
            if !host.has_service() {
                return fail(503, NO_SERVICE);
            }
            let body = read_json(request);
            let context = match filled(&body["contextId"]) {
                Some(chosen) => {
                    let live = host.live_context_ids();
                    if !live.contains(&chosen) {
                        return unknown_context(&chosen, &live);
                    }
                    chosen
                }
                None => match at.context(host)? {
                    Some((context, _)) => context,
                    None => return fail(404, "No browser pane bound to this session (pass contextId from browser_list_tabs)"),
                },
            };
            let mounted = host.focus_pane(&context).await?;
            if body["loginRequest"] == Value::Bool(true) {
                host.announce_login_request(&context, body["detached"] == Value::Bool(true), at.by_topic.as_deref(), at.by_session.as_deref())?;
            }
            return done(200, json!({ "ok": true, "contextId": context, "mounted": mounted }));
        }

        // The last route of the module, behind the port.
        host.login_done(request).await
    }

    async fn open_pane_route(&self, at: &Addressed, request: &Request, host: &impl BrowserHost) -> Result<Option<RouteAnswer>, Thrown> {
        if !host.has_service() {
            return fail(503, NO_SERVICE);
        }
        let topic = at.topic(host)?;
        // A terminal's open: the pane goes next to the terminal.
        if topic.is_none() {
            if let Some(terminal) = match at.session_key()? { Some(key) => host.terminal_session(&key), None => None } {
                let body = read_json(request);
                let Some(url) = filled(&body["url"]) else { return fail(400, "url (string) is required") };
                // Refused before the pane is announced.
                let url = match host.resolve_agent_url(&url) {
                    Ok(url) => url,
                    Err(error) => return fail(400, &error),
                };
                let context_id = format!("term-{}", terminal.id);
                return self
                    .open(host, OpenPaneRequest {
                        announce: Announce::NearPane { terminal_id: terminal.id, context_id: context_id.clone() },
                        context_id,
                        url,
                        title: Some(String::new()),
                        project_path: Some(terminal.cwd).filter(|c| !c.is_empty()).map(Value::from),
                        surface: Some("terminal"),
                        force_open: None,
                        navigation_fatal: None,
                        host_topic_id: None,
                        keep_page: false,
                    })
                    .await;
            }
        }
        let Some(mut topic) = topic else { return fail(404, "Topic not found") };
        let body = read_json(request);
        let Some(requested) = filled(&body["url"]) else { return fail(400, "url (string) is required") };
        // A local file becomes the reference that serves it BEFORE the announcement.
        let url = match host.resolve_agent_url(&requested) {
            Ok(url) => url,
            Err(error) => return fail(400, &error),
        };
        let raw_name = body["name"].as_str().map(js_trim).unwrap_or_default();
        let tab_name = if host.slug_tab_name(raw_name).is_empty() { "" } else { raw_name };
        let topic_id = id_of(&topic);
        let project_path = Some(topic["projectPath"].clone()).filter(|p| !p.is_null());

        if let Some((task_id, context_id)) = self.task_context(host, &topic, Some(tab_name)) {
            let mut state = Map::new();
            state.insert("url".into(), url.clone().into());
            state.insert("contextId".into(), context_id.clone().into());
            state.insert("lastActiveAt".into(), host.now_ms().into());
            if let Some(viewport) = topic["browserState"].get("viewport") {
                state.insert("viewport".into(), viewport.clone());
            }
            topic["browserState"] = Value::Object(state);
            host.save_topic(&topic)?;
            host.mark_navigated(&topic_id);
            return self
                .open(host, OpenPaneRequest {
                    announce: Announce::TaskTab { task_id, context_id: context_id.clone(), title: tab_name.into() },
                    context_id,
                    url,
                    title: Some(tab_name.into()),
                    project_path,
                    surface: Some("card"),
                    force_open: Some(false),
                    navigation_fatal: Some(false),
                    host_topic_id: None,
                    keep_page: false,
                })
                .await;
        }

        let context_id = host.context_id_for_topic(&topic);
        host.mark_navigated(&topic_id);
        // The context stays the child's; only where it is shown moves.
        let host_topic_id = host.browser_host_topic_of(&topic).filter(|h| !h.is_empty() && *h != topic_id);
        let agent_owned = host.is_agent_owned(&topic);
        let shown_in = host_topic_id.clone().filter(|_| !agent_owned);
        self.open(host, OpenPaneRequest {
            announce: if agent_owned { Announce::FileSheet { context_id: context_id.clone(), topic: topic.clone() } } else { Announce::Navigate { topic_id, context_id: context_id.clone(), host_topic_id } },
            context_id,
            url,
            title: None,
            project_path,
            surface: agent_owned.then_some("agent"),
            force_open: agent_owned.then_some(false),
            navigation_fatal: None,
            host_topic_id: shown_in,
            keep_page: false,
        })
        .await
    }

    /// Runs a tool on a context; the answer, and the result when it succeeded.
    async fn dispatched(&self, host: &impl BrowserHost, tool: &str, context: &str, args: Value) -> Result<(RouteAnswer, Option<Value>), Thrown> {
        Ok(match host.dispatch_tool(tool, args, context).await {
            Ok(result) if truthy(&result["error"]) => {
                host.warn(tool, context, 502, &js_string(&result["error"]));
                (RouteAnswer { status: 502, body: json!({ "error": result["error"] }) }, None)
            }
            Ok(result) => (RouteAnswer { status: 200, body: result.clone() }, Some(result)),
            Err(error) => {
                host.warn(tool, context, 500, &error);
                (RouteAnswer { status: 500, body: json!({ "error": error }) }, None)
            }
        })
    }

    async fn tool_route(&self, at: &Addressed, tool: &str, request: &Request, host: &impl BrowserHost) -> Result<Option<RouteAnswer>, Thrown> {
        if !host.token_ok(request) {
            return fail(401, "unauthorized");
        }
        if !host.has_service() {
            return fail(503, NO_SERVICE);
        }
        let mut body = read_json(request);
        if body.is_null() {
            body = json!({});
        }
        let chosen = filled(&body["contextId"]);
        if let Some(fields) = body.as_object_mut() {
            fields.shift_remove("contextId");
        }
        let context = match chosen {
            Some(chosen) => {
                // An unknown id would otherwise create a phantom headless context.
                let live = host.live_context_ids();
                if !live.contains(&chosen) && !host.native_pane(&chosen) {
                    return unknown_context(&chosen, &live);
                }
                chosen
            }
            None => {
                let Some((context, topic)) = at.context(host)? else { return fail(404, "No browser pane bound to this session (open a browser pane first, or pass contextId from browser_list_tabs)") };
                // A page op with no pane would drive a headless phantom: mount it first.
                if let Some(topic) = topic {
                    self.auto_open(host, tool, &topic, &context).await?;
                }
                context
            }
        };
        let (answer, result) = self.dispatched(host, tool, &context, body.clone()).await?;
        // A login saved on a task's tab is bound to it, under the handle the tool really wrote.
        if let Some(result) = result {
            if tool == "browser_save_state" {
                if let Some(handle) = filled(&result["handle"]).or_else(|| filled(&body["handle"])) {
                    host.attach_login_handle(&context, &handle);
                }
            }
        }
        Ok(Some(answer))
    }

    async fn auto_open(&self, host: &impl BrowserHost, tool: &str, topic: &Value, context: &str) -> Result<(), Thrown> {
        let shown_in = host.browser_host_topic_of(topic).filter(|h| !h.is_empty() && *h != id_of(topic));
        let is_task = self.task_context(host, topic, None).is_some();
        let announce = Announce::Navigate { topic_id: id_of(topic), context_id: context.to_string(), host_topic_id: shown_in };
        let last = self.auto_open_attempts.lock().unwrap_or_else(|p| p.into_inner()).get(context).copied();
        if let Some(attempted) = host.auto_open_for_page_op(tool, topic, context, is_task, last, announce).await? {
            self.auto_open_attempts.lock().unwrap_or_else(|p| p.into_inner()).insert(context.to_string(), attempted);
        }
        Ok(())
    }
}

fn unknown_context(chosen: &str, live: &[String]) -> Result<Option<RouteAnswer>, Thrown> {
    let listed = live.join(", ");
    let listed = if listed.is_empty() { "(none)" } else { &listed };
    fail(404, &format!("unknown contextId '{chosen}'. Live tabs: {listed}. Call browser_list_tabs for the current list."))
}

/// `String(value)`.
fn js_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|i| if i.is_null() { String::new() } else { js_string(i) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        other => topics_server_core::js::stringify(other),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_task_context_names_its_task() {
        assert_eq!(task_id_prefix_of("task-0a1B2c3d-n-shot"), Some("0a1B2c3d"));
        assert_eq!(task_id_prefix_of("TASK-ff-a1"), Some("ff"));
        assert_eq!(task_id_prefix_of("task-zz-a1"), None);
        assert_eq!(task_id_prefix_of("term-1"), None);
        assert_eq!(task_id_prefix_of("é"), None);
    }
}
