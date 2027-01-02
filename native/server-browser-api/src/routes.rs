//! `server/routes/browser.ts`, in its order.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Map, Value};
use chrono::{DateTime, Local, Utc};

use crate::engine::{Resource, ShotOptions};
use crate::local_file::decode_component;
use crate::{loopback, tools, Deps, FramingProbe, Reply, Request};

use crate::Database;

/// The recorder a native pane injects, the same file Bun embeds.
const RRWEB: &str = include_str!("../../../runtime/assets/rrweb.min.js");
static SOURCE_MAP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)\n//# sourceMappingURL=.*$").expect("a constant pattern"));
/// Pane ids in the pane store, and the context field of task tabs.
static CONTEXT_IDS: LazyLock<[Regex; 2]> = LazyLock::new(|| {
    [r#""browser:((?:[^"\\]|\\.)+)""#, r#""contextId"\s*:\s*"((?:[^"\\]|\\.)+)""#].map(|p| Regex::new(p).expect("a constant pattern"))
});

/// Every context id these blobs name, once, in JS sort order. They need not be valid JSON.
pub fn collect_browser_context_ids<'a>(blobs: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut found = std::collections::HashSet::new();
    for blob in blobs {
        for pattern in CONTEXT_IDS.iter() {
            for captures in pattern.captures_iter(blob) {
                let Some(raw) = captures.get(1) else { continue };
                let value = serde_json::from_str::<String>(&format!("\"{}\"", raw.as_str())).unwrap_or_else(|_| raw.as_str().to_string());
                if !value.is_empty() {
                    found.insert(value);
                }
            }
        }
    }
    let mut ids: Vec<String> = found.into_iter().collect();
    ids.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    ids
}

fn keep_list(db: &Database<'_>) -> Reply {
    let mut outcome: Result<Vec<String>, String> = Err("the database did not answer".into());
    db(&mut |conn| {
        outcome = (|| {
            let mut statement = conn.prepare("SELECT value FROM ui_state")?;
            let rows = statement.query_map([], |row| row.get::<_, Option<String>>(0))?;
            // A row that is not text protects nothing, as an empty one does.
            Ok::<_, rusqlite::Error>(rows.filter_map(|row| row.ok().flatten()).collect())
        })()
        .map_err(|e| e.to_string());
    });
    match outcome {
        Ok(blobs) => Reply::ok(json!({ "contextIds": collect_browser_context_ids(blobs.iter().map(String::as_str)) })),
        Err(error) => Reply::error(500, &error),
    }
}

/// The log line of a navigation error a native pane showed.
fn nav_error_line(pane: &str, host: &str, code: &Value, description: &str, at: f64) -> String {
    let clock = DateTime::from_timestamp_millis(at as i64).map(|t| t.with_timezone(&Local).format("%H:%M").to_string()).unwrap_or_else(|| "??:??".into());
    format!("[BrowserService] native nav error on {pane} → {host} (code {code}) at {clock}: {description}")
}

pub(crate) async fn stateless(req: &Request, probe: &FramingProbe, db: &Database<'_>) -> Option<Reply> {
    let get = req.method == "GET";
    let post = req.method == "POST";
    Some(match req.path.as_str() {
        "/api/browser/recorder.js" if get => Reply::bytes(
            "text/javascript; charset=utf-8",
            Some("private, max-age=3600"),
            SOURCE_MAP.replace(RRWEB, "").into_owned().into_bytes(),
        ),
        "/api/browsers/framable" => {
            if !post {
                return Some(Reply::error(405, "POST required"));
            }
            let content_type = req.content_type.as_deref().and_then(|c| c.split(';').next()).map(|c| c.trim().to_lowercase());
            if content_type.as_deref() != Some("application/json") {
                return Some(Reply::error(415, "application/json required"));
            }
            match req.json()["url"].as_str().filter(|u| !u.is_empty()) {
                Some(url) => Reply::ok(json!({ "framable": probe.probe(url).await })),
                None => Reply::error(400, "url required"),
            }
        }
        "/api/browsers/port-listening" if get => match req.param("url").filter(|u| !u.is_empty()) {
            None => Reply::error(400, "url required"),
            Some(target) => match loopback::loopback_port_of(target) {
                None => Reply::error(400, "not a loopback url"),
                Some(port) => Reply::ok(json!({ "port": port, "listening": loopback::is_port_listening(port).await })),
            },
        },
        "/api/browsers/nav-error-log" if post => {
            let body = req.json();
            let text = |key: &str| body[key].as_str().filter(|v| !v.is_empty());
            let Some(pane) = text("paneId") else { return Some(Reply::error(400, "paneId required")) };
            let Some(host) = text("host") else { return Some(Reply::error(400, "host required")) };
            if !body["code"].is_number() {
                return Some(Reply::error(400, "code required"));
            }
            let at = body["at"].as_f64().unwrap_or_else(|| Utc::now().timestamp_millis() as f64);
            eprintln!("{}", nav_error_line(pane, host, &body["code"], body["description"].as_str().unwrap_or(""), at));
            Reply::ok(json!({ "ok": true }))
        }
        // Only a client that knows the two cleanup levels gets the list; the rest is `GET :id`.
        "/api/browsers/data-store-keep-list" if get && req.param("levels") == Some("2") => keep_list(db),
        _ => return None,
    })
}

