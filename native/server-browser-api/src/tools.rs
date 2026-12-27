//! The handlers of `server/browser-tools-handler.ts` that the routes call.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{json, Map, Value};

use crate::engine::ShotOptions;
use crate::snapshot::{diff, ref_after_resnapshot, serialize, Snapshot, STALE_REF_MARK};
use crate::{local_file, states, Deps};

pub(crate) type Answer = Result<Value, String>;

const REF_ACTIONS: [&str; 10] = ["click", "dblclick", "triple_click", "hover", "fill", "clear", "type", "select", "check", "uncheck"];
const ACT_ACTIONS: [&str; 13] = ["click", "dblclick", "triple_click", "hover", "fill", "clear", "type", "select", "check", "uncheck", "press", "scroll", "get_text"];
const SHOTS_KEPT: usize = 50;

/// The last snapshot of each context: what `act` and `observe` diff against.
#[derive(Default)]
pub struct ToolCaches {
    previous: Mutex<HashMap<String, Snapshot>>,
}

impl ToolCaches {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, Snapshot>> {
        self.previous.lock().unwrap_or_else(|p| p.into_inner())
    }
    /// The page changed or closed: old refs must not resolve.
    pub fn clear(&self, id: &str) {
        self.lock().remove(id);
    }
    fn get(&self, id: &str) -> Option<Snapshot> {
        self.lock().get(id).cloned()
    }
    fn set(&self, id: &str, snap: Snapshot) {
        self.lock().insert(id.to_string(), snap);
    }
}

/// `withLock`: the overlay says an agent is driving, and stops saying it even on error.
pub(crate) struct Lock<'a>(&'a Deps<'a>, &'a str);

impl<'a> Lock<'a> {
    pub(crate) fn take(deps: &'a Deps<'a>, id: &'a str) -> Self {
        deps.engine.broadcast_agent_active(id, true);
        Self(deps, id)
    }
}

impl Drop for Lock<'_> {
    fn drop(&mut self) {
        self.0.engine.broadcast_agent_active(self.1, false);
    }
}

pub async fn open<'a>(deps: &'a Deps<'a>, id: &'a str, url: &str) -> Answer {
    let allow_all = std::env::var("BROWSER_ALLOW_ALL_SCHEMES").is_ok_and(|v| v == "1");
    let target = local_file::resolve_agent_nav_url(url, "browser_open", false, deps.local_files, allow_all)?;
    let _lock = Lock::take(deps, id);
    let mut result = deps.engine.navigate(id, &target).await?;
    deps.caches.clear(id);
    deps.engine.settle(id).await;
    let mut text = String::new();
    if let Ok(snap) = deps.engine.snapshot(id, 200.0).await {
        text = serialize(&snap);
        deps.caches.set(id, snap);
    }
    if let Some(object) = result.as_object_mut() {
        object.insert("snapshot".into(), text.into());
    }
    Ok(result)
}

pub async fn observe<'a>(deps: &'a Deps<'a>, id: &'a str, full: bool, max: f64, screenshot: bool) -> Answer {
    let _lock = Lock::take(deps, id);
    let next = deps.engine.snapshot(id, max).await?;
    let prev = deps.caches.get(id);
    deps.caches.set(id, next.clone());
    let (text, is_full) = if full {
        (serialize(&next), true)
    } else {
        let d = diff(prev.as_ref(), &next);
        (d.text, d.full)
    };
    let mut result = json!({ "url": next.url, "title": next.title, "count": next.elements.len(), "snapshot": text, "full": is_full });
    if screenshot {
        // Best effort: the snapshot already answered.
        if let Ok(encoded) = deps.engine.annotated_screenshot(id, max).await {
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(encoded) {
                let ext = if bytes.first() == Some(&0x89) { "png" } else { "jpg" };
                if let Ok(path) = write_agent_screenshot(deps, &bytes, id, ext) {
                    result["screenshot_path"] = path.into();
                    result["screenshot_boxes"] = true.into();
                }
            }
        }
    }
    Ok(result)
}

pub struct Act<'a> {
    pub reference: Option<f64>,
    pub action: Option<&'a str>,
    pub text: Option<&'a str>,
    pub value: Option<&'a str>,
    pub key: Option<&'a str>,
    pub dy: Option<f64>,
}

/// A JS number as `JSON.stringify` writes it: no `.0` on a whole one.
pub(crate) fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        Value::from(n as i64)
    } else {
        Value::from(n)
    }
}

