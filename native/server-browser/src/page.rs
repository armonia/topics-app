//! One page over its CDP session: evaluation, navigation, input and element
//! actions. Element work goes through Playwright's own injected script, so
//! selectors, actionability, fill and the ARIA snapshot behave as under Bun.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::broadcast;

use crate::cdp::{err, lock, Connection};
use crate::engine::{ActPayload, EngineError, EngineResult, ImageFormat, RefAction};
use crate::keys;

const INJECTED: &str = include_str!("../vendor/injected-script.js");
const UTILITY_WORLD: &str = "__topics_utility";
const ACTION_TIMEOUT: Duration = Duration::from_secs(15);
type Answer = tokio::sync::oneshot::Receiver<EngineResult<Value>>;

#[derive(Debug, Clone)]
pub enum NavSignal {
    Lifecycle { loader: String, name: String },
    WithinDocument,
}

#[derive(Default)]
struct Mouse {
    x: f64,
    y: f64,
    buttons: u32,
    modifiers: u32,
}

#[derive(Clone, Copy)]
enum Step<'a> {
    Click { button: &'a str, count: u32 },
    Hover,
    Fill(&'a str),
    Select(&'a str),
    Check(bool),
    Focus,
    InnerText,
    Aria,
}

/// An element held in the utility world.
struct Handle {
    object: String,
}

pub struct Page {
    pub conn: Arc<Connection>,
    pub session: String,
    pub target_id: String,
    pub frame_id: String,
    pub signals: broadcast::Sender<NavSignal>,
    /// The current document reached `networkIdle`.
    pub idle: AtomicBool,
    pub closed: AtomicBool,
    injected: tokio::sync::Mutex<Option<String>>,
    input: Mutex<Mouse>,
    /// True while the page is at rest; the lock serializes the two transitions.
    resting: tokio::sync::Mutex<bool>,
    in_flight: AtomicUsize,
}

/// Holds the page's animation frames until released: the twin of `HOLD_FRAMES`
/// in server/lib/browser-page-rest.ts, which says why the page is not frozen.
const HOLD_FRAMES: &str = "(()=>{if(window.__topicsRelease)return;const real=window.requestAnimationFrame,cancel=window.cancelAnimationFrame,held=new Map();let next=-1;window.requestAnimationFrame=(cb)=>{held.set(next,cb);return next--};window.cancelAnimationFrame=(id)=>{if(!held.delete(id))cancel.call(window,id)};window.__topicsRelease=()=>{window.requestAnimationFrame=real;window.cancelAnimationFrame=cancel;delete window.__topicsRelease;for(const cb of held.values())real.call(window,cb)}})()";
const RELEASE_FRAMES: &str = "window.__topicsRelease?.()";

/// Counts a command until its future is answered or dropped.
struct InFlight<'a>(&'a AtomicUsize);

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// JS `slice(0, max)` counts UTF-16 units; `(cut, total units)`.
pub fn utf16_cut(text: &str, max: usize) -> (&str, usize) {
    let total = text.encode_utf16().count();
    let mut units = 0;
    for (i, c) in text.char_indices() {
        units += c.len_utf16();
        if units > max {
            return (&text[..i], total);
        }
    }
    (text, total)
}

fn exception(prefix: &str, details: &Value) -> EngineError {
    let text = details.pointer("/exception/description").or_else(|| details.pointer("/exception/value")).and_then(Value::as_str);
    err(format!("{prefix}: {}", text.or_else(|| details.get("text").and_then(Value::as_str)).unwrap_or("evaluation failed")))
}

fn string_at<'a>(v: &'a Value, key: &str) -> EngineResult<&'a str> {
    v.get(key).and_then(Value::as_str).ok_or_else(|| err(format!("protocol answer without {key}")))
}

impl Page {
    pub fn new(conn: Arc<Connection>, session: String, target_id: String, frame_id: String) -> Self {
        Self {
            conn,
            session,
            target_id,
            frame_id,
            signals: broadcast::channel(256).0,
            idle: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            injected: Default::default(),
            input: Default::default(),
            resting: Default::default(),
            in_flight: Default::default(),
        }
    }

    pub async fn send(&self, method: &str, params: Value) -> EngineResult<Value> {
        self.in_flight.fetch_add(1, Ordering::SeqCst);
        let _busy = InFlight(&self.in_flight);
        self.wake().await;
        self.conn.call(Some(&self.session), method, params).await
    }