/// `!!value` of JS.
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `String(value)`, for what a body can hold.
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|i| if i.is_null() { String::new() } else { js_string(i) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        other => other.to_string(),
    }
}

/// `Number(body?.x)`, `None` where it is not finite.
fn js_number(v: Option<&Value>) -> Option<f64> {
    let n = match v? {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64()?,
        other => {
            let text = js_string(other);
            match text.trim() {
                "" => 0.0,
                t => t.parse().ok()?,
            }
        }
    };
    n.is_finite().then_some(n)
}

/// The parameters of `matchRoute`: the segments after `/api/browsers/:id`.
fn context_route(path: &str) -> Option<(String, &str)> {
    let rest = path.strip_prefix("/api/browsers/")?;
    // `matchRoute` counts the segments: a trailing slash is one more.
    if rest.ends_with('/') {
        return None;
    }
    let (id, tail) = rest.split_once('/').unwrap_or((rest, ""));
    Some((decode_component(id)?, tail))
}

/// `inputPayloadSchema`: known keys in schema order, wrong types refused, the rest dropped.
fn input_payload(body: &Value) -> Option<Value> {
    let body = body.as_object()?;
    fn checked(from: &Map<String, Value>, key: &str, ok: fn(&Value) -> bool, into: &mut Map<String, Value>) -> Option<()> {
        match from.get(key) {
            None => Some(()),
            Some(v) if ok(v) => {
                into.insert(key.into(), v.clone());
                Some(())
            }
            Some(_) => None,
        }
    }
    let mut out = Map::new();
    let number: fn(&Value) -> bool = Value::is_number;
    for key in ["x", "y"] {
        checked(body, key, number, &mut out)?;
    }
    for key in ["text", "key"] {
        checked(body, key, Value::is_string, &mut out)?;
    }
    for key in ["deltaX", "deltaY"] {
        checked(body, key, number, &mut out)?;
    }
    checked(body, "button", |v| matches!(v.as_str(), Some("left" | "right" | "middle")), &mut out)?;
    for key in ["node", "scrollTop", "scrollLeft", "scrollSeq"] {
        checked(body, key, number, &mut out)?;
    }
    checked(body, "scrollFrom", |v| v.as_str().is_some_and(|s| s.encode_utf16().count() <= 64), &mut out)?;
    for key in ["fx", "fy", "target"] {
        checked(body, key, number, &mut out)?;
    }
    if let Some(anchor) = body.get("anchor") {
        let anchor = anchor.as_object()?;
        let mut kept = Map::new();
        for key in ["id", "fx", "fy", "lx", "ly", "rx", "ry"] {
            if matches!(key, "lx" | "ly" | "rx" | "ry") && !anchor.contains_key(key) {
                return None;
            }
            checked(anchor, key, number, &mut kept)?;
        }
        checked(anchor, "main", Value::is_boolean, &mut kept)?;
        out.insert("anchor".into(), Value::Object(kept));
    }
    Some(Value::Object(out))
}

