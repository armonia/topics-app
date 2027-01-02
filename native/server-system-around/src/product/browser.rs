//! The browser pane flows: where a pane landed (`lib/pane-nav-outcome.ts`),
//! the opening sequence (`routes/browser-open-pane-flow.ts`), auto-open on a
//! page op (`routes/browser-auto-open.ts`), focus
//! (`routes/browser-bridge-focus.ts`), login requests
//! (`routes/browser-login-request.ts`) and the tab resolver's sources
//! (`lib/tab-resolver-deps.ts`).

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;

use serde_json::{json, Map, Value};

use super::js;
use super::ports::{LoginHost, PaneHost};
use super::text::{bridge_error_text, Reason};

// ---- lib/pane-nav-outcome.ts ----

/// The URL to announce and record, given what was asked and where the view is.
pub fn settled_url(requested: &str, reached: &str) -> String {
    if reached.is_empty() {
        return requested.to_string();
    }
    if !requested.starts_with('/') {
        return reached.to_string();
    }
    let same = url::Url::parse(reached).ok().is_some_and(|u| {
        let search = u.query().filter(|q| !q.is_empty()).map(|q| format!("?{q}")).unwrap_or_default();
        format!("{}{search}", u.path()) == requested
    });
    if same { requested } else { reached }.to_string()
}

fn is_blank(url: &str) -> bool {
    matches!(js::trim(url).to_lowercase().as_str(), "" | "about:blank" | "about:srcdoc" | "about:newtab")
}

/// The failure sentence when the pane never left the blank page.
pub fn blank_pane_failure(requested: &str, reached: &str) -> Option<String> {
    if is_blank(requested) || !is_blank(reached) {
        return None;
    }
    let on = if reached.is_empty() { "about:blank" } else { reached };
    Some(format!(
        "the pane is still on {on}: \"{requested}\" never loaded. Nothing was shown to the user. A local file must be served over /api/media (the file:// scheme cannot be rendered here), and a local port must be listening."
    ))
}

// ---- routes/browser-open-pane-flow.ts ----

/// Who is on the other end of the call, when it is not a plain chat.
pub fn surface_note(surface: &str) -> Option<&'static str> {
    match surface {
        "agent" => Some("Nobody is looking at this page: it is filed, minimized, in the window of a chat. To show the person what you opened, return its file path to whoever launched you so it reaches them in a message."),
        "card" => Some("This is a card session: the pane is a tab of the task, not a message. To show the reviewer a file or a screenshot, attach it (update_task preview_image, comment_task media)."),
        "terminal" => Some("This is a terminal session: there is no message to carry the image, only the pane next to the terminal."),
        _ => None,
    }
}

const SHOWN_FILE_EXT: [&str; 10] = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".mp4", ".webm", ".mov", ".pdf"];

#[derive(Debug, Clone, Default)]
pub struct OpenPaneOptions {
    pub context_id: String,
    pub url: String,
    pub title: Option<String>,
    pub project_path: Option<String>,
    /// `browser:force-open` when no pane attaches; `Some(false)` turns it off.
    pub force_open: Option<bool>,
    /// `Some(false)`: a failed navigation is a warning, not an error.
    pub navigation_fatal: Option<bool>,
    pub surface: Option<String>,
    /// The page is only wanted shown: one already on the URL is not loaded again,
    /// with the form being filled still in it, and no photo of it is taken.
    pub keep_page: bool,
}

#[derive(Debug, PartialEq)]
pub struct Answer {
    pub status: u16,
    pub body: Value,
    /// What the navigation threw, for the route to log.
    pub thrown: Option<Reason>,
}

fn answer(status: u16, body: Value) -> Answer {
    Answer { status, body, thrown: None }
}

/// `path.extname` of the last segment.
fn extension(path: &str) -> String {
    let name = path.trim_end_matches('/').rsplit('/').next().unwrap_or("");
    match name.rfind('.') {
        Some(at) if at > 0 && name != ".." => name[at..].to_lowercase(),
        _ => String::new(),
    }
}