fn act_result(action: &str, reference: Option<f64>) -> Map<String, Value> {
    let mut out = Map::new();
    out.insert("ok".into(), true.into());
    out.insert("action".into(), action.into());
    if let Some(reference) = reference {
        out.insert("ref".into(), number(reference));
    }
    out
}

pub async fn act<'a>(deps: &'a Deps<'a>, id: &'a str, args: Act<'_>) -> Answer {
    let reference = args.reference;
    let Some(action) = args.action.filter(|a| ACT_ACTIONS.contains(a)) else {
        return Err(format!("browser_act: 'action' must be one of {}", ACT_ACTIONS.join(", ")));
    };
    if REF_ACTIONS.contains(&action) && reference.is_none() {
        return Err(format!("browser_act: '{action}' requires 'ref' (number) from the latest browser_observe"));
    }
    if (action == "fill" || action == "type") && args.text.is_none() {
        return Err(format!("browser_act {action}: 'text' (string) is required"));
    }
    if action == "select" && args.value.is_none() && args.text.is_none() {
        return Err("browser_act select: 'value' or 'text' (string) is required".into());
    }
    let _lock = Lock::take(deps, id);
    if action == "get_text" {
        let read = deps.engine.get_text(id, reference, None).await?;
        let mut out = act_result(action, reference);
        out.insert("text".into(), read["text"].clone());
        out.insert("truncated".into(), read["truncated"].clone());
        return Ok(Value::Object(out));
    }
    let mut followed = None;
    if action == "scroll" {
        deps.engine.dispatch_input(id, "scroll", json!({ "deltaY": number(args.dy.unwrap_or(600.0)) })).await?;
    } else if action == "press" && reference.is_none() {
        deps.engine.dispatch_input(id, "keypress", json!({ "key": args.key.unwrap_or("Enter") })).await?;
    } else {
        // `press` with a ref reaches here; every other action was checked for one above.
        let target = reference.unwrap_or_default();
        if let Err(message) = deps.engine.act_by_ref(id, target, action, args.text, args.value, args.key).await {
            if !message.contains(STALE_REF_MARK) {
                return Err(message);
            }
            // The ref is gone: take the snapshot the caller would be told to take.
            let fresh = deps.engine.snapshot(id, 200.0).await?;
            let again = ref_after_resnapshot(deps.caches.get(id).as_ref(), &fresh, target);
            deps.caches.set(id, fresh.clone());
            let Some(again) = again else { return Err(format!("{message}\nFresh snapshot (already taken for you):\n{}", serialize(&fresh))) };
            deps.engine.act_by_ref(id, again as f64, action, args.text, args.value, args.key).await?;
            followed = Some(again as f64);
        }
    }
    deps.engine.settle(id).await;
    let mut snapshot = None;
    if let Ok(next) = deps.engine.snapshot(id, 200.0).await {
        let d = diff(deps.caches.get(id).as_ref(), &next);
        deps.caches.set(id, next);
        snapshot = Some(if d.changed > 0 { format!("{}\n(elements changed. Call browser_observe before acting on a ref again.)", d.text) } else { d.text });
    }
    if let Some(again) = followed {
        let was = reference.map(|r| number(r).to_string()).unwrap_or_default();
        let note = format!("(ref {was} was stale; re-snapshotted and acted on [{}], same element.)", number(again));
        snapshot = Some(match snapshot.filter(|s| !s.is_empty()) {
            Some(text) => format!("{note}\n{text}"),
            None => note,
        });
    }
    let mut out = act_result(action, followed.or(reference));
    if let Some(snapshot) = snapshot {
        out.insert("snapshot".into(), snapshot.into());
    }
    Ok(Value::Object(out))
}

pub async fn get_text<'a>(deps: &'a Deps<'a>, id: &'a str, reference: Option<f64>, max: Option<f64>) -> Answer {
    let _lock = Lock::take(deps, id);
    deps.engine.get_text(id, reference, max).await
}

pub async fn eval<'a>(deps: &'a Deps<'a>, id: &'a str, expression: &str) -> Answer {
    let _lock = Lock::take(deps, id);
    Ok(deps.engine.eval_expression(id, expression).await.unwrap_or_else(|e| json!({ "error": format!("browser_eval failed: {e}") })))
}