/// The task tab's saved login handle (`findTaskTabOwner`), workspace twins included.
fn login_handle(db: &Database<'_>, context_id: &str) -> Result<Option<String>, String> {
    let wanted = context_id.strip_suffix("_ws").unwrap_or(context_id);
    let mut outcome = Err("the database did not answer".to_string());
    db(&mut |conn| {
        outcome = (|| {
            let mut statement = conn.prepare("SELECT value FROM ui_state WHERE key LIKE 'task-browser-tabs:%' AND value LIKE ?1")?;
            let rows = statement.query_map([format!("%{wanted}%")], |row| row.get::<_, Option<String>>(0))?;
            for value in rows {
                let Some(state) = value?.and_then(|v| serde_json::from_str::<Value>(&v).ok()) else { continue };
                if let Some(tab) = state["tabs"].as_array().and_then(|tabs| tabs.iter().find(|t| t["contextId"] == wanted)) {
                    return Ok(tab["loginHandle"].as_str().filter(|h| !h.is_empty()).map(str::to_string));
                }
            }
            Ok::<_, rusqlite::Error>(None)
        })()
        .map_err(|e| e.to_string());
    });
    outcome
}

async fn login_apply<'a>(deps: &'a Deps<'a>, id: &'a str) -> Reply {
    let nothing = Reply::ok(json!({ "applied": false, "handle": null }));
    if !id.starts_with("task-") {
        return nothing;
    }
    let handle = match login_handle(deps.db, id) {
        Ok(Some(handle)) => handle,
        Ok(None) => return nothing,
        Err(error) => return Reply::error(500, &error),
    };
    // The handle comes from the server's record, never from the client.
    Reply::ok(match tools::load_state_anywhere(deps, id, &handle).await {
        Ok(result) if truthy(&result["error"]) => json!({ "applied": false, "handle": handle, "error": result["error"] }),
        Ok(_) => json!({ "applied": true, "handle": handle }),
        Err(error) => json!({ "applied": false, "handle": handle, "error": error }),
    })
}

/// A resource of a DOM mirror the viewer cannot reach (`dom-resource-rewrite.ts`).
async fn resource<'a>(deps: &'a Deps<'a>, req: &Request) -> Reply {
    let id = req.param("ctx").filter(|v| !v.is_empty());
    let target = req.param("u").filter(|v| !v.is_empty());
    let (Some(id), Some(target)) = (id, target) else { return Reply::error(400, "ctx and an unreachable http(s) u required") };
    if !deps.dom.is_routable(id, target) {
        return Reply::error(400, "ctx and an unreachable http(s) u required");
    }
    if !deps.dom.has_token(id, req.param("token")) {
        return Reply::error(404, "resource not found");
    }
    let answer = |found: Resource, cache: &str| {
        let mut reply = Reply::bytes(&found.content_type, Some(cache), found.body);
        reply.status = found.status;
        reply
    };
    let found = if deps.panes.is_hosting(id) {
        // No Chromium context by design: this server runs on the Mac and reaches what its pane reaches.
        let page = deps.panes.hosted_page(id);
        let referer = page.as_ref().and_then(|p| p["url"].as_str()).filter(|u| u.starts_with("http"));
        crate::http::get_resource(target, referer).await.map(Some)
    } else {
        deps.engine.fetch_resource(id, target).await
    };
    match found {
        Ok(Some(found)) => answer(found, "private, max-age=300"),
        Ok(None) => Reply::error(404, "browser context not open"),
        Err(e) => Reply::error(502, &format!("resource fetch failed: {e}")),
    }
}

/// Body of an agent route; `strict` ones fail on a body that does not parse.
fn agent_body(req: &Request, strict: bool) -> Result<Value, String> {
    match serde_json::from_slice(&req.body) {
        Ok(Value::Null) if strict => Err("null is not an object".into()),
        Ok(body) => Ok(body),
        Err(_) if strict => Err("Failed to parse JSON".into()),
        Err(_) => Ok(json!({})),
    }
}