    /// Stop the page's animations until the next command (sent again at rest: the
    /// document may be new). A page with a command waiting on it is left running.
    pub async fn rest(&self) {
        let mut resting = self.resting.lock().await;
        if self.in_flight.load(Ordering::SeqCst) == 0 {
            *resting = self.animate(false).await;
        }
    }

    pub async fn wake(&self) {
        let mut resting = self.resting.lock().await;
        if std::mem::take(&mut *resting) {
            self.animate(true).await;
        }
    }

    async fn animate(&self, on: bool) -> bool {
        let (rate, script) = if on { (1, RELEASE_FRAMES) } else { (0, HOLD_FRAMES) };
        let steps = [("Animation.enable", json!({})), ("Animation.setPlaybackRate", json!({ "playbackRate": rate })), ("Runtime.evaluate", json!({ "expression": script }))];
        for (method, params) in steps {
            if let Err(e) = self.conn.call(Some(&self.session), method, params).await {
                eprintln!("[browser] {method} failed on a page going to rate {rate}: {e}");
                return false;
            }
        }
        true
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst) || self.conn.is_closed()
    }

    /// Forget the utility world: the document it belonged to is gone.
    pub async fn forget_world(&self) {
        *self.injected.lock().await = None;
    }

    // ── Evaluation ──

    /// Evaluate an expression in the main world; the JSON of its (awaited)
    /// value, `None` for `undefined`. Object key order is the page's.
    pub async fn eval_json(&self, expression: &str) -> EngineResult<Option<Value>> {
        let wrapped = format!("(async()=>JSON.stringify(await ({expression})))()");
        let res = self.send("Runtime.evaluate", json!({ "expression": wrapped, "returnByValue": true, "awaitPromise": true })).await?;
        if let Some(details) = res.get("exceptionDetails") {
            return Err(exception("evaluate", details));
        }
        match res.pointer("/result/value").and_then(Value::as_str) {
            Some(text) => serde_json::from_str(text).map(Some).map_err(|e| err(format!("evaluate: {e}"))),
            None => Ok(None),
        }
    }

    /// `page.evaluate(fn, arg)`.
    pub async fn call_fn(&self, function: &str, arg: &Value) -> EngineResult<Value> {
        Ok(self.eval_json(&format!("({})({arg})", function.trim())).await?.unwrap_or(Value::Null))
    }

    /// `page.evaluate(string)`: completion value, a resulting function is called.
    pub async fn eval_string(&self, expression: &str) -> EngineResult<Option<Value>> {
        let source = Value::from(expression);
        self.eval_json(&format!("(()=>{{const r=(0,eval)({source});return typeof r==='function'?r():r}})()")).await
    }

    pub async fn title(&self) -> EngineResult<String> {
        Ok(self.eval_json("document.title").await?.and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default())
    }

    // ── Utility world ──

    async fn new_world(&self) -> EngineResult<i64> {
        self.send("Page.createIsolatedWorld", json!({ "frameId": self.frame_id, "worldName": UTILITY_WORLD, "grantUniveralAccess": true }))
            .await?
            .get("executionContextId")
            .and_then(Value::as_i64)
            .ok_or_else(|| err("cannot create the utility world"))
    }

    async fn injected(&self) -> EngineResult<String> {
        let mut slot = self.injected.lock().await;
        if let Some(id) = slot.as_ref() {
            return Ok(id.clone());
        }
        let context = self.new_world().await?;
        let options = json!({
            "isUnderTest": false, "sdkLanguage": "javascript", "testIdAttributeName": "data-testid", "stableRafCount": 1,
            "browserName": "chromium", "shouldPrependErrorPrefix": false, "isUtilityWorld": true, "customEngines": [],
        });
        let source = format!("(() => {{ const module = {{}};\n{INJECTED}\nreturn new (module.exports.InjectedScript())(globalThis, {options}); }})()");
        let res = self.send("Runtime.evaluate", json!({ "expression": source, "contextId": context })).await?;
        if let Some(details) = res.get("exceptionDetails") {
            return Err(exception("injected script", details));
        }
        let id = string_at(res.get("result").unwrap_or(&Value::Null), "objectId")?.to_owned();
        *slot = Some(id.clone());
        Ok(id)
    }

    /// Run `function(injected, ...)` with the injected script as `this` argument.
    async fn call_injected(&self, function: &str, args: Vec<Value>, by_value: bool) -> EngineResult<Value> {
        for attempt in 0.. {
            let injected = self.injected().await?;
            let mut arguments = vec![json!({ "objectId": injected })];
            arguments.extend(args.clone());
            let sent = self
                .send("Runtime.callFunctionOn", json!({ "functionDeclaration": function, "objectId": injected, "arguments": arguments, "returnByValue": by_value, "awaitPromise": true }))
                .await;
            match sent {
                Ok(res) => {
                    if let Some(details) = res.get("exceptionDetails") {
                        return Err(exception("page", details));
                    }
                    return Ok(res.get("result").cloned().unwrap_or(Value::Null));
                }
                // The document changed under the cached script: build it again.
                Err(e) if attempt == 0 && !self.is_closed() => {
                    self.forget_world().await;
                    let _ = e;
                }
                Err(e) => return Err(e),
            }
        }
        Err(err("unreachable"))
    }

    async fn query(&self, selector: &str) -> EngineResult<Option<Handle>> {
        let res = self
            .call_injected(
                "function(injected, selector) { return injected.querySelector(injected.parseSelector(selector), document, false) || null; }",
                vec![json!({ "value": selector })],
                false,
            )
            .await?;
        Ok(res.get("objectId").and_then(Value::as_str).map(|o| Handle { object: o.to_owned() }))
    }

    async fn on_element(&self, handle: &Handle, function: &str, arg: Value) -> EngineResult<Value> {
        let res = self.call_injected(function, vec![json!({ "objectId": handle.object }), json!({ "value": arg })], true).await?;
        Ok(res.get("value").cloned().unwrap_or(Value::Null))
    }

    /// The missing state or `error:notconnected`, `None` when ready.
    async fn check_states(&self, handle: &Handle, states: &[&str]) -> EngineResult<Option<String>> {
        let v = self.on_element(handle, "function(injected, node, states) { return injected.checkElementStates(node, states); }", json!(states)).await?;
        Ok(match v {
            Value::Null => None,
            Value::String(s) => Some(s),
            other => Some(format!("error:not{}", other.get("missingState").and_then(Value::as_str).unwrap_or("ready"))),
        })
    }

    async fn scroll_into_view(&self, handle: &Handle) -> EngineResult<()> {
        self.send("DOM.scrollIntoViewIfNeeded", json!({ "objectId": handle.object })).await.map(|_| ())
    }

    /// Middle of the first quad of the element that lies inside the viewport.
    async fn clickable_point(&self, handle: &Handle) -> EngineResult<Option<(f64, f64)>> {
        let quads = self.send("DOM.getContentQuads", json!({ "objectId": handle.object })).await?;
        let metrics = self.send("Page.getLayoutMetrics", json!({})).await?;
        let size = |k: &str| metrics.pointer(&format!("/cssLayoutViewport/{k}")).and_then(Value::as_f64).unwrap_or(0.0);
        let (width, height) = (size("clientWidth"), size("clientHeight"));
        for quad in quads.get("quads").and_then(Value::as_array).into_iter().flatten() {
            let n: Vec<f64> = quad.as_array().into_iter().flatten().filter_map(Value::as_f64).collect();
            if n.len() != 8 {
                continue;
            }
            let points: Vec<(f64, f64)> = n.chunks(2).map(|p| (p[0].clamp(0.0, width), p[1].clamp(0.0, height))).collect();
            let area: f64 = (0..4).map(|i| (points[i].0 * points[(i + 1) % 4].1 - points[(i + 1) % 4].0 * points[i].1) / 2.0).sum();
            if area.abs() > 0.99 {
                let middle = |v: f64| (v / 4.0 * 100.0).trunc() / 100.0;
                return Ok(Some((middle(points.iter().map(|p| p.0).sum()), middle(points.iter().map(|p| p.1).sum()))));
            }
        }
        Ok(None)
    }

    /// Wait until the element is ready for a pointer action; where to point.
    async fn pointer_target(&self, handle: &Handle, enabled: bool) -> EngineResult<Result<(f64, f64), String>> {
        let states: &[&str] = if enabled { &["visible", "enabled", "stable"] } else { &["visible", "stable"] };
        if let Some(missing) = self.check_states(handle, states).await? {
            return Ok(Err(missing));
        }
        self.scroll_into_view(handle).await?;
        let Some(point) = self.clickable_point(handle).await? else { return Ok(Err("element is outside of the viewport".into())) };
        let hit = self
            .on_element(handle, "function(injected, node, p) { const r = injected.expectHitTarget(p, node); return r === 'done' ? null : (r.hitTargetDescription || String(r)); }", json!({ "x": point.0, "y": point.1 }))
            .await?;
        Ok(match hit.as_str() {
            Some(other) => Err(format!("{other} intercepts pointer events")),
            None => Ok(point),
        })
    }

    /// Retry `step` with Playwright's backoff until it succeeds or times out.
    async fn retry(&self, name: &str, selector: &str, timeout: Duration, step: Step<'_>) -> EngineResult<String> {
        let deadline = Instant::now() + timeout;
        let mut waits = [0u64, 20, 100, 100].into_iter();
        let mut reason = format!("waiting for locator('{selector}')");
        loop {
            let attempt = tokio::time::timeout_at(deadline.into(), async {
                match self.query(selector).await? {
                    Some(handle) => self.step(&handle, step).await,
                    None => Ok(Err(format!("waiting for locator('{selector}')"))),
                }
            })
            .await;
            match attempt {
                Ok(Ok(Ok(out))) => return Ok(out),
                Ok(Ok(Err(why))) => reason = why,
                Ok(Err(e)) => {
                    // A bad selector will not get better by waiting.
                    if self.is_closed() || e.0.contains("selector") || e.0.contains("Element is not") || e.0.contains("did not change") {
                        return Err(err(format!("{name}: {}", e.0.trim_start_matches("page: "))));
                    }
                    reason = e.0;
                }
                Err(_) => {}
            }
            if Instant::now() >= deadline {
                return Err(err(format!("{name}: Timeout {}ms exceeded.\nCall log:\n  - {reason}\n", timeout.as_millis())));
            }
            tokio::time::sleep(Duration::from_millis(waits.next().unwrap_or(500))).await;
        }
    }

    /// One attempt on a resolved element; `Err(why)` means "not yet".
    async fn step(&self, h: &Handle, step: Step<'_>) -> EngineResult<Result<String, String>> {
        const DONE: EngineResult<Result<String, String>> = Ok(Ok(String::new()));
        match step {
            Step::Click { button, count } => match self.pointer_target(h, true).await? {
                Ok((x, y)) => {
                    self.click_at(x, y, button, count).await?;
                    DONE
                }
                Err(why) => Ok(Err(why)),
            },
            Step::Hover => match self.pointer_target(h, false).await? {
                Ok((x, y)) => {
                    self.mouse_move(x, y).await?;
                    DONE
                }
                Err(why) => Ok(Err(why)),
            },
            Step::Fill(value) => {
                if let Some(missing) = self.check_states(h, &["visible", "enabled", "editable"]).await? {
                    return Ok(Err(missing));
                }
                let res = self.on_element(h, "function(injected, node, value) { return injected.fill(node, value); }", Value::from(value)).await?;
                match res.as_str() {
                    Some("needsinput") if value.is_empty() => self.press("Delete").await?,
                    Some("needsinput") => self.insert_text(value).await?,
                    Some("done") => {}
                    other => return Ok(Err(other.unwrap_or("error:notconnected").to_owned())),
                }
                DONE
            }
            Step::Select(value) => {
                if let Some(missing) = self.check_states(h, &["visible", "enabled"]).await? {
                    return Ok(Err(missing));
                }
                let res = self
                    .on_element(h, "function(injected, node, value) { return injected.selectOptions(node, [{ valueOrLabel: value }]); }", Value::from(value))
                    .await?;
                Ok(match res {
                    Value::Array(_) => Ok(String::new()),
                    other => Err(other.as_str().map(str::to_owned).unwrap_or_else(|| "did not find some options".into())),
                })
            }
            Step::Check(want) => {
                const STATE: &str = "function(injected, node) { return injected.elementState(node, 'checked'); }";
                let checked = |v: &Value| v.get("matches").and_then(Value::as_bool).unwrap_or(false);
                if checked(&self.on_element(h, STATE, Value::Null).await?) == want {
                    return DONE;
                }
                match self.pointer_target(h, true).await? {
                    Ok((x, y)) => self.click_at(x, y, "left", 1).await?,
                    Err(why) => return Ok(Err(why)),
                }
                if checked(&self.on_element(h, STATE, Value::Null).await?) != want {
                    return Err(err("Clicking the checkbox did not change its state"));
                }
                DONE
            }
            Step::Focus => {
                let res = self.on_element(h, "function(injected, node) { return injected.focusNode(node, true); }", Value::Null).await?;
                Ok(if res == "done" { Ok(String::new()) } else { Err("error:notconnected".into()) })
            }
            Step::InnerText => {
                let v = self.on_element(h, "function(injected, node) { return node.innerText; }", Value::Null).await?;
                Ok(Ok(v.as_str().unwrap_or("").to_owned()))
            }
            Step::Aria => {
                let v = self.on_element(h, "function(injected, node) { return injected.ariaSnapshot(node, { mode: 'default' }); }", Value::Null).await?;
                Ok(Ok(v.as_str().unwrap_or("").to_owned()))
            }
        }
    }

    // ── Element actions ──

    pub async fn click_selector(&self, selector: &str, button: &str, count: u32, timeout: Duration, name: &str) -> EngineResult<()> {
        self.retry(name, selector, timeout, Step::Click { button, count }).await.map(drop)
    }

    pub async fn fill_selector(&self, selector: &str, value: &str, timeout: Duration, name: &str) -> EngineResult<()> {
        self.retry(name, selector, timeout, Step::Fill(value)).await.map(drop)
    }

    async fn act(&self, name: &str, selector: &str, step: Step<'_>) -> EngineResult<()> {
        self.retry(name, selector, ACTION_TIMEOUT, step).await.map(drop)
    }

    /// `actByRefOnPage`: act on `data-topics-ref="ref"` of the latest snapshot.
    pub async fn act_by_ref(&self, reference: u64, action: RefAction, payload: &ActPayload) -> EngineResult<()> {
        let selector = format!("[data-topics-ref=\"{reference}\"]");
        let deadline = Instant::now() + Duration::from_secs(3);
        while !matches!(self.query(&selector).await, Ok(Some(_))) {
            if Instant::now() >= deadline {
                return Err(err(format!("ref {reference} not found on the page (stale snapshot? call browser_observe again, then act)")));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let text = payload.text.as_deref();
        match action {
            RefAction::Click => self.click_selector(&selector, "left", 1, ACTION_TIMEOUT, "click").await,
            RefAction::DoubleClick => self.click_selector(&selector, "left", 2, ACTION_TIMEOUT, "dblclick").await,
            RefAction::TripleClick => self.click_selector(&selector, "left", 3, ACTION_TIMEOUT, "click").await,
            RefAction::Hover => self.act("hover", &selector, Step::Hover).await,
            RefAction::Fill => self.fill_selector(&selector, text.unwrap_or(""), ACTION_TIMEOUT, "fill").await,
            RefAction::Clear => self.fill_selector(&selector, "", ACTION_TIMEOUT, "locator.clear").await,
            RefAction::Type => {
                self.act("pressSequentially", &selector, Step::Focus).await?;
                for c in text.unwrap_or("").chars() {
                    self.type_char(c).await?;
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                Ok(())
            }
            RefAction::Select => self.act("selectOption", &selector, Step::Select(payload.value.as_deref().or(text).unwrap_or(""))).await,
            RefAction::Check => self.act("check", &selector, Step::Check(true)).await,
            RefAction::Uncheck => self.act("uncheck", &selector, Step::Check(false)).await,
            RefAction::Focus => self.act("focus", &selector, Step::Focus).await,
            RefAction::Press => {
                self.act("press", &selector, Step::Focus).await?;
                self.press(payload.key.as_deref().unwrap_or("Enter")).await
            }
        }
    }

    /// `locator(selector).first().innerText()`.
    pub async fn inner_text(&self, selector: &str, timeout: Duration) -> EngineResult<String> {
        self.retry("innerText", selector, timeout, Step::InnerText).await
    }

    /// `locator("body").ariaSnapshot()`.
    pub async fn aria_snapshot(&self) -> EngineResult<String> {
        self.retry("ariaSnapshot", "body", Duration::from_secs(30), Step::Aria).await
    }

    // ── Mouse and keyboard ──

    /// Queue a mouse event; the answer is awaited by the caller.
    fn mouse_event(&self, kind: &str, button: &str, extra: Value) -> Answer {
        let (x, y, buttons, modifiers) = {
            let m = lock(&self.input);
            (m.x, m.y, m.buttons, m.modifiers)
        };
        let mut params = json!({ "type": kind, "x": x, "y": y, "button": button, "buttons": buttons, "modifiers": modifiers });
        if let (Some(p), Value::Object(extra)) = (params.as_object_mut(), extra) {
            p.extend(extra);
        }
        self.conn.post(Some(&self.session), "Input.dispatchMouseEvent", params)
    }

    fn move_event(&self, x: f64, y: f64) -> Answer {
        let held = {
            let mut m = lock(&self.input);
            m.x = x;
            m.y = y;
            match m.buttons {
                b if b & 1 != 0 => "left",
                b if b & 2 != 0 => "right",
                b if b & 4 != 0 => "middle",
                _ => "none",
            }
        };
        self.mouse_event("mouseMoved", held, json!({ "force": if held == "none" { 0.0 } else { 0.5 } }))
    }

    async fn answered(sent: Vec<Answer>) -> EngineResult<()> {
        for answer in sent {
            match tokio::time::timeout(ACTION_TIMEOUT, answer).await {
                Ok(Ok(result)) => drop(result?),
                Ok(Err(_)) => return Err(err("Target page, context or browser has been closed")),
                // A dialog opened by the click holds the answer until it is handled.
                Err(_) => return Err(err("Input.dispatchMouseEvent: timeout")),
            }
        }
        Ok(())
    }

    pub async fn mouse_move(&self, x: f64, y: f64) -> EngineResult<()> {
        Self::answered(vec![self.move_event(x, y)]).await
    }

    /// Move, press and release are sent in one go, as `mouse.click` does.
    pub async fn click_at(&self, x: f64, y: f64, button: &str, count: u32) -> EngineResult<()> {
        let bit = match button {
            "left" => 1,
            "right" => 2,
            "middle" => 4,
            other => return Err(err(format!("click: unsupported button \"{other}\""))),
        };
        let mut sent = vec![self.move_event(x, y)];
        for n in 1..=count {
            lock(&self.input).buttons |= bit;
            sent.push(self.mouse_event("mousePressed", button, json!({ "clickCount": n, "force": 0.5 })));
            lock(&self.input).buttons &= !bit;
            sent.push(self.mouse_event("mouseReleased", button, json!({ "clickCount": n })));
        }
        Self::answered(sent).await
    }

    pub async fn wheel(&self, delta_x: f64, delta_y: f64) -> EngineResult<()> {
        Self::answered(vec![self.mouse_event("mouseWheel", "none", json!({ "deltaX": delta_x, "deltaY": delta_y }))]).await
    }

    async fn key_event(&self, name: &str, down: bool) -> EngineResult<()> {
        let shift = lock(&self.input).modifiers & 8 != 0;
        let key = keys::lookup(name, shift).ok_or_else(|| err(format!("press: Unknown key: \"{name}\"")))?;
        let bit = keys::modifier_bit(&key.key);
        let modifiers = {
            let mut m = lock(&self.input);
            if down {
                m.modifiers |= bit;
            } else {
                m.modifiers &= !bit;
            }
            m.modifiers
        };
        let mut params = json!({
            "modifiers": modifiers, "windowsVirtualKeyCode": key.key_code, "code": key.code,
            "key": key.key, "location": key.location,
        });
        if down {
            // Any modifier but Shift turns the key into a shortcut: no text.
            let text = if modifiers & !8 != 0 { "" } else { key.text.as_str() };
            params["type"] = json!(if text.is_empty() { "rawKeyDown" } else { "keyDown" });
            params["commands"] = json!(editing_commands(&key.code, modifiers));
            params["text"] = json!(text);
            params["unmodifiedText"] = json!(text);
            params["autoRepeat"] = json!(false);
            params["isKeypad"] = json!(key.location == 3);
        } else {
            params["type"] = json!("keyUp");
        }
        self.send("Input.dispatchKeyEvent", params).await.map(|_| ())
    }

    /// `keyboard.press("Control+Shift+A")`.
    pub async fn press(&self, combo: &str) -> EngineResult<()> {
        let tokens = keys::split_combo(combo);
        let Some((last, held)) = tokens.split_last() else { return Ok(()) };
        for k in held {
            self.key_event(k, true).await?;
        }
        let pressed = match self.key_event(last, true).await {
            Ok(()) => self.key_event(last, false).await,
            Err(e) => Err(e),
        };
        for k in held.iter().rev() {
            self.key_event(k, false).await?;
        }
        pressed
    }

    pub async fn insert_text(&self, text: &str) -> EngineResult<()> {
        self.send("Input.insertText", json!({ "text": text })).await.map(|_| ())
    }

    async fn type_char(&self, c: char) -> EngineResult<()> {
        let s = c.to_string();
        if keys::lookup(&s, false).is_some() {
            self.key_event(&s, true).await?;
            self.key_event(&s, false).await
        } else {
            self.insert_text(&s).await
        }
    }

    pub async fn type_text(&self, text: &str) -> EngineResult<()> {
        for c in text.chars() {
            self.type_char(c).await?;
        }
        Ok(())
    }

    // ── Navigation ──

    /// Wait for `DOMContentLoaded` of `loader` (any, when `None`).
    async fn wait_dom(mut signals: broadcast::Receiver<NavSignal>, loader: Option<&str>) {
        loop {
            match signals.recv().await {
                Ok(NavSignal::Lifecycle { loader: l, name }) if name == "DOMContentLoaded" && loader.is_none_or(|want| want == l) => return,
                Ok(NavSignal::WithinDocument) if loader.is_none() => return,
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    }

    /// `page.goto(url, {waitUntil})`; `commit` returns as soon as the response is in.
    pub async fn goto(&self, url: &str, timeout: Duration, commit: bool) -> EngineResult<()> {
        let signals = self.signals.subscribe();
        let run = async {
            let res = self.send("Page.navigate", json!({ "url": url, "frameId": self.frame_id, "referrerPolicy": "unsafeUrl" })).await?;
            if let Some(e) = res.get("errorText").and_then(Value::as_str).filter(|e| !e.is_empty()) {
                return Err(err(format!("goto: {e} at {url}")));
            }
            if res.get("isDownload").and_then(Value::as_bool) == Some(true) {
                return Err(err("goto: Download is starting"));
            }
            match res.get("loaderId").and_then(Value::as_str) {
                Some(loader) if !commit => Self::wait_dom(signals, Some(loader)).await,
                Some(_) => {}
                // Same document: wait until the new url has been recorded.
                None => {
                    let _ = tokio::time::timeout(Duration::from_secs(1), Self::wait_dom(signals, None)).await;
                }
            }
            Ok(())
        };
        match tokio::time::timeout(timeout, run).await {
            Ok(done) => done,
            Err(_) => Err(err(format!("goto: Timeout {}ms exceeded.\nCall log:\n  - navigating to \"{url}\"", timeout.as_millis()))),
        }
    }

    /// `goBack` / `goForward`; nothing to do at the end of the history.
    pub async fn history_step(&self, step: i64) -> EngineResult<()> {
        let history = self.send("Page.getNavigationHistory", json!({})).await?;
        let index = history.get("currentIndex").and_then(Value::as_i64).unwrap_or(0) + step;
        let Some(entry) = usize::try_from(index).ok().and_then(|i| history.get("entries")?.get(i)?.get("id").cloned()) else { return Ok(()) };
        let signals = self.signals.subscribe();
        self.send("Page.navigateToHistoryEntry", json!({ "entryId": entry })).await?;
        let _ = tokio::time::timeout(ACTION_TIMEOUT, Self::wait_dom(signals, None)).await;
        Ok(())
    }

    pub async fn reload(&self) -> EngineResult<()> {
        let mut signals = self.signals.subscribe();
        self.send("Page.reload", json!({})).await?;
        let _ = tokio::time::timeout(ACTION_TIMEOUT, async {
            while !matches!(signals.recv().await, Ok(NavSignal::Lifecycle { ref name, .. }) if name == "DOMContentLoaded") {}
        })
        .await;
        Ok(())
    }

    /// Wait, bounded, for the current document to have gone network idle.
    pub async fn settle(&self, timeout: Duration) {
        let mut signals = self.signals.subscribe();
        if self.idle.load(Ordering::SeqCst) {
            return;
        }
        let _ = tokio::time::timeout(timeout, async {
            while !self.idle.load(Ordering::SeqCst) {
                if matches!(signals.recv().await, Err(broadcast::error::RecvError::Closed)) {
                    return;
                }
            }
        })
        .await;
    }

    // ── Pictures ──

    /// `page.screenshot`: caret hidden, `clip` in viewport CSS pixels.
    pub async fn screenshot(&self, format: ImageFormat, quality: u8, full_page: bool, clip: Option<(f64, f64, f64, f64)>) -> EngineResult<String> {
        let mut params = json!({ "format": if format == ImageFormat::Png { "png" } else { "jpeg" } });
        if format == ImageFormat::Jpeg {
            params["quality"] = json!(quality);
        }
        if full_page || clip.is_some() {
            let metrics = self.send("Page.getLayoutMetrics", json!({})).await?;
            let at = |p: &str| metrics.pointer(p).and_then(Value::as_f64).unwrap_or(0.0);
            params["clip"] = match clip {
                Some((x, y, w, h)) => json!({ "x": x + at("/cssVisualViewport/pageX"), "y": y + at("/cssVisualViewport/pageY"), "width": w, "height": h, "scale": 1 }),
                None => json!({ "x": 0, "y": 0, "width": at("/cssContentSize/width").ceil(), "height": at("/cssContentSize/height").ceil(), "scale": 1 }),
            };
            params["captureBeyondViewport"] = json!(true);
        }
        const HIDE: &str = "(()=>{const s=document.createElement('style');s.id='__topics_caret';s.textContent='*:not(#topics-no-such-id){caret-color:transparent !important}';(document.head||document.documentElement)?.appendChild(s)})()";
        const SHOW: &str = "document.getElementById('__topics_caret')?.remove()";
        let _ = self.eval_json(HIDE).await;
        let shot = self.send("Page.captureScreenshot", params).await;
        let _ = self.eval_json(SHOW).await;
        Ok(string_at(&shot?, "data")?.to_owned())
    }
}

/// Editor commands Chromium on macOS needs spelled out for a shortcut.
fn editing_commands(code: &str, modifiers: u32) -> Vec<&'static str> {
    if !cfg!(target_os = "macos") {
        return Vec::new();
    }
    let command = match (modifiers, code) {
        (4, "KeyA") => "selectAll",
        (4, "KeyC") => "copy",
        (4, "KeyV") => "paste",
        (4, "KeyX") => "cut",
        (4, "KeyZ") => "undo",
        (12, "KeyZ") => "redo",
        (0, "Backspace") => "deleteBackward",
        (0, "Delete") => "deleteForward",
        (0, "ArrowLeft") => "moveLeft",
        (0, "ArrowRight") => "moveRight",
        (0, "ArrowUp") => "moveUp",
        (0, "ArrowDown") => "moveDown",
        (0, "Enter") => "insertNewline",
        _ => return Vec::new(),
    };
    vec![command]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuts_on_utf16_units_like_slice() {
        assert_eq!(utf16_cut("abc", 2), ("ab", 3));
        assert_eq!(utf16_cut("a😀b", 2), ("a", 4));
    }

    /// A browser that answers everything and writes down what it was asked.
    async fn recording_page() -> (Page, Arc<Mutex<Vec<String>>>) {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let asked: Arc<Mutex<Vec<String>>> = Default::default();
        let log = asked.clone();
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let msg: Value = serde_json::from_str(text.as_str()).unwrap();
                let rate = msg["params"]["playbackRate"].as_u64().map(|r| format!(" {r}")).unwrap_or_default();
                lock(&log).push(format!("{}{rate}", msg["method"].as_str().unwrap()));
                ws.send(Message::text(json!({ "id": msg["id"], "result": {} }).to_string())).await.unwrap();
            }
        });
        let conn = Connection::websocket(&url).await.unwrap();
        (Page::new(conn, "s".into(), "t".into(), "f".into()), asked)
    }

    /// @covers BROWSER-REST-02
    #[tokio::test]
    async fn a_resting_page_wakes_before_the_next_command() {
        let (page, asked) = recording_page().await;
        page.rest().await;
        page.send("Runtime.evaluate", json!({})).await.unwrap();
        page.send("Runtime.evaluate", json!({})).await.unwrap();
        assert_eq!(
            *lock(&asked),
            ["Animation.enable", "Animation.setPlaybackRate 0", "Runtime.evaluate", "Animation.enable", "Animation.setPlaybackRate 1", "Runtime.evaluate", "Runtime.evaluate", "Runtime.evaluate"]
        );
    }
}