/// The served file itself, else one photo of the page copied where nobody prunes.
async fn shown_media<H: PaneHost>(host: &H, url: &str, context_id: &str, topics_home: &Path, now_ms: i64) -> Option<String> {
    if host.is_media_ref(url) {
        let prefix = host.media_ref_prefix();
        let path = js::decode_uri_component(url.get(prefix.len()..).unwrap_or(""))?;
        if SHOWN_FILE_EXT.contains(&extension(&path).as_str()) {
            return Some(path);
        }
    }
    let shot = host.dispatch("browser_screenshot", json!({}), context_id).await.ok()?;
    let path = shot.get("path")?.as_str()?;
    if shot.get("error").is_some_and(js::truthy) {
        return None;
    }
    let dir = topics_home.join("media").join("browser").join("opened");
    let kept = dir.join(format!("{now_ms}-{}", Path::new(path).file_name()?.to_str()?));
    let (from, to) = (path.to_string(), kept.clone());
    tokio::task::spawn_blocking(move || std::fs::create_dir_all(&dir).and_then(|_| std::fs::copy(from, to)))
        .await
        .ok()?
        .ok()?;
    kept.to_str().map(str::to_string)
}

/// Announce, wait for a pane, navigate, check where the view landed, force one
/// open if nobody attached.
pub async fn open_pane_flow<H: PaneHost>(
    host: &H,
    options: &OpenPaneOptions,
    pane_wait_ms: u64,
    topics_home: &Path,
    now_ms: i64,
) -> Answer {
    let (context_id, url) = (options.context_id.as_str(), options.url.as_str());
    let fatal = options.navigation_fatal != Some(false);
    host.announce(url);
    let attached = host.wait_for_attached_pane(context_id, pane_wait_ms).await;
    let mut resolved = url.to_string();
    let mut page_title = String::new();
    let mut nav_error = String::new();
    let stays = options.keep_page && host.live_url(context_id).as_deref() == Some(url);
    let navigated = if stays { None } else { Some(host.dispatch("browser_open", json!({ "url": url }), context_id).await) };
    match navigated {
        None => {}
        Some(Ok(result)) => {
            if let Some(error) = result.get("error").filter(|e| js::truthy(e)) {
                if fatal {
                    return answer(502, json!({ "error": error }));
                }
                nav_error = js::string(error);
            }
            if let Some(reached) = result.get("url").and_then(Value::as_str).filter(|u| !u.is_empty()) {
                resolved = settled_url(url, reached);
            }
            page_title = result.get("title").and_then(Value::as_str).unwrap_or("").to_string();
        }
        Some(Err(reason)) => {
            let message = bridge_error_text(&reason);
            if fatal {
                return Answer { status: 500, body: json!({ "error": message }), thrown: Some(reason) };
            }
            nav_error = message;
        }
    }
    let blank = if nav_error.is_empty() { blank_pane_failure(url, &resolved) } else { None };
    if let Some(blank) = blank {
        if fatal {
            return answer(502, json!({ "error": blank }));
        }
        nav_error = blank;
        resolved = url.to_string();
    }
    if resolved != url {
        host.announce(&resolved);
    }
    let visible = if !nav_error.is_empty() {
        false
    } else if attached {
        true
    } else if options.force_open == Some(false) {
        false
    } else {
        host.broadcast(json!({ "type": "browser:force-open", "contextId": context_id, "url": resolved }));
        host.wait_for_attached_pane(context_id, pane_wait_ms).await
    };
    // No photo for a page nobody asked to open again: it is kept for good.
    let media = if nav_error.is_empty() && !stays { shown_media(host, url, context_id, topics_home, now_ms).await } else { None };
    let port_warning = host.port_ownership_warning(&resolved, options.project_path.as_deref()).await;
    let navigation = if nav_error.is_empty() { String::new() } else { format!("navigation failed: {nav_error}") };
    let warning = [navigation, port_warning.unwrap_or_default()].into_iter().filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    let mut body = Map::new();
    body.insert("url".into(), resolved.into());
    body.insert("title".into(), options.title.clone().unwrap_or(page_title).into());
    body.insert("visible".into(), visible.into());
    body.insert("contextId".into(), context_id.into());
    if let Some(media) = media.filter(|m| !m.is_empty()) {
        body.insert("media".into(), media.into());
    }
    if let Some(surface) = options.surface.as_deref() {
        if let Some(note) = surface_note(surface) {
            body.insert("note".into(), note.into());
        }
    }
    if !warning.is_empty() {
        body.insert("warning".into(), warning.into());
    }
    answer(200, Value::Object(body))
}