async fn agent<'a>(deps: &'a Deps<'a>, id: &'a str, tool: &str, req: &Request) -> Option<Reply> {
    let strict = match tool {
        "open" | "act" | "eval" | "point" => true,
        "observe" | "extract" | "screenshot" | "get-text" | "read-screen" | "save-state" | "load-state" => false,
        _ => return None,
    };
    let body = match agent_body(req, strict) {
        Ok(body) => body,
        Err(error) => return Some(Reply::json(500, &json!({ "error": error }))),
    };
    let text = |key: &str| body[key].as_str();
    let num = |key: &str| body[key].as_f64();
    let flag = |key: &str| body[key].as_bool();
    let outcome = match tool {
        "open" => match text("url").filter(|u| !u.is_empty()) {
            Some(url) => tools::open(deps, id, url).await,
            None => return Some(Reply::json(400, &json!({ "error": "browser_open: url (string) is required" }))),
        },
        "observe" => {
            let max = num("max").or_else(|| num("max_elements")).unwrap_or(200.0);
            tools::observe(deps, id, flag("full") == Some(true), max, flag("screenshot") == Some(true)).await
        }
        "act" => {
            let args = tools::Act {
                reference: num("ref").or_else(|| num("element_id")),
                action: text("action"),
                text: text("text"),
                value: text("value"),
                key: text("key"),
                dy: num("dy"),
            };
            tools::act(deps, id, args).await
        }
        "extract" => tools::extract(deps, id, body.get("fields"), body.get("schema")).await,
        "screenshot" => tools::screenshot(deps, id, flag("full_page") == Some(true)).await,
        "point" => match text("description").filter(|d| !d.trim().is_empty()) {
            Some(description) => tools::point(deps, id, description).await,
            None => return Some(Reply::json(400, &json!({ "error": "browser_point: description (non-empty string) is required" }))),
        },
        "read-screen" => tools::read_screen(deps, id, text("question"), flag("full_page") == Some(true)).await,
        "get-text" => tools::get_text(deps, id, num("ref"), num("max")).await,
        "eval" => match text("expression").filter(|e| !e.trim().is_empty()) {
            Some(expression) => tools::eval(deps, id, expression).await,
            None => return Some(Reply::json(400, &json!({ "error": "browser_eval: expression (non-empty string) is required" }))),
        },
        "save-state" => tools::save_state(deps, id, text("handle")).await,
        "load-state" => {
            // `from_jarvis` is the deprecated alias clients may still send.
            let external = flag("from_external").or_else(|| flag("from_jarvis")) == Some(true);
            tools::load_state(deps, id, text("handle"), external).await
        }
        _ => return None,
    };
    Some(match outcome {
        Ok(value) => Reply::ok(value),
        Err(error) => Reply::json(500, &json!({ "error": error })),
    })
}

async fn interact<'a>(deps: &'a Deps<'a>, id: &'a str, body: &Value) -> Reply {
    if !truthy(&body["action"]) {
        return Reply::error(400, "action required");
    }
    let action = js_string(&body["action"]);
    // A hosted context moves with the Mac's pane.
    if deps.panes.is_hosting(id) {
        if matches!(action.as_str(), "navigate" | "back" | "forward" | "reload") {
            let mut frame = json!({ "type": "host_nav", "action": action });
            if action == "navigate" {
                if !truthy(&body["url"]) {
                    return Reply::error(400, "url required");
                }
                frame["url"] = js_string(&body["url"]).into();
            }
            deps.panes.host_command(id, frame);
            return Reply::ok(json!({ "ok": true, "host": true }));
        }
        if matches!(action.as_str(), "click" | "type" | "keypress" | "scroll") {
            let Some(payload) = input_payload(body) else { return Reply::error(400, "invalid input") };
            deps.panes.host_command(id, json!({ "type": "host_input", "action": action, "payload": payload }));
            return Reply::ok(json!({ "ok": true, "host": true }));
        }
    }
    interact_browser(deps, id, body).await.unwrap_or_else(|error| Reply::error(500, &format!("Interact failed: {error}")))
}