/// `fields`, or the property names of the old `schema` shape used as selectors.
pub async fn extract<'a>(deps: &'a Deps<'a>, id: &'a str, fields: Option<&Value>, schema: Option<&Value>) -> Answer {
    let is_object = |v: &&Value| v.is_object() || v.is_array();
    let fields = match fields.filter(is_object) {
        Some(fields) => fields.clone(),
        None => {
            let properties = schema.and_then(|s| s.get("properties")).and_then(Value::as_object);
            Value::Object(properties.map(|p| p.keys().map(|k| (k.clone(), Value::from(k.clone()))).collect()).unwrap_or_default())
        }
    };
    let empty = fields.as_object().map(Map::is_empty).unwrap_or_else(|| fields.as_array().is_none_or(Vec::is_empty));
    if empty {
        return Err("browser_extract: 'fields' (CSS-selector map) is required, e.g. {\"title\":\"h1\"}".into());
    }
    let _lock = Lock::take(deps, id);
    Ok(match deps.engine.extract_fields(id, &fields).await {
        Ok(extracted) => json!({ "extracted": extracted }),
        Err(e) => json!({ "error": format!("browser_extract failed: {e}") }),
    })
}

pub(crate) fn required_handle(tool: &str, handle: Option<&str>) -> Result<String, String> {
    match handle.filter(|h| !h.trim().is_empty()) {
        Some(handle) => states::safe_handle(handle),
        None => Err(format!("{tool}: 'handle' (string) is required")),
    }
}

pub(crate) fn saved(handle: &str, state: &Value, local_storage: bool) -> Value {
    let count = |key: &str| state[key].as_array().map_or(0, Vec::len);
    let mut out = json!({ "ok": true, "handle": handle, "cookies": count("cookies"), "origins": count("origins"), "localStorageCaptured": local_storage });
    if !local_storage {
        out["warning"] = "No localStorage captured. For token-in-localStorage logins (Firebase/Supabase/Auth0), save while ON the site so its origin is captured.".into();
    }
    out
}

pub async fn save_state<'a>(deps: &'a Deps<'a>, id: &'a str, handle: Option<&str>) -> Answer {
    let handle = required_handle("browser_save_state", handle)?;
    let _lock = Lock::take(deps, id);
    let outcome = match deps.engine.export_storage_state(id).await {
        Ok(state) => states::save(deps, &handle, &state).map(|local_storage| saved(&handle, &state, local_storage)),
        Err(e) => Err(e),
    };
    Ok(outcome.unwrap_or_else(|e| json!({ "error": format!("browser_save_state failed: {e}") })))
}

fn missing_state(handle: &str, from_external: bool) -> Value {
    let place = if from_external { " in the external store" } else { "" };
    json!({ "error": format!("browser_load_state: no saved state for handle \"{handle}\"{place}.") })
}

pub async fn load_state<'a>(deps: &'a Deps<'a>, id: &'a str, handle: Option<&str>, from_external: bool) -> Answer {
    let handle = required_handle("browser_load_state", handle)?;
    let Some((state, source)) = states::load(deps, &handle, from_external) else { return Ok(missing_state(&handle, from_external)) };
    let _lock = Lock::take(deps, id);
    Ok(match deps.engine.import_storage_state(id, &state).await {
        Ok(applied) => {
            deps.caches.clear(id);
            json!({ "ok": true, "handle": handle, "source": source, "cookies": applied["cookies"], "origins": applied["origins"] })
        }
        Err(e) => json!({ "error": format!("browser_load_state failed: {e}") }),
    })
}

/// `browser_load_state` as the dispatcher runs it: in the native pane when one is delegated.
pub async fn load_state_anywhere<'a>(deps: &'a Deps<'a>, id: &'a str, handle: &str) -> Answer {
    deps.engine.set_agent_action(id, "Ripristina la sessione");
    if !deps.panes.is_delegated(id) {
        return load_state(deps, id, Some(handle), false).await;
    }
    load_state_in_the_pane(deps, id, Some(handle), false).await
}

pub(crate) async fn load_state_in_the_pane(deps: &Deps<'_>, id: &str, handle: Option<&str>, from_external: bool) -> Answer {
    let handle = required_handle("browser_load_state", handle)?;
    let Some((state, source)) = states::load(deps, &handle, from_external) else { return Ok(missing_state(&handle, from_external)) };
    let result = deps.panes.delegate_op(id, "browser_load_state", json!({ "state": state })).await?;
    if result.get("error").is_some() {
        return Ok(result);
    }
    let count = |key: &str| if result[key].is_number() { result[key].clone() } else { 0.into() };
    Ok(json!({ "ok": true, "handle": handle, "source": source, "cookies": count("cookies"), "origins": count("origins") }))
}