// ---- routes/browser-auto-open.ts ----

pub const AUTO_OPEN_RETRY_MS: i64 = 60_000;

#[derive(Default)]
pub struct AutoOpenAttempts(Mutex<HashMap<String, i64>>);

pub struct AutoOpenOp<'a> {
    pub tool_name: &'a str,
    /// The topic as JSON; `None` when the caller is not a chat topic.
    pub topic: Option<&'a Value>,
    pub context_id: &'a str,
    pub has_override: bool,
}

/// Mounts the topic's mini browser before a page op lands on an invisible
/// context. Never fails the op.
pub async fn maybe_open_pane_for_page_op<H: PaneHost>(
    host: &H,
    attempts: &AutoOpenAttempts,
    op: AutoOpenOp<'_>,
    pane_wait_ms: u64,
    topics_home: &Path,
    now_ms: i64,
) {
    let Some(topic) = op.topic else { return };
    if op.has_override
        || host.is_task_topic(topic)
        || host.is_agent_owned(topic)
        || op.context_id.starts_with("term-")
        || op.tool_name == "browser_status"
        || host.pane_attached_to(op.context_id)
    {
        return;
    }
    let live = host.live_url(op.context_id).filter(|u| !u.is_empty() && u != "about:blank");
    let persisted = topic.get("browserState").and_then(|s| s.get("url")).and_then(Value::as_str);
    let Some(url) = live.or_else(|| persisted.map(str::to_string)).filter(|u| !u.is_empty()) else { return };
    {
        let mut last = attempts.0.lock().unwrap_or_else(|e| e.into_inner());
        if last.get(op.context_id).is_some_and(|at| now_ms - at < AUTO_OPEN_RETRY_MS) {
            return;
        }
        last.insert(op.context_id.to_string(), now_ms);
    }
    host.mark_navigated(topic.get("id").and_then(Value::as_str).unwrap_or(""));
    let options = OpenPaneOptions {
        context_id: op.context_id.to_string(),
        url,
        project_path: topic.get("projectPath").and_then(Value::as_str).map(str::to_string),
        keep_page: true,
        ..Default::default()
    };
    open_pane_flow(host, &options, pane_wait_ms, topics_home, now_ms).await;
}

// ---- routes/browser-bridge-focus.ts ----

/// Returns whether a pane ended up mounted for the context.
pub async fn focus_pane<H: PaneHost>(host: &H, context_id: &str, pane_wait_ms: u64) -> bool {
    host.broadcast(json!({ "type": "browser:focus-pane", "contextId": context_id }));
    if host.wait_for_attached_pane(context_id, pane_wait_ms).await {
        return true;
    }
    let url = host.live_url(context_id).unwrap_or_default();
    host.broadcast(json!({ "type": "browser:force-open", "contextId": context_id, "url": url }));
    host.wait_for_attached_pane(context_id, pane_wait_ms).await
}

// ---- routes/browser-login-request.ts ----

pub const DETACHED_LOGIN_TTL_MS: i64 = 31 * 60_000;

/// Topics that already have a login popped out into its own window.
#[derive(Default)]
pub struct DetachedLogins(HashMap<String, (HashSet<String>, i64)>);

impl DetachedLogins {
    fn live(&mut self, topic: &str, now_ms: i64) -> Option<&mut (HashSet<String>, i64)> {
        if self.0.get(topic).is_some_and(|(_, at)| now_ms - at > DETACHED_LOGIN_TTL_MS) {
            self.0.remove(topic);
        }
        self.0.get_mut(topic)
    }
}

#[derive(Debug, Clone, Default)]
pub struct LoginTarget {
    pub topic_id: Option<String>,
    pub session_key: Option<String>,
}

/// `Err` is the `URIError` of a corrupt session key.
fn resolve_topic(host: &mut impl LoginHost, target: &LoginTarget) -> Result<Option<String>, ()> {
    if let Some(id) = &target.topic_id {
        return Ok(Some(id.clone()));
    }
    match target.session_key.as_deref().filter(|k| !k.is_empty()) {
        Some(key) => Ok(host.topic_id_by_session_key(&js::decode_uri_component(key).ok_or(())?)),
        None => Ok(None),
    }
}