async fn interact_browser<'a>(deps: &'a Deps<'a>, id: &'a str, body: &Value) -> Result<Reply, String> {
    let engine = deps.engine;
    let has = |key: &str| truthy(&body[key]);
    let given = |key: &str| !body[key].is_null();
    let done = || Ok(Reply::ok(json!({ "ok": true })));
    let or_zero = |key: &str| if has(key) { body[key].clone() } else { Value::from(0) };
    // A non-string action is none of the cases.
    match body["action"].as_str().unwrap_or("") {
        "navigate" if !has("url") => Ok(Reply::error(400, "url required")),
        "navigate" => {
            // A fresh page is a fresh vision budget.
            deps.vision.reset(id);
            Ok(Reply::ok(engine.navigate(id, &js_string(&body["url"])).await?))
        }
        "click" | "hover" if !given("x") || !given("y") => Ok(Reply::error(400, "x and y required")),
        "click" => {
            engine.click(id, &body["x"], &body["y"], &body["button"], &body["modifiers"]).await?;
            done()
        }
        "type" if !has("text") => Ok(Reply::error(400, "text required")),
        "type" => {
            engine.type_text(id, &body["text"]).await?;
            done()
        }
        "keypress" if !has("key") => Ok(Reply::error(400, "key required")),
        "keypress" => {
            engine.keypress(id, &body["key"]).await?;
            done()
        }
        "scroll" => {
            engine.scroll(id, &or_zero("x"), &or_zero("y"), &or_zero("deltaX"), &or_zero("deltaY")).await?;
            done()
        }
        "hover" => {
            engine.hover(id, &body["x"], &body["y"]).await?;
            done()
        }
        "evaluate" if !has("script") => Ok(Reply::error(400, "script required")),
        "evaluate" => Ok(Reply::ok(json!({ "result": engine.evaluate(id, &body["script"]).await? }))),
        "screenshot" => {
            let png = body["format"] == "png";
            let options = ShotOptions { format: body["format"].as_str().map(str::to_string), quality: body["quality"].as_f64(), full_page: body["fullPage"].as_bool() };
            let bytes = engine.screenshot(id, options).await?;
            Ok(Reply::bytes(if png { "image/png" } else { "image/jpeg" }, Some("no-cache"), bytes))
        }
        "snapshot" => Ok(aria(engine.accessibility_snapshot(id).await?)),
        "click_selector" if !has("selector") => Ok(Reply::error(400, "selector required")),
        "click_selector" => {
            engine.click_selector(id, &body["selector"], &body["button"]).await?;
            done()
        }
        "fill" if !has("selector") || !given("value") => Ok(Reply::error(400, "selector and value required")),
        "fill" => {
            engine.fill_selector(id, &body["selector"], &body["value"]).await?;
            done()
        }
        "save_cookies" => {
            engine.save_cookies(id).await?;
            done()
        }
        "load_cookies" => {
            engine.load_cookies(id).await?;
            done()
        }
        "back" => Ok(Reply::ok(engine.go_back(id).await?)),
        "forward" => Ok(Reply::ok(engine.go_forward(id).await?)),
        "reload" => {
            engine.reload(id).await?;
            done()
        }
        "resize" if !has("width") || !has("height") => Ok(Reply::error(400, "width and height required")),
        "resize" => {
            engine.resize(id, &body["width"], &body["height"]).await?;
            done()
        }
        _ => Ok(Reply::error(400, &format!("Unknown action: {}", js_string(&body["action"])))),
    }
}

fn aria(snap: crate::engine::Ariasnapshot) -> Reply {
    Reply::ok(json!({ "url": snap.url, "title": snap.title, "ariaSnapshot": snap.aria_snapshot }))
}