pub(crate) fn write_agent_screenshot(deps: &Deps, bytes: &[u8], id: &str, ext: &str) -> std::io::Result<String> {
    let dir = deps.topics_home.join("media").join("agent-screenshots");
    std::fs::create_dir_all(&dir)?;
    // One underscore per run of anything else.
    let mut context = String::new();
    let mut in_run = false;
    for c in id.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            context.push(c);
            in_run = false;
        } else if !in_run {
            context.push('_');
            in_run = true;
        }
    }
    context.truncate(40);
    let mut random = [0u8; 6];
    let _ = getrandom::fill(&mut random);
    let suffix: String = random.iter().map(|b| char::from_digit(u32::from(b % 36), 36).unwrap_or('0')).collect();
    let millis = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let path = dir.join(format!("{millis}-{context}-{suffix}.{ext}"));
    std::fs::write(&path, bytes)?;
    // Names start with the time: sorted is oldest first. Pruning never fails a capture.
    if let Ok(entries) = std::fs::read_dir(&dir) {
        let mut shots: Vec<_> = entries.flatten().map(|e| e.path()).filter(|p| matches!(p.extension().and_then(|e| e.to_str()), Some("jpg" | "png"))).collect();
        shots.sort();
        for old in shots.iter().take(shots.len().saturating_sub(SHOTS_KEPT)) {
            let _ = std::fs::remove_file(old);
        }
    }
    Ok(path.to_string_lossy().into_owned())
}

pub async fn screenshot<'a>(deps: &'a Deps<'a>, id: &'a str, full_page: bool) -> Answer {
    let _lock = Lock::take(deps, id);
    let options = ShotOptions { format: Some("jpeg".into()), quality: Some(70.0), full_page: Some(full_page) };
    let bytes = deps.engine.screenshot(id, options).await?;
    let viewport = deps.engine.viewport(id).await?;
    let path = write_agent_screenshot(deps, &bytes, id, "jpg").map_err(|e| e.to_string())?;
    Ok(json!({ "format": "jpeg", "path": path, "bytes": bytes.len(), "viewport": viewport }))
}

pub(crate) fn no_candidates(description: &str) -> Value {
    json!({ "error": format!("browser_point: Moondream returned no candidates for \"{description}\". Try a more specific description, or use browser_observe.") })
}

/// What the vision model saw, as the agent reads it.
pub(crate) fn seen(seen: Value, question: Option<&str>) -> Value {
    if seen.get("error").is_some() {
        return seen;
    }
    let mut out = json!({ "vision": seen["text"] });
    if let Some(question) = question {
        out["question"] = question.into();
    }
    out
}

/// `browser_point`: ask the vision model where it is, click the first answer.
pub async fn point<'a>(deps: &'a Deps<'a>, id: &'a str, description: &str) -> Answer {
    let _lock = Lock::take(deps, id);
    let options = ShotOptions { format: Some("jpeg".into()), quality: Some(70.0), full_page: None };
    let bytes = deps.engine.screenshot(id, options).await?;
    let viewport = deps.engine.viewport(id).await?;
    let image = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let found = deps.vision.point_object(id, &image, description, &viewport).await?;
    if found.get("error").is_some() {
        return Ok(found);
    }
    let Some(target) = found["points"].get(0) else {
        return Ok(no_candidates(description));
    };
    deps.engine.dispatch_input(id, "click", json!({ "x": target["x"], "y": target["y"] })).await?;
    Ok(json!({ "clicked": true, "point": target }))
}

/// `browser_read_screen`: the screenshot as words, never as pixels.
pub async fn read_screen<'a>(deps: &'a Deps<'a>, id: &'a str, question: Option<&str>, full_page: bool) -> Answer {
    let _lock = Lock::take(deps, id);
    let options = ShotOptions { format: Some("jpeg".into()), quality: Some(70.0), full_page: Some(full_page) };
    let bytes = deps.engine.screenshot(id, options).await?;
    let image = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(seen(deps.vision.describe_image(id, &image, question).await?, question))
}