/// A login wall: focus, optionally detached, one window per topic, and a notice.
#[allow(clippy::result_unit_err)]
pub fn announce_login_request(
    logins: &mut DetachedLogins,
    host: &mut impl LoginHost,
    context_id: &str,
    url: &str,
    detached: bool,
    target: &LoginTarget,
    now_ms: i64,
) -> Result<(), ()> {
    let topic = resolve_topic(host, target)?.filter(|t| !t.is_empty());
    let open = topic.as_deref().and_then(|t| logins.live(t, now_ms));
    let is_open = open.is_some();
    if let Some((contexts, at)) = open {
        contexts.insert(context_id.to_string());
        *at = now_ms;
    }
    let detached = detached && !is_open;
    let mut message = json!({ "type": "browser:login-request", "contextId": context_id, "url": url, "detached": detached });
    if let Some(topic) = &topic {
        if detached {
            logins.0.insert(topic.clone(), (HashSet::from([context_id.to_string()]), now_ms));
        }
        message["topicId"] = topic.clone().into();
    }
    host.broadcast(message);
    host.record_login_notice(context_id, url, topic.as_deref());
    Ok(())
}

/// The wait on a login ended; a detached one is brought back.
#[allow(clippy::result_unit_err)]
pub fn announce_login_done(
    logins: &mut DetachedLogins,
    host: &mut impl LoginHost,
    context_id: &str,
    reason: &str,
    target: &LoginTarget,
    now_ms: i64,
) -> Result<bool, ()> {
    let Some(topic) = resolve_topic(host, target)?.filter(|t| !t.is_empty()) else { return Ok(false) };
    if !logins.live(&topic, now_ms).is_some_and(|(contexts, _)| contexts.contains(context_id)) {
        return Ok(false);
    }
    logins.0.remove(&topic);
    host.broadcast(json!({ "type": "browser:login-done", "contextId": context_id, "topicId": topic, "reason": reason }));
    Ok(true)
}

/// `POST /api/{topics/:id,sessions/:sessionKey}/browser/login-done`: `None`
/// when the path is not this route, `Some(Err)` is a 500.
pub fn route_login_done(
    logins: &mut DetachedLogins,
    host: &mut impl LoginHost,
    pathname: &str,
    method: &str,
    token_ok: bool,
    body: &Value,
    now_ms: i64,
) -> Option<Result<(u16, Value), ()>> {
    let parts: Vec<&str> = pathname.split('/').collect();
    let &["", "api", kind @ ("topics" | "sessions"), raw, "browser", "login-done"] = parts.as_slice() else { return None };
    let Some(param) = js::decode_uri_component(raw) else { return Some(Err(())) };
    if method != "POST" {
        return None;
    }
    if !token_ok {
        return Some(Ok((401, json!({ "error": "unauthorized" }))));
    }
    let Some(context_id) = body.get("contextId").and_then(Value::as_str).filter(|c| !c.is_empty()) else {
        return Some(Ok((400, json!({ "error": "'contextId' (string) is required" }))));
    };
    let reason = if body.get("reason").is_some_and(|r| r == "timeout") { "timeout" } else { "logged_in" };
    let target = if kind == "topics" {
        LoginTarget { topic_id: Some(param), session_key: None }
    } else {
        LoginTarget { topic_id: None, session_key: Some(param) }
    };
    Some(announce_login_done(logins, host, context_id, reason, &target, now_ms).map(|reattach| (200, json!({ "ok": true, "reattach": reattach }))))
}

// ---- lib/tab-resolver-deps.ts ----

/// The live browser contexts as the permalink resolver lists them. `None` for
/// the service means "not known", not "no browser alive".
pub fn listed_browser_contexts(contexts: Option<&[Value]>) -> Option<Vec<Value>> {
    contexts.map(|list| {
        list.iter()
            .map(|c| {
                let mut out = Map::new();
                for key in ["id", "url", "title"] {
                    if let Some(v) = c.get(key) {
                        out.insert(key.into(), v.clone());
                    }
                }
                Value::Object(out)
            })
            .collect()
    })
}