/// Every route that reads or drives live state. `None`: not ours.
///
/// An engine error on a route Bun leaves unguarded answers 500 with the message.
pub async fn handle_stateful<'a>(deps: &'a Deps<'a>, req: &Request) -> Option<Reply> {
    let engine = deps.engine;
    let method = req.method.as_str();
    let failed = |e: String| Reply::error(500, &e);
    match (method, req.path.as_str()) {
        ("GET", "/api/browser/status") => {
            let contexts = engine.list_contexts();
            return Some(Reply::ok(json!({ "running": engine.is_launched(), "contexts": contexts.len(), "details": contexts })));
        }
        ("GET", "/api/browsers") => return Some(Reply::ok(Value::Array(engine.list_contexts()))),
        ("GET", "/api/browsers/engines") => return Some(Reply::ok(engine.engine_info())),
        ("GET", "/api/browser/resource") => return Some(resource(deps, req).await),
        // Claimed by `stateless`, which is asked first.
        (_, "/api/browsers/framable") | ("POST", "/api/browsers/nav-error-log") => return None,
        ("GET", "/api/browsers/port-listening") => return None,
        _ => {}
    }
    let (id, tail) = context_route(&req.path)?;
    let id = id.as_str();
    Some(match (method, tail) {
        ("GET", "viewers") => Reply::ok(json!({ "count": deps.panes.viewer_count(id) })),
        ("GET", "site-data") => engine.site_data_records(id).await.map(Reply::ok).unwrap_or_else(failed),
        ("POST", "forget-site") => {
            let body = req.json();
            let Some(raw) = body["displayNames"].as_array() else { return Some(Reply::error(400, "displayNames required")) };
            let names: Vec<String> = raw.iter().filter_map(Value::as_str).filter(|n| !n.trim().is_empty()).map(str::to_string).collect();
            match engine.forget_site(id, &names).await {
                Ok(result) => match result.error.filter(|e| !e.is_empty()) {
                    Some(error) => Reply::error(500, &format!("could not remove the site data: {error}")),
                    None => Reply::ok(json!({ "supported": result.supported, "removed": result.removed })),
                },
                Err(e) => failed(e),
            }
        }
        ("POST", "login-state/apply") => login_apply(deps, id).await,
        // Bun leaves out a path that merely contains one of these (an id that starts with them).
        ("GET", "") if ["/snapshot", "/console", "/interact"].iter().any(|word| req.path.contains(word)) => return None,
        ("GET", "") => {
            if deps.panes.is_hosting(id) {
                // Unknown yet is busy, never 404: a viewer reads 404 as "nothing here".
                return Some(deps.panes.hosted_page(id).map(Reply::ok).unwrap_or_else(|| Reply::error(409, "host page not known yet")));
            }
            engine.url_of(id).map(Reply::ok).unwrap_or_else(|| Reply::error(404, "Browser context not found"))
        }
        ("POST", "navigate") => {
            let body = req.json();
            if !truthy(&body["url"]) {
                return Some(Reply::error(400, "url required"));
            }
            engine.navigate(id, &js_string(&body["url"])).await.map(Reply::ok).unwrap_or_else(|e| Reply::error(500, &format!("Navigate failed: {e}")))
        }
        ("POST", agent_tool) if agent_tool.starts_with("agent/") => return agent(deps, id, &agent_tool["agent/".len()..], req).await,
        ("DELETE", "cdp-target") => {
            deps.caches.clear(id);
            deps.vision.reset(id);
            Reply::ok(json!({ "ok": true }))
        }
        ("POST", "inspect" | "describe-element") => {
            let body = req.json();
            let (Some(x), Some(y)) = (js_number(body.get("x")), js_number(body.get("y"))) else { return Some(Reply::error(400, "x and y required")) };
            let (found, what) = if tail == "inspect" {
                (engine.element_at_point(id, x, y).await, "Inspect")
            } else {
                (engine.describe_element_at_point(id, x, y, body["screenshot"] != Value::Bool(false)).await, "Describe")
            };
            match found {
                Ok(Some(info)) => Reply::ok(info),
                Ok(None) => Reply::error(404, "Element not found at point"),
                Err(e) => Reply::error(500, &format!("{what} failed: {e}")),
            }
        }
        ("POST", "interact") => interact(deps, id, &req.json()).await,
        ("GET", "snapshot") => {
            let png = req.param("format") == Some("png");
            let options = ShotOptions { format: Some(if png { "png" } else { "jpeg" }.into()), ..Default::default() };
            match engine.screenshot(id, options).await {
                Ok(bytes) => Reply::bytes(if png { "image/png" } else { "image/jpeg" }, Some("no-cache"), bytes),
                Err(e) => Reply::error(500, &format!("Snapshot failed: {e}")),
            }
        }
        ("GET", "a11y") => match engine.accessibility_snapshot(id).await {
            Ok(snap) => Reply::bytes("text/plain; charset=utf-8", None, format!("URL: {}\nTitle: {}\n\n{}", snap.url, snap.title, snap.aria_snapshot).into_bytes()),
            Err(e) => Reply::error(500, &format!("A11y snapshot failed: {e}")),
        },
        ("GET", "console") => Reply::ok(engine.console_messages(id)),
        ("DELETE", "") => match {
            // Bun's `onDestroy` runs only for a context that was open.
            if engine.url_of(id).is_some() {
                deps.caches.clear(id);
                deps.vision.reset(id);
            }
            engine.destroy_context(id).await
        } {
            Ok(()) => {
                engine.release_engine(id);
                Reply::ok(json!({ "ok": true }))
            }
            Err(e) => failed(e),
        },
        _ => return None,
    })
}

