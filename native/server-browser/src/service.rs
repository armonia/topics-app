//! The engine itself: `browser-service.ts` over CDP.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine as _;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::cdp::{err, lock, Connection, Event};
use crate::context::*;
use crate::engine::*;
use crate::launch::{self, Launched};
use crate::remote_pc::RemotePc;
use crate::nav::{NavFlights, Publish};
use crate::page::{utf16_cut, NavSignal, Page};
use crate::sidecar;
use crate::state::{self, StateStore};
use crate::sweep;

const OVERLAY: &str = include_str!("../page-js/overlay.js");
const OVERLAY_CLEANUP: &str = include_str!("../page-js/overlay-cleanup.js");
const SNAPSHOT: &str = include_str!("../page-js/snapshot.js");
const EXTRACT: &str = include_str!("../page-js/extract-fields.js");
const WALKER: &str = include_str!("../page-js/walker.js");
const DESCRIBE: &str = include_str!("../page-js/describe-element.js");
mod engines;

const RESOLVE: &str = include_str!("../page-js/resolve-element.js");
const FOCUSED: &str = include_str!("../page-js/focused-field.js");
const CLEAR_STORAGE: &str = include_str!("../page-js/clear-storage.js");
const RECORD_START: &str = include_str!("../page-js/record-start.js");
const RECORD_STOP: &str = include_str!("../page-js/record-stop.js");
const STORAGE_SCRIPT: &str = include_str!("../vendor/storage-script.js");
/// The recorder the server ships, at the version of the client's replayer.
const RRWEB: &str = include_str!("../../../runtime/assets/rrweb.min.js");

/// How long closing a page waits for its storage to be saved.
const FINAL_SAVE: Duration = Duration::from_secs(10);
const FOCUS_TIMEOUT: Duration = Duration::from_millis(700);
const RECORDER_TIMEOUT: Duration = Duration::from_secs(3);
const EMPTY_DOCUMENT: &str = "PGh0bWw+PC9odG1sPg=="; // <html></html>

#[derive(Clone)]
pub struct EngineConfig {
    /// `<state>/data`: browser-state and connections.json.
    pub data_dir: PathBuf,
    /// The app data root: media/browser/downloads and the cookie files.
    pub app_data_dir: PathBuf,
    pub chromium_path: Option<PathBuf>,
    pub cdp_port: u16,
    pub max_contexts: usize,
    /// How long a page must have been left alone before the ceiling may close it.
    pub evict_idle: Duration,
    pub cleanup_interval: Duration,
    pub inactivity_timeout: Duration,
    pub browser_idle_timeout: Duration,
    /// How long an unwatched page keeps running after its last use (BROWSER-REST-01).
    pub rest_after: Duration,
    pub default_viewport: Viewport,
    pub screenshot_quality: u8,
    /// `BROWSER_ALLOW_ALL_SCHEMES=1`.
    pub allow_all_schemes: bool,
    /// Browsers of our own run on the PC, the loopback ones it cannot reach excepted.
    pub remote_pc: Option<RemotePc>,
}

impl EngineConfig {
    pub fn new(data_dir: PathBuf, app_data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            app_data_dir,
            chromium_path: None,
            cdp_port: default_cdp_port(|k| std::env::var(k).ok()),
            max_contexts: 20,
            evict_idle: Duration::from_secs(10 * 60),
            cleanup_interval: Duration::from_secs(60),
            inactivity_timeout: Duration::from_secs(30 * 60),
            browser_idle_timeout: launch::idle_browser_grace(cfg!(target_os = "macos")),
            rest_after: Duration::from_secs(30),
            default_viewport: Viewport { width: 1280, height: 720 },
            screenshot_quality: 70,
            allow_all_schemes: std::env::var("BROWSER_ALLOW_ALL_SCHEMES").is_ok_and(|v| v == "1"),
            remote_pc: None,
        }
    }
}

/// 19222 in production; a server on another port gets its own.
pub fn default_cdp_port(env: impl Fn(&str) -> Option<String>) -> u16 {
    if let Some(p) = env("TOPICS_CDP_PORT").and_then(|v| v.parse::<u16>().ok()).filter(|p| *p > 0) {
        return p;
    }
    let port = env("BUN_PORT").filter(|v| !v.is_empty()).or_else(|| env("PORT")).and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
    if port == 0 || port == 3333 { 19222 } else { 19000 + (port % 1000) as u16 }
}

/// Runs in the page: a field somebody changed and has not sent. A frame that cannot
/// be read counts as one.
const HAS_UNSENT_TEXT: &str = r#"(() => { const dirty = (doc) => [...doc.querySelectorAll('input,textarea')].some((e) =>
    !['hidden','submit','button','checkbox','radio','file','reset','image'].includes(e.type) && e.value !== e.defaultValue)
  || [...doc.querySelectorAll('[contenteditable=""],[contenteditable="true"]')].some((e) => e.textContent.trim() !== '')
  || [...doc.querySelectorAll('iframe')].some((f) => !f.contentDocument || dirty(f.contentDocument));
  return dirty(document); })()"#;

/// `(context id, url, viewport)`.
pub type NavigateHook = Arc<dyn Fn(&str, &str, Viewport) + Send + Sync>;
pub type ResolveHook = Arc<dyn Fn(&str) -> Result<Option<String>, String> + Send + Sync>;
/// `(context id, rrweb event)`.
pub type RewriteHook = Arc<dyn Fn(&str, &mut Value) + Send + Sync>;
pub type BeforeOpenHook = Arc<dyn Fn(String) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send + Sync>;

/// What the server around the engine decides.
#[derive(Clone)]
pub struct EngineHooks {
    /// A message for the viewers of one context (`/ws/browser/:id`).
    pub broadcast: Publish,
    pub on_navigate: NavigateHook,
    pub on_destroy: Arc<dyn Fn(&str) + Send + Sync>,
    /// Local paths become a url the server serves; `Err` is the refusal.
    pub resolve_url: ResolveHook,
    /// DOM mirror events, rewritten for a viewer that cannot reach the page's hosts.
    pub rewrite_dom_event: RewriteHook,
    /// Run before a context of our own is created and its saved state read.
    pub before_open: BeforeOpenHook,
    /// The page of a context was rebuilt on the other engine: put its viewers on it.
    pub on_rebuilt: Arc<dyn Fn(&str) + Send + Sync>,
    /// Is any viewer attached to this context? Such a page is never closed for room.
    pub is_watched: Arc<dyn Fn(&str) -> bool + Send + Sync>,
}

impl Default for EngineHooks {
    fn default() -> Self {
        Self {
            broadcast: Arc::new(|_, _| {}),
            on_navigate: Arc::new(|_, _, _| {}),
            on_destroy: Arc::new(|_| {}),
            resolve_url: Arc::new(|url| {
                let local = url.trim();
                if local.starts_with('/') && !local.starts_with("/api/media?path=") || local.to_ascii_lowercase().starts_with("file:") {
                    Err("local files can't be served: this server has no media allowlist wired".into())
                } else {
                    Ok(None)
                }
            }),
            rewrite_dom_event: Arc::new(|_, _| {}),
            before_open: Arc::new(|_| Box::pin(async {})),
            on_rebuilt: Arc::new(|_| {}),
            is_watched: Arc::new(|_| false),
        }
    }
}

#[derive(Default)]
struct Registry {
    contexts: HashMap<String, Arc<Context>>,
    viewport_hints: HashMap<String, (Viewport, f64)>,
    engine_hints: HashMap<String, EngineKind>,
    agent_actions: HashMap<String, String>,
    creating: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    last_activity: u64,
    /// Contexts that opened a loopback address the PC cannot reach: they stay here.
    local: std::collections::HashSet<String>,
    /// Pages an agent is driving right now: never closed to make room.
    agent_driven: std::collections::HashSet<String>,
}

pub struct ChromiumEngine {
    cfg: EngineConfig,
    hooks: EngineHooks,
    store: StateStore,
    flights: NavFlights,
    inner: Mutex<Registry>,
    browser: tokio::sync::Mutex<Option<Arc<Launched>>>,
    /// The second engine, always on this machine, for the contexts in `local`.
    local_browser: tokio::sync::Mutex<Option<Arc<Launched>>>,
    launched: AtomicBool,
    next_viewer: AtomicU64,
    closed: AtomicBool,
    me: Weak<ChromiumEngine>,
}

/// Retina at most: three would quadruple the frames.
pub fn clamp_dsf(dsf: Option<f64>) -> f64 {
    match dsf {
        Some(d) if d.is_finite() && d >= 1.0 => d.min(2.0),
        _ => 1.0,
    }
}

fn platform_ua(version: &str) -> Option<(String, &'static str)> {
    // `Browser.getVersion` says "HeadlessChrome/149.0…".
    let number = version.rsplit('/').next()?;
    let major = number.split_once('.')?.0;
    major.chars().all(|c| c.is_ascii_digit()).then_some(())?;
    let (os, platform) = if cfg!(target_os = "macos") {
        ("Macintosh; Intel Mac OS X 10_15_7", "macOS")
    } else if cfg!(windows) {
        ("Windows NT 10.0; Win64; x64", "Windows")
    } else {
        ("X11; Linux x86_64", "Linux")
    };
    Some((format!("Mozilla/5.0 ({os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36"), platform))
}

async fn apply_viewport(page: &Page, size: Viewport, dsf: f64) -> EngineResult<()> {
    let Viewport { width, height } = size;
    page.send(
        "Emulation.setDeviceMetricsOverride",
        json!({ "mobile": false, "width": width, "height": height, "screenWidth": width, "screenHeight": height,
                "deviceScaleFactor": dsf, "screenOrientation": { "angle": 0, "type": "landscapePrimary" } }),
    )
    .await
    .map(|_| ())
}

fn cast_params(o: &ScreencastOptions, size: Viewport, dsf: f64) -> Value {
    json!({
        "format": if o.format == ImageFormat::Png { "png" } else { "jpeg" },
        "quality": o.quality.unwrap_or(if dsf > 1.0 { 60 } else { 70 }),
        "maxWidth": o.max_width.unwrap_or((f64::from(size.width) * dsf).round() as u32),
        "maxHeight": o.max_height.unwrap_or((f64::from(size.height) * dsf).round() as u32),
        "everyNthFrame": o.every_nth_frame.unwrap_or(2),
    })
}

/// A dedicated tab that serves an empty document for any origin, so storage can
/// be read or written without loading the site. The caller closes it.
async fn open_blank_tab(conn: &Arc<Connection>, browser_context: Option<&str>) -> EngineResult<(Page, mpsc::UnboundedReceiver<Event>)> {
    let (page, events) = open_tab(conn, browser_context).await?;
    // A site's service worker answers before `Fetch` is asked: without the bypass the real site opened in this tab, ran
    // there, and held the storage being written.
    let ready = async {
        page.send("Network.enable", json!({})).await?;
        page.send("Network.setBypassServiceWorker", json!({ "bypass": true })).await?;
        page.send("Fetch.enable", json!({ "patterns": [{ "urlPattern": "*" }] })).await
    };
    if let Err(e) = ready.await {
        close_tab(&page).await;
        return Err(e);
    }
    Ok((page, events))
}

async fn close_tab(page: &Page) {
    let _ = page.conn.call(None, "Target.closeTarget", json!({ "targetId": page.target_id })).await;
}

/// Navigate a blank tab to `origin`, fulfilling whatever it asks for.
async fn visit(page: &Page, events: &mut mpsc::UnboundedReceiver<Event>, origin: &str) -> EngineResult<()> {
    let navigate = page.send("Page.navigate", json!({ "url": origin }));
    tokio::pin!(navigate);
    let mut navigated = false;
    let deadline = tokio::time::sleep(Duration::from_secs(10));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            res = &mut navigate, if !navigated => { res?; navigated = true; }
            event = events.recv() => {
                let Some(event) = event else { return Err(err("page closed")) };
                if event.method == "Fetch.requestPaused" {
                    let id = event.params["requestId"].clone();
                    page.send("Fetch.fulfillRequest", json!({ "requestId": id, "responseCode": 200, "responseHeaders": [{ "name": "content-type", "value": "text/html" }], "body": EMPTY_DOCUMENT })).await?;
                } else if event.method == "Page.domContentEventFired" {
                    return Ok(());
                }
            }
            () = &mut deadline => return Err(err(format!("timeout loading {origin}"))),
        }
    }
}

async fn open_tab(conn: &Arc<Connection>, browser_context: Option<&str>) -> EngineResult<(Page, mpsc::UnboundedReceiver<Event>)> {
    let mut params = json!({ "url": "about:blank" });
    if let Some(c) = browser_context {
        params["browserContextId"] = json!(c);
    }
    let target = conn.call(None, "Target.createTarget", params).await?;
    let target = target["targetId"].as_str().ok_or_else(|| err("no targetId"))?.to_owned();
    let attached = conn.call(None, "Target.attachToTarget", json!({ "targetId": target, "flatten": true })).await?;
    let session = attached["sessionId"].as_str().ok_or_else(|| err("no sessionId"))?.to_owned();
    let events = conn.subscribe(&session);
    let tree = conn.call(Some(&session), "Page.getFrameTree", json!({})).await?;
    let frame = tree.pointer("/frameTree/frame/id").and_then(Value::as_str).unwrap_or(&target).to_owned();
    let page = Page::new(conn.clone(), session, target, frame);
    page.send("Page.enable", json!({})).await?;
    Ok((page, events))
}

fn collect_script(expression: &str) -> String {
    format!("(async () => {{ const module = {{}};\n{STORAGE_SCRIPT}\nconst script = new (module.exports.StorageScript())(false); return {expression}; }})()")
}

/// `context.storageState({indexedDB: true})`.
async fn storage_state(ctx: &Context) -> EngineResult<Value> {
    let conn = ctx.connection();
    let mut params = json!({});
    if let Some(c) = ctx.browser_context() {
        params["browserContextId"] = json!(c);
    }
    let raw = conn.call(None, "Storage.getCookies", params).await?;
    let cookies: Vec<Value> = raw["cookies"].as_array().into_iter().flatten().map(playwright_cookie).collect();
    let mut wanted: Vec<String> = lock(&ctx.data).origins.iter().cloned().collect();
    let mut found: Vec<(String, Value)> = Vec::new();
    let collect = collect_script("script.collect(true)");
    // The open page first: its storage is read in place.
    if let Ok(Some(Value::String(current))) = ctx.page.eval_json("location.origin").await {
        if let Some(at) = wanted.iter().position(|o| *o == current) {
            if let Ok(Some(got)) = ctx.page.eval_json(&collect).await {
                found.push((current, got));
                wanted.remove(at);
            }
        }
    }
    if !wanted.is_empty() {
        let (page, mut events) = open_blank_tab(conn, ctx.browser_context()).await?;
        let mut outcome = Ok(());
        for origin in &wanted {
            let read = match visit(&page, &mut events, origin).await {
                Ok(()) => page.eval_json(&collect).await,
                Err(e) => Err(e),
            };
            match read {
                Ok(got) => found.extend(got.map(|g| (origin.clone(), g))),
                Err(e) => {
                    outcome = Err(e);
                    break;
                }
            }
        }
        close_tab(&page).await;
        outcome?;
    }
    let mut origins = Vec::new();
    for (origin, got) in found {
        if ["localStorage", "indexedDB"].iter().any(|k| got[*k].as_array().is_some_and(|a| !a.is_empty())) {
            let mut entry = json!({ "origin": origin, "localStorage": got["localStorage"] });
            if !got["indexedDB"].is_null() {
                entry["indexedDB"] = got["indexedDB"].clone();
            }
            origins.push(entry);
        }
    }
    Ok(json!({ "cookies": cookies, "origins": origins }))
}

fn playwright_cookie(c: &Value) -> Value {
    let mut out = json!({
        "name": c["name"], "value": c["value"], "domain": c["domain"], "path": c["path"],
        "expires": c["expires"], "httpOnly": c["httpOnly"], "secure": c["secure"],
        "sameSite": c.get("sameSite").cloned().unwrap_or(json!("Lax")),
    });
    if let Some(key) = c.get("partitionKey") {
        out["partitionKey"] = key["topLevelSite"].clone();
        out["_crHasCrossSiteAncestor"] = key["hasCrossSiteAncestor"].clone();
    }
    out
}

async fn add_cookies(conn: &Connection, browser_context: Option<&str>, cookies: &[Value]) -> EngineResult<()> {
    if cookies.is_empty() {
        return Ok(());
    }
    let cookies: Vec<Value> = cookies
        .iter()
        .map(|c| {
            let mut c = c.clone();
            if let Some(o) = c.as_object_mut() {
                // A session cookie has no expiry over CDP.
                if o.get("expires").and_then(Value::as_f64) == Some(-1.0) {
                    o.remove("expires");
                }
                let ancestor = o.remove("_crHasCrossSiteAncestor");
                if let Some(site) = o.remove("partitionKey") {
                    o.insert("partitionKey".into(), json!({ "topLevelSite": site, "hasCrossSiteAncestor": ancestor.unwrap_or(json!(false)) }));
                }
            }
            c
        })
        .collect();
    let mut params = json!({ "cookies": cookies });
    if let Some(c) = browser_context {
        params["browserContextId"] = json!(c);
    }
    conn.call(None, "Storage.setCookies", params).await.map(|_| ())
}

async fn restore_origins(conn: &Arc<Connection>, browser_context: Option<&str>, origins: &[Value]) -> EngineResult<()> {
    if origins.is_empty() {
        return Ok(());
    }
    let (page, mut events) = open_blank_tab(conn, browser_context).await?;
    let mut outcome = Ok(());
    for entry in origins {
        let Some(origin) = entry["origin"].as_str() else { continue };
        outcome = match visit(&page, &mut events, origin).await {
            Ok(()) => {
                // The script deletes the site's databases and waits for them: a popup or a worker holding one open would
                // keep it waiting for ever. This closes them whoever holds them.
                let _ = page.send("Storage.clearDataForOrigin", json!({ "origin": origin, "storageTypes": "indexeddb" })).await;
                page.eval_json(&collect_script(&format!("script.restore({entry})"))).await.map(drop)
            }
            Err(e) => Err(e),
        };
        if outcome.is_err() {
            break;
        }
    }
    close_tab(&page).await;
    outcome
}

// ── Page events ──

fn resource_type(t: &str) -> String {
    match t {
        "XHR" => "xhr".into(),
        "TextTrack" => "texttrack".into(),
        "EventSource" => "eventsource".into(),
        "WebSocket" => "websocket".into(),
        other => other.to_ascii_lowercase(),
    }
}

/// `ConsoleMessage.text()`: the previews of the arguments, space separated.
fn console_text(args: &Value) -> String {
    let preview = |a: &Value| -> String {
        if a["type"] == "undefined" {
            return "undefined".into();
        }
        if let Some(v) = a.get("value") {
            return v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string());
        }
        if let Some(v) = a.get("unserializableValue").and_then(Value::as_str) {
            return v.to_owned();
        }
        let props = a.pointer("/preview/properties").and_then(Value::as_array);
        if let Some(props) = props {
            if a["description"] == "Object" {
                let tokens: Vec<String> = props.iter().map(|p| format!("{}: {}", p["name"].as_str().unwrap_or(""), p["value"].as_str().unwrap_or(""))).collect();
                return format!("{{{}}}", tokens.join(", "));
            }
            if a["subtype"] == "array" {
                let tokens: Vec<&str> = props.iter().filter(|p| p["name"].as_str().is_some_and(|n| n.parse::<u32>().is_ok())).filter_map(|p| p["value"].as_str()).collect();
                return format!("[{}]", tokens.join(", "));
            }
        }
        a["description"].as_str().unwrap_or("").to_owned()
    };
    args.as_array().into_iter().flatten().map(preview).collect::<Vec<_>>().join(" ")
}

impl ChromiumEngine {
    pub fn new(cfg: EngineConfig, hooks: EngineHooks) -> Arc<Self> {
        for dir in [cfg.app_data_dir.join("workspace/topics-app/.browser-cookies"), cfg.app_data_dir.join("media/browser/downloads")] {
            let _ = std::fs::create_dir_all(dir);
        }
        let store = StateStore::new(cfg.data_dir.clone());
        let flights = NavFlights::new(hooks.broadcast.clone());
        let engine = Arc::new_cyclic(|me| Self {
            cfg,
            hooks,
            store,
            flights,
            inner: Mutex::new(Registry { last_activity: now_ms(), ..Registry::default() }),
            browser: Default::default(),
            local_browser: Default::default(),
            launched: AtomicBool::new(false),
            next_viewer: AtomicU64::new(1),
            closed: AtomicBool::new(false),
            me: me.clone(),
        });
        engine.start_reaper();
        engine
    }

    /// Kill what a server that died uncleanly left behind. Only the server that
    /// owns the browsers calls it, and before the first launch.
    pub fn sweep_orphans_at_boot(&self) {
        sweep::reap_at_boot();
    }

    fn arc(&self) -> EngineResult<Arc<Self>> {
        self.me.upgrade().ok_or_else(|| err("the browser engine is shutting down"))
    }

    fn get(&self, id: &str) -> Option<Arc<Context>> {
        lock(&self.inner).contexts.get(id).cloned()
    }

    fn broadcast(&self, id: &str, message: Value) {
        (self.hooks.broadcast)(id, message);
    }

    // ── Browser ──

    /// Download events arrive on the browser session, not on the page's.
    fn watch_downloads(&self, conn: &Arc<Connection>) {
        let mut events = conn.subscribe_root();
        let me = self.me.clone();
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                let Some(engine) = me.upgrade() else { break };
                engine.download_event(event);
            }
        });
    }

    /// Rebuilt part by part, so that Windows gets backslashes only: Chromium is
    /// handed this as `downloadPath`, and takes it as written.
    fn downloads_dir(&self) -> std::path::PathBuf {
        self.cfg.app_data_dir.join("media/browser/downloads").components().collect()
    }

    fn download_event(&self, event: Event) {
        let p = &event.params;
        let guid = p["guid"].as_str().unwrap_or("").to_owned();
        let dir = self.downloads_dir();
        let contexts: Vec<Arc<Context>> = lock(&self.inner).contexts.values().cloned().collect();
        match event.method.as_str() {
            "Browser.downloadWillBegin" => {
                let frame = p["frameId"].as_str().unwrap_or("");
                let Some(ctx) = contexts.iter().find(|c| c.page.frame_id == frame || lock(&c.data).frames.contains(frame)) else { return };
                let raw = p["suggestedFilename"].as_str().filter(|n| !n.is_empty()).unwrap_or("download").to_owned();
                let safe = |s: &str| -> String {
                    let mut out = String::new();
                    for c in s.chars() {
                        if c.is_ascii_alphanumeric() || "_.-".contains(c) {
                            out.push(c);
                        } else if !out.ends_with('_') {
                            out.push('_');
                        }
                    }
                    out
                };
                let name = safe(&raw);
                let stamped = format!("{}__{}__{}", safe(&ctx.id), now_ms(), &name[name.len().saturating_sub(120)..]);
                let href = format!("/media/browser/downloads/{stamped}");
                lock(&ctx.data).downloads.insert(guid, (raw.clone(), href.clone(), dir.join(&stamped)));
                self.broadcast(&ctx.id, json!({ "type": "download", "filename": raw, "href": href, "state": "started" }));
            }
            "Browser.downloadProgress" => {
                let done = p["state"].as_str().unwrap_or("");
                if done == "inProgress" {
                    return;
                }
                for ctx in contexts {
                    let Some((raw, href, dest)) = lock(&ctx.data).downloads.remove(&guid) else { continue };
                    let saved = done == "completed" && std::fs::rename(dir.join(&guid), &dest).is_ok();
                    let mut msg = json!({ "type": "download", "filename": raw, "href": href });
                    if saved {
                        if let Ok(meta) = std::fs::metadata(&dest) {
                            msg["size"] = json!(meta.len());
                        }
                    }
                    msg["state"] = json!(if saved { "completed" } else { "failed" });
                    self.broadcast(&ctx.id, msg);
                }
            }
            _ => {}
        }
    }

    // ── Context lifecycle ──

    async fn creation_lock(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        lock(&self.inner).creating.entry(id.to_owned()).or_default().clone()
    }

    async fn create(&self, id: &str, opts: CreateOptions) -> EngineResult<()> {
        // The first caller's options win: every racer wants this pane's context.
        let gate = self.creation_lock(id).await;
        let _held = gate.lock().await;
        let full = {
            let inner = lock(&self.inner);
            if inner.contexts.contains_key(id) {
                return Ok(());
            }
            inner.contexts.len() >= self.cfg.max_contexts
        };
        if full && !self.evict_one().await {
            return Err(err(format!("Max contexts ({}) reached", self.cfg.max_contexts)));
        }
        let (kind, hint) = {
            let inner = lock(&self.inner);
            (inner.engine_hints.get(id).cloned().unwrap_or(opts.engine.clone()), inner.viewport_hints.get(id).copied())
        };
        let ctx = match &kind {
            EngineKind::Chromium { cdp_endpoint } => self.open_sidecar(id, cdp_endpoint).await?,
            EngineKind::Default => self.open_own(id, &opts, hint).await?,
        };
        {
            let mut inner = lock(&self.inner);
            inner.last_activity = now_ms();
            inner.contexts.insert(id.to_owned(), ctx.clone());
        }
        if !ctx.is_sidecar() {
            self.restore_last_url(&ctx).await;
            if ctx.persist_cookies {
                self.load_cookie_file(&ctx).await;
            }
        }
        Ok(())
    }

    async fn open_sidecar(&self, id: &str, endpoint: &str) -> EngineResult<Arc<Context>> {
        let conn = Connection::websocket(endpoint).await?;
        let (page, events) = match open_tab(&conn, None).await {
            Ok(v) => v,
            Err(e) => {
                conn.close();
                return Err(e);
            }
        };
        self.watch_downloads(&conn);
        self.finish_context(id, page, events, Owner::Sidecar, None, 1.0, false).await
    }

    async fn open_own(&self, id: &str, opts: &CreateOptions, hint: Option<(Viewport, f64)>) -> EngineResult<Arc<Context>> {
        // A context coming back after a reap or a restart reopens its last url.
        if let Some(url) = self.store.load_last_url(id) {
            self.expect(id, &url);
        }
        let local = lock(&self.inner).local.contains(id);
        let browser = self.ensure_browser(local).await?;
        let conn = browser.connection.clone();
        let size = hint.map(|h| h.0).or(opts.viewport).unwrap_or(self.cfg.default_viewport);
        let dsf = clamp_dsf(hint.map(|h| h.1).or(opts.device_scale_factor));
        (self.hooks.before_open)(id.to_owned()).await;
        let persisted = state::restorable_state(self.store.with_shared_sessions(self.store.load_storage_state(id)));
        let made = conn.call(None, "Target.createBrowserContext", json!({ "disposeOnDetach": true })).await?;
        let context = made["browserContextId"].as_str().ok_or_else(|| err("no browserContextId"))?.to_owned();
        let built = async {
            let downloads = self.downloads_dir();
            // On the PC the file would stay on the PC: refused, and the pane says it failed.
            let behavior = if browser.is_on_pc() {
                json!({ "behavior": "deny", "browserContextId": context, "eventsEnabled": true })
            } else {
                json!({ "behavior": "allowAndName", "browserContextId": context, "downloadPath": downloads, "eventsEnabled": true })
            };
            conn.call(None, "Browser.setDownloadBehavior", behavior).await?;
            if let Some(state) = &persisted {
                if let Some(cookies) = state["cookies"].as_array() {
                    add_cookies(&conn, Some(&context), cookies).await?;
                }
                if let Some(origins) = state["origins"].as_array() {
                    restore_origins(&conn, Some(&context), origins).await?;
                }
            }
            let (page, events) = open_tab(&conn, Some(&context)).await?;
            apply_viewport(&page, size, dsf).await?;
            page.send("Emulation.setFocusEmulationEnabled", json!({ "enabled": true })).await?;
            page.send("Emulation.setEmulatedMedia", json!({ "media": "", "features": [
                { "name": "prefers-color-scheme", "value": "light" }, { "name": "prefers-reduced-motion", "value": "no-preference" },
                { "name": "forced-colors", "value": "none" }, { "name": "prefers-contrast", "value": "no-preference" } ] }))
                .await?;
            let version = conn.call(None, "Browser.getVersion", json!({})).await?;
            if let Some((ua, platform)) = version["product"].as_str().and_then(platform_ua) {
                page.send("Network.setUserAgentOverride", json!({ "userAgent": ua, "userAgentMetadata": {
                    "mobile": false, "model": "", "architecture": "x86", "platform": platform, "platformVersion": "" } }))
                    .await?;
            }
            EngineResult::Ok((page, events))
        }
        .await;
        let (page, events) = match built {
            Ok(v) => v,
            Err(e) => {
                let _ = conn.call(None, "Target.disposeBrowserContext", json!({ "browserContextId": context })).await;
                return Err(e);
            }
        };
        let origins: Vec<String> = persisted.iter().flat_map(|s| s["origins"].as_array().into_iter().flatten()).filter_map(|o| o["origin"].as_str().map(str::to_owned)).collect();
        let ctx = self.finish_context(id, page, events, Owner::Ours { browser, context }, Some(size), dsf, opts.persist_cookies).await?;
        lock(&ctx.data).origins.extend(origins);
        Ok(ctx)
    }

    #[allow(clippy::too_many_arguments)]
    async fn finish_context(
        &self,
        id: &str,
        page: Page,
        events: mpsc::UnboundedReceiver<Event>,
        owner: Owner,
        viewport: Option<Viewport>,
        dsf: f64,
        persist_cookies: bool,
    ) -> EngineResult<Arc<Context>> {
        let mut data = Data::new(now_ms());
        data.created_at = state::iso_now();
        data.viewport = viewport;
        let ctx = Arc::new(Context {
            id: id.to_owned(),
            page,
            owner,
            data: Mutex::new(data),
            cast: Default::default(),
            casting: AtomicBool::new(false),
            device_scale_factor: dsf,
            persist_cookies,
            history_lock: Default::default(),
            dom_bound: AtomicBool::new(false),
            dom_emit: AtomicBool::new(false),
            saved_activity: AtomicU64::new(0),
        });
        self.listen(&ctx, events);
        ctx.page.send("Runtime.enable", json!({})).await?;
        ctx.page.send("Page.setLifecycleEventsEnabled", json!({ "enabled": true })).await?;
        ctx.page.send("Network.enable", json!({})).await?;
        ctx.page.send("Log.enable", json!({})).await?;
        ctx.saved_activity.store(lock(&ctx.data).last_activity, Ordering::SeqCst);
        Ok(ctx)
    }

    /// Reopen where this context last was.
    async fn restore_last_url(&self, ctx: &Arc<Context>) {
        let Some(url) = self.store.load_last_url(&ctx.id) else { return };
        match ctx.page.goto(&url, Duration::from_secs(8), true).await {
            Ok(()) => lock(&ctx.data).url = url,
            Err(e) if state::should_forget_last_url(&url, &e.0) => {
                self.store.clear_last_url(&ctx.id);
                eprintln!("[browser] last-url {url} is a dead private host, forgotten for {}: {e}", ctx.id);
            }
            Err(e) => eprintln!("[browser] last-url restore failed for {}: {e}", ctx.id),
        }
    }

    fn listen(&self, ctx: &Arc<Context>, mut events: mpsc::UnboundedReceiver<Event>) {
        let me = self.me.clone();
        let weak = Arc::downgrade(ctx);
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                let (Some(engine), Some(ctx)) = (me.upgrade(), weak.upgrade()) else { return };
                engine.page_event(&ctx, event).await;
            }
            // The page, the context or the whole browser is gone.
            if let Some(ctx) = weak.upgrade() {
                ctx.page.closed.store(true, Ordering::SeqCst);
                ctx.cast.lock().await.viewers.clear();
            }
        });
    }

    /// Never wait here for something that needs the next event.
    async fn page_event(&self, ctx: &Arc<Context>, event: Event) {
        let p = event.params;
        let page = &ctx.page;
        match event.method.as_str() {
            "Page.screencastFrame" => {
                // Ack first: the browser holds the next frame until then.
                drop(page.conn.post(Some(&page.session), "Page.screencastFrameAck", json!({ "sessionId": p["sessionId"] })));
                let Some(data) = p["data"].as_str() else { return };
                let meta = &p["metadata"];
                let frame = Frame {
                    data: data.into(),
                    metadata: FrameMetadata {
                        timestamp: meta["timestamp"].as_f64().unwrap_or_else(|| now_ms() as f64),
                        page_scale_factor: meta["pageScaleFactor"].as_f64(),
                        device_width: meta["deviceWidth"].as_f64(),
                        device_height: meta["deviceHeight"].as_f64(),
                    },
                };
                // A slow viewer drops frames, it does not delay the others.
                ctx.cast.lock().await.viewers.retain(|(_, tx)| !matches!(tx.try_send(frame.clone()), Err(mpsc::error::TrySendError::Closed(_))));
            }
            "Page.lifecycleEvent" if p["frameId"] == page.frame_id.as_str() => {
                let (loader, name) = (p["loaderId"].as_str().unwrap_or("").to_owned(), p["name"].as_str().unwrap_or("").to_owned());
                if name == "init" {
                    page.idle.store(false, Ordering::SeqCst);
                } else if name == "networkIdle" {
                    page.idle.store(true, Ordering::SeqCst);
                }
                let _ = page.signals.send(NavSignal::Lifecycle { loader, name });
            }
            "Page.frameAttached" => {
                lock(&ctx.data).frames.insert(p["frameId"].as_str().unwrap_or("").to_owned());
            }
            "Page.frameNavigated" => {
                let frame = &p["frame"];
                let origin = frame["securityOrigin"].as_str().unwrap_or("");
                let main = frame["id"] == page.frame_id.as_str();
                {
                    let mut data = lock(&ctx.data);
                    if state::is_web_url(origin) {
                        data.origins.insert(origin.to_owned());
                    }
                    if main {
                        // An error page reports the address that could not be reached.
                        let url = frame["unreachableUrl"].as_str().or_else(|| frame["url"].as_str()).unwrap_or("");
                        data.url = format!("{url}{}", frame["urlFragment"].as_str().unwrap_or(""));
                    }
                }
                if main {
                    page.forget_world().await;
                    self.publish_history(ctx);
                }
            }
            "Page.navigatedWithinDocument" if p["frameId"] == page.frame_id.as_str() => {
                lock(&ctx.data).url = p["url"].as_str().unwrap_or("").to_owned();
                let _ = page.signals.send(NavSignal::WithinDocument);
                self.publish_history(ctx);
            }
            "Page.loadEventFired" => {
                if let Ok(engine) = self.arc() {
                    let ctx = ctx.clone();
                    tokio::spawn(async move { engine.on_load(&ctx).await });
                }
            }
            "Page.javascriptDialogOpening" => {
                let kind = p["type"].as_str().unwrap_or("").to_owned();
                let accept = kind == "beforeunload";
                let message = p["message"].as_str().unwrap_or("").to_owned();
                lock(&ctx.data).dialog = Some(DialogInfo { kind, message, at: now_ms(), handled: if accept { "accept" } else { "dismiss" }.into() });
                drop(page.conn.post(Some(&page.session), "Page.handleJavaScriptDialog", json!({ "accept": accept })));
            }
            "Runtime.consoleAPICalled" => {
                let kind = match p["type"].as_str().unwrap_or("log") {
                    "warn" => "warning",
                    other => other,
                };
                self.console(ctx, kind, console_text(&p["args"]));
            }
            "Log.entryAdded" if p.pointer("/entry/source") != Some(&json!("worker")) => {
                let level = p.pointer("/entry/level").and_then(Value::as_str).unwrap_or("info");
                let text = p.pointer("/entry/text").and_then(Value::as_str).unwrap_or("").to_owned();
                self.console(ctx, level, text);
            }
            "Network.requestWillBeSent" => {
                let id = p["requestId"].as_str().unwrap_or("");
                let mut data = lock(&ctx.data);
                if let Some(status) = p.pointer("/redirectResponse/status").and_then(Value::as_i64) {
                    data.request_done(id, Some(status), None);
                }
                let url = p.pointer("/request/url").and_then(Value::as_str).unwrap_or("");
                // Chromium asks for the icon by itself: Playwright, which Bun reads, hides it.
                if !url.starts_with("data:") && !url.ends_with("/favicon.ico") {
                    let method = p.pointer("/request/method").and_then(Value::as_str).unwrap_or("GET");
                    data.request_started(id, method, url, &resource_type(p["type"].as_str().unwrap_or("other")));
                }
            }
            "Network.responseReceived" => {
                lock(&ctx.data).request_done(p["requestId"].as_str().unwrap_or(""), p.pointer("/response/status").and_then(Value::as_i64), None);
            }
            "Network.loadingFailed" => {
                let why = p["errorText"].as_str().filter(|e| !e.is_empty()).unwrap_or("request failed").to_owned();
                lock(&ctx.data).request_done(p["requestId"].as_str().unwrap_or(""), None, Some(why));
            }
            "Runtime.bindingCalled" if p["name"] == "__rrwebEmit" => self.dom_event(ctx, p["payload"].as_str().unwrap_or("")),
            "Inspector.targetCrashed" => page.closed.store(true, Ordering::SeqCst),
            _ => {}
        }
    }

    fn console(&self, ctx: &Context, kind: &str, text: String) {
        let level = match kind {
            "error" => "error",
            "warning" => "warn",
            _ => "log",
        };
        let page_url = {
            let mut data = lock(&ctx.data);
            let now = now_ms();
            data.console.push_back(ConsoleMessage { level: kind.to_owned(), text: text.clone(), timestamp: now });
            if data.console.len() > MAX_CONSOLE {
                data.console.pop_front();
            }
            if level == "log" && !data.take_console_token(now) {
                return;
            }
            data.url.clone()
        };
        let (cut, total) = utf16_cut(&text, 2000);
        let shown = if total > 2000 { format!("{cut}…") } else { text.clone() };
        self.broadcast(&ctx.id, json!({ "type": "console", "level": level, "text": shown, "pageUrl": page_url }));
    }

    async fn history_flags(&self, ctx: &Context) -> Option<(bool, bool)> {
        let history = ctx.page.send("Page.getNavigationHistory", json!({})).await.ok()?;
        let index = history["currentIndex"].as_i64()?;
        let len = history["entries"].as_array()?.len() as i64;
        let valid = index >= 0 && index < len;
        let flags = (valid && index > 0, valid && index < len - 1);
        lock(&ctx.data).history = Some(flags);
        Some(flags)
    }

    /// The arrows of the pane, sent only when they or the url changed.
    fn publish_history(&self, ctx: &Arc<Context>) {
        let Ok(engine) = self.arc() else { return };
        let ctx = ctx.clone();
        tokio::spawn(async move {
            let _one = ctx.history_lock.lock().await;
            let Some((back, forward)) = engine.history_flags(&ctx).await else { return };
            let update = {
                let mut data = lock(&ctx.data);
                let url = if state::is_web_url(&data.url) { data.url.clone() } else { String::new() };
                let update = (url, back, forward);
                if data.published_history.as_ref() == Some(&update) {
                    return;
                }
                data.published_history = Some(update.clone());
                update
            };
            engine.broadcast(&ctx.id, json!({ "type": "nav", "phase": "history", "url": update.0, "canGoBack": back, "canGoForward": forward }));
        });
    }

    async fn on_load(&self, ctx: &Arc<Context>) {
        let url = ctx.url();
        self.store.save_last_url(&ctx.id, &url);
        let title = ctx.page.title().await.unwrap_or_default();
        lock(&ctx.data).title = title;
        ctx.touch();
        // A restored or agent-driven navigation must reach the address bar too.
        if state::is_web_url(&url) {
            self.flights.note_loaded(&ctx.id);
            let mut msg = json!({ "type": "nav", "url": url, "phase": "response" });
            {
                let _one = ctx.history_lock.lock().await;
                if let Some((back, forward)) = self.history_flags(ctx).await {
                    lock(&ctx.data).published_history = Some((url.clone(), back, forward));
                    msg["canGoBack"] = json!(back);
                    msg["canGoForward"] = json!(forward);
                }
            }
            self.broadcast(&ctx.id, msg);
        }
        if ctx.dom_emitting() {
            if let Err(e) = self.start_recording(ctx).await {
                eprintln!("[browser] rrweb re-arm failed for {}: {e}", ctx.id);
            }
        }
    }

    // ── DOM co-browse ──

    fn dom_event(&self, ctx: &Context, payload: &str) {
        let Ok(mut message) = serde_json::from_str::<Value>(payload) else { return };
        match message["kind"].as_str() {
            Some("error") => eprintln!("[browser] rrweb in-page error for {}: {}", ctx.id, message["error"]),
            Some("event") if message["event"].is_object() => {
                let mut event = message["event"].take();
                (self.hooks.rewrite_dom_event)(&ctx.id, &mut event);
                lock(&ctx.data).dom.push(event.clone());
                if ctx.dom_emitting() {
                    self.broadcast(&ctx.id, json!({ "type": "dom_event", "event": event }));
                }
            }
            _ => {}
        }
    }

    /// Inject as the debugger, so the page's CSP does not apply.
    async fn start_recording(&self, ctx: &Arc<Context>) -> EngineResult<()> {
        let ctx = ctx.clone();
        let arm = tokio::spawn(async move {
            let source = RRWEB.split("\n//# sourceMappingURL=").next().unwrap_or(RRWEB);
            let bundle = format!("if(!(window.rrweb&&window.rrweb.record)){{\n{source}\n}}");
            for (i, script) in [bundle.as_str(), RECORD_START].into_iter().enumerate() {
                if i == 1 && !ctx.dom_emitting() {
                    break;
                }
                let res = ctx.page.send("Runtime.evaluate", json!({ "expression": script, "returnByValue": false, "awaitPromise": false })).await?;
                if let Some(d) = res.get("exceptionDetails") {
                    return Err(err(d.pointer("/exception/description").and_then(Value::as_str).unwrap_or("rrweb eval error")));
                }
            }
            Ok(())
        });
        // Past the bound the injection carries on by itself.
        match tokio::time::timeout(RECORDER_TIMEOUT, arm).await {
            Ok(Ok(done)) => done,
            Ok(Err(e)) => Err(err(e.to_string())),
            Err(_) => Err(err("recorder start timed out")),
        }
    }

    async fn wait_full_snapshot(ctx: &Context) -> bool {
        for _ in 0..40 {
            if lock(&ctx.data).dom.full.is_some() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        lock(&ctx.data).dom.full.is_some()
    }

    // ── Operations ──

    /// `getOrCreate`: a dead entry is dropped and built again.
    async fn live(&self, id: &str) -> EngineResult<Arc<Context>> {
        if let Some(ctx) = self.get(id) {
            if !ctx.is_dead() {
                ctx.touch();
                lock(&self.inner).last_activity = now_ms();
                // Input is posted, not sent: the page has to be awake before it.
                ctx.page.wake().await;
                return Ok(ctx);
            }
            self.forget(id);
        }
        self.create(id, CreateOptions::default()).await?;
        let ctx = self.get(id).ok_or_else(|| err("Target page, context or browser has been closed"))?;
        ctx.touch();
        lock(&self.inner).last_activity = now_ms();
        Ok(ctx)
    }

    fn forget(&self, id: &str) {
        {
            let mut inner = lock(&self.inner);
            inner.contexts.remove(id);
            inner.agent_actions.remove(id);
            inner.viewport_hints.remove(id);
        }
        self.flights.forget(id);
        (self.hooks.on_destroy)(id);
    }

    async fn save_state(&self, ctx: &Context) -> EngineResult<()> {
        let state = storage_state(ctx).await?;
        self.store.save_storage_state(&ctx.id, &state).map_err(|e| err(e.to_string()))?;
        self.store.publish_shared_sessions(&state);
        Ok(())
    }

    fn cookie_file(&self, id: &str) -> PathBuf {
        self.cfg.app_data_dir.join("workspace/topics-app/.browser-cookies").join(format!("{}.json", state::sanitize(id)))
    }

    async fn save_cookie_file(&self, ctx: &Context) {
        let Ok(state) = storage_state(ctx).await else { return };
        let body = serde_json::to_vec_pretty(&state["cookies"]).unwrap_or_default();
        if let Err(e) = std::fs::write(self.cookie_file(&ctx.id), body) {
            eprintln!("[browser] failed to save cookies for {}: {e}", ctx.id);
        }
    }

    async fn load_cookie_file(&self, ctx: &Context) {
        let Ok(raw) = std::fs::read(self.cookie_file(&ctx.id)) else { return };
        let done = match serde_json::from_slice::<Vec<Value>>(&raw) {
            Ok(cookies) => add_cookies(ctx.connection(), ctx.browser_context(), &cookies).await,
            Err(e) => Err(err(e.to_string())),
        };
        if let Err(e) = done {
            eprintln!("[browser] failed to load cookies for {}: {e}", ctx.id);
        }
    }

    /// Closes the page left alone longest, to make room: no viewer, no stream, no
    /// agent, idle for a while and nothing typed in it (BROWSER-LIMIT-01). Any doubt
    /// keeps it open. Its cookies and last url are saved by the destroy.
    async fn evict_one(&self) -> bool {
        let now = now_ms();
        let idle_for = self.cfg.evict_idle.as_millis() as u64;
        let mut idle: Vec<(u64, Arc<Context>)> = {
            let inner = lock(&self.inner);
            let kept = |c: &&Arc<Context>| !c.is_sidecar() && !inner.agent_driven.contains(&c.id) && !(self.hooks.is_watched)(&c.id);
            inner.contexts.values().filter(kept).map(|c| (lock(&c.data).last_activity, c.clone())).filter(|(at, _)| now.saturating_sub(*at) >= idle_for).collect()
        };
        idle.sort_by_key(|(at, _)| *at);
        for (_, ctx) in idle {
            if !ctx.cast.lock().await.viewers.is_empty() {
                continue;
            }
            if !matches!(ctx.page.eval_json(HAS_UNSENT_TEXT).await, Ok(Some(Value::Bool(false)))) {
                continue;
            }
            println!("[browser] page ceiling: closing unused context {}", ctx.id);
            self.destroy(&ctx.id).await;
            return true;
        }
        false
    }

    async fn destroy(&self, id: &str) {
        let Some(ctx) = self.get(id) else { return };
        lock(&self.inner).agent_driven.remove(id);
        self.stop_cast(&ctx, None).await;
        match &ctx.owner {
            // Close this pane's tab only: the profile keeps the rest.
            Owner::Sidecar => {
                let _ = ctx.connection().call(None, "Target.closeTarget", json!({ "targetId": ctx.page.target_id })).await;
                ctx.connection().close();
            }
            Owner::Ours { context, .. } => {
                if !ctx.is_dead() {
                    let save = async {
                        if let Err(e) = self.save_state(&ctx).await {
                            eprintln!("[browser] final state save failed for {id}: {e}");
                        }
                        if ctx.persist_cookies {
                            self.save_cookie_file(&ctx).await;
                        }
                    };
                    // A page whose storage does not answer is closed all the same.
                    if tokio::time::timeout(FINAL_SAVE, save).await.is_err() {
                        eprintln!("[browser] final state save of {id} did not end: the page is closed without it");
                    }
                }
                let _ = ctx.connection().call(None, "Target.disposeBrowserContext", json!({ "browserContextId": context })).await;
            }
        }
        ctx.page.closed.store(true, Ordering::SeqCst);
        self.forget(id);
    }

    fn start_reaper(&self) {
        let me = self.me.clone();
        let every = self.cfg.cleanup_interval;
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(every);
            tick.tick().await;
            loop {
                tick.tick().await;
                let Some(engine) = me.upgrade() else { return };
                if engine.closed.load(Ordering::SeqCst) {
                    return;
                }
                engine.sweep_idle().await;
            }
        });
        let me = self.me.clone();
        let every = self.cfg.rest_after.min(Duration::from_secs(5));
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(every);
            loop {
                tick.tick().await;
                let Some(engine) = me.upgrade() else { return };
                if engine.closed.load(Ordering::SeqCst) {
                    return;
                }
                engine.rest_unwatched().await;
            }
        });
        // Storage state every 30s, only where something happened.
        let me = self.me.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(30));
            tick.tick().await;
            loop {
                tick.tick().await;
                let Some(engine) = me.upgrade() else { return };
                if engine.closed.load(Ordering::SeqCst) {
                    return;
                }
                let contexts: Vec<Arc<Context>> = lock(&engine.inner).contexts.values().cloned().collect();
                for ctx in contexts.iter().filter(|c| !c.is_sidecar() && !c.is_dead()) {
                    let activity = lock(&ctx.data).last_activity;
                    if ctx.saved_activity.swap(activity, Ordering::SeqCst) == activity {
                        continue;
                    }
                    if let Err(e) = engine.save_state(ctx).await {
                        eprintln!("[browser] autosave failed for {}: {e}", ctx.id);
                    }
                }
            }
        });
    }

    /// A page nobody watches and nobody has used for a while stops running, and
    /// a browser with nothing watched goes to the macOS background band.
    async fn rest_unwatched(&self) {
        let contexts: Vec<Arc<Context>> = lock(&self.inner).contexts.values().cloned().collect();
        let rest_after = self.cfg.rest_after.as_millis() as u64;
        let mut browsers = std::collections::HashMap::new();
        for ctx in contexts.iter().filter(|c| !c.is_sidecar() && !c.is_dead()) {
            let watched = ctx.casting.load(Ordering::SeqCst) || (self.hooks.is_watched)(&ctx.id);
            if let Owner::Ours { browser, .. } = &ctx.owner {
                if let Some(pid) = browser.pid() {
                    browsers.entry(pid).or_insert_with(|| (browser.clone(), true)).1 &= !watched;
                }
            }
            if watched {
                ctx.page.wake().await;
            } else if now_ms().saturating_sub(lock(&ctx.data).last_activity) >= rest_after && !self.flights.in_flight(&ctx.id) {
                ctx.page.rest().await;
            }
        }
        for (pid, (browser, unwatched)) in browsers {
            // Only macOS can undo the demotion.
            if cfg!(target_os = "macos") && browser.background.swap(unwatched, Ordering::SeqCst) != unwatched {
                tokio::task::spawn_blocking(move || topics_server_shared::server::low_priority::set_background_tree(i64::from(pid), unwatched));
            }
        }
    }

    /// Close contexts nobody used for a while, then the browser with none left.
    /// A context somebody is watching is never idle: frames are not activity.
    pub async fn sweep_idle(&self) {
        let now = now_ms();
        let stale: Vec<String> = lock(&self.inner)
            .contexts
            .values()
            .filter(|c| !c.casting.load(Ordering::SeqCst))
            .filter(|c| now.saturating_sub(lock(&c.data).last_activity) > self.cfg.inactivity_timeout.as_millis() as u64)
            .map(|c| c.id.clone())
            .collect();
        for id in stale {
            eprintln!("[browser] auto-closing inactive context: {id}");
            self.destroy(&id).await;
        }
        let mut slot = self.browser.lock().await;
        let mut second = self.local_browser.lock().await;
        if slot.is_none() && second.is_none() {
            return;
        }
        let idle = {
            let inner = lock(&self.inner);
            // A creation in progress holds its gate.
            let creating = inner.creating.values().any(|g| g.try_lock().is_err());
            inner.contexts.values().all(|c| c.is_sidecar()) && !creating && now.saturating_sub(inner.last_activity) > self.cfg.browser_idle_timeout.as_millis() as u64
        };
        if idle {
            for browser in [slot.take(), second.take()].into_iter().flatten() {
                self.launched.store(false, Ordering::SeqCst);
                eprintln!("[browser] reaping idle Chromium, relaunches on demand");
                browser.close().await;
            }
        }
    }

    async fn stop_cast(&self, ctx: &Context, viewer: Option<u64>) {
        let mut cast = ctx.cast.lock().await;
        if let Some(viewer) = viewer {
            cast.viewers.retain(|v| v.0 != viewer);
            if !cast.viewers.is_empty() {
                return;
            }
        }
        cast.viewers.clear();
        ctx.casting.store(false, Ordering::SeqCst);
        if std::mem::take(&mut cast.running) && !ctx.is_dead() {
            if let Err(e) = ctx.page.send("Page.stopScreencast", json!({})).await {
                eprintln!("[browser] Page.stopScreencast failed for {}: {e}", ctx.id);
            }
        }
    }

    async fn current_viewport(&self, ctx: &Context) -> Viewport {
        if let Some(v) = lock(&ctx.data).viewport {
            return v;
        }
        let live = ctx.page.eval_json("({width:window.innerWidth,height:window.innerHeight})").await.ok().flatten();
        live.and_then(|v| serde_json::from_value::<Viewport>(v).ok()).filter(|v| v.width > 0 && v.height > 0).unwrap_or(self.cfg.default_viewport)
    }

    async fn after_history(&self, ctx: &Context) -> PageInfo {
        let title = ctx.page.title().await.unwrap_or_default();
        lock(&ctx.data).title.clone_from(&title);
        ctx.touch();
        PageInfo { url: ctx.url(), title }
    }

    async fn run_navigation(&self, id: &str, url: &str, timeout_ms: Option<u64>) -> EngineResult<NavResult> {
        let ctx = self.live(id).await?;
        let timeout = Duration::from_millis(timeout_ms.unwrap_or(30_000));
        let mut error = None;
        if let Err(e) = ctx.page.goto(url, timeout, false).await {
            let first = e.0.lines().next().unwrap_or("Navigation failed").to_owned();
            eprintln!("[browser] navigate warning for {id}: {first}");
            // On a timeout we stopped waiting and the page did not: cancel it.
            if first.contains("Timeout") {
                let _ = ctx.page.send("Page.stopLoading", json!({})).await;
            }
            error = Some(first);
        }
        let url = ctx.url();
        // The error page that replaces a failed load has no title of its own yet.
        let failed_load = error.as_deref().is_some_and(|e| e.contains("net::") && !e.contains("ERR_ABORTED"));
        let title = if failed_load { String::new() } else { ctx.page.title().await.unwrap_or_default() };
        let size = {
            let mut data = lock(&ctx.data);
            data.title.clone_from(&title);
            data.viewport.unwrap_or(self.cfg.default_viewport)
        };
        ctx.touch();
        (self.hooks.on_navigate)(id, &url, size);
        Ok(NavResult { url, title, error })
    }

    fn scheme_guard(&self, url: &str) -> EngineResult<String> {
        let url = (self.hooks.resolve_url)(url).map_err(|reason| err(format!("navigate: {reason}")))?.unwrap_or_else(|| url.to_owned());
        if self.cfg.allow_all_schemes {
            return Ok(url);
        }
        let parsed = url::Url::parse(&url).map_err(|_| err(format!("navigate: invalid URL \"{url}\"")))?;
        if !["http", "https", "about", "data"].contains(&parsed.scheme()) {
            return Err(err(format!("navigate: scheme \"{}:\" not allowed (http, https, about, data)", parsed.scheme())));
        }
        Ok(url)
    }

    /// Where the site data is read from: the live context when there is one.
    async fn read_site_data(&self, id: &str) -> (bool, Option<Arc<Context>>, Option<Value>) {
        match self.get(id) {
            Some(ctx) if ctx.is_sidecar() => (false, None, None),
            Some(ctx) => match storage_state(&ctx).await {
                Ok(state) => (true, Some(ctx), Some(state)),
                Err(e) => {
                    eprintln!("[browser] readSiteData({id}) live read failed: {e}");
                    (true, Some(ctx), self.store.load_storage_state(id))
                }
            },
            None => (true, None, self.store.load_storage_state(id)),
        }
    }

    /// Cookies, then origin storage, then the open page's own copy.
    async fn purge_live(&self, ctx: &Context, names: &[String], state: Option<&Value>) {
        let conn = ctx.connection();
        let targets: HashSet<String> = names.iter().cloned().collect();
        let all: Vec<Value> = state.and_then(|s| s["cookies"].as_array()).cloned().unwrap_or_default();
        let keep: Vec<Value> = all.iter().filter(|c| !targets.contains(&state::cookie_silo(c["domain"].as_str().unwrap_or("")))).cloned().collect();
        if keep.len() != all.len() {
            let mut params = json!({});
            if let Some(c) = ctx.browser_context() {
                params["browserContextId"] = json!(c);
            }
            let done = match conn.call(None, "Storage.clearCookies", params).await {
                Ok(_) => add_cookies(conn, ctx.browser_context(), &keep).await,
                Err(e) => Err(e),
            };
            if let Err(e) = done {
                eprintln!("[browser] purge cookies failed: {e}");
            }
        }
        for origin in state::origins_of_silos(state, names) {
            if let Err(e) = ctx.page.send("Storage.clearDataForOrigin", json!({ "origin": origin, "storageTypes": "local_storage,indexeddb" })).await {
                eprintln!("[browser] purge origins failed: {e}");
            }
        }
        if targets.contains(&state::origin_silo(&ctx.url())) {
            if let Err(e) = ctx.page.eval_json(CLEAR_STORAGE).await {
                eprintln!("[browser] purge page failed: {e}");
            }
        }
    }
}

#[async_trait]
impl BrowserEngine for ChromiumEngine {
    fn expect_url(&self, id: &str, url: &str) {
        self.expect(id, url);
    }

    async fn create_context(&self, id: &str, opts: CreateOptions) -> EngineResult<()> {
        self.create(id, opts).await
    }

    /// On a task of its own: a caller that gives up (a request cut at its timeout) used to cut the close half way, and the
    /// page stayed alive with nobody left to close it.
    async fn destroy_context(&self, id: &str) -> EngineResult<()> {
        let (engine, id) = (self.arc()?, id.to_owned());
        tokio::spawn(async move { engine.destroy(&id).await }).await.map_err(|e| err(e.to_string()))
    }

    async fn ensure_context(&self, id: &str) -> EngineResult<()> {
        self.live(id).await.map(|_| ())
    }

    fn list_contexts(&self) -> Vec<ContextInfo> {
        let mut all: Vec<ContextInfo> = lock(&self.inner)
            .contexts
            .values()
            .map(|c| {
                let d = lock(&c.data);
                ContextInfo { id: c.id.clone(), url: d.url.clone(), title: d.title.clone(), created_at: d.created_at.clone(), last_activity: d.last_activity }
            })
            .collect();
        // Creation order, as a JS Map lists them.
        all.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
        all
    }

    fn url_of(&self, id: &str) -> Option<UrlInfo> {
        let ctx = self.get(id)?;
        let d = lock(&ctx.data);
        Some(UrlInfo { url: d.url.clone(), title: d.title.clone(), can_go_back: d.history.map(|h| h.0), can_go_forward: d.history.map(|h| h.1) })
    }

    fn is_launched(&self) -> bool {
        match self.browser.try_lock() {
            Ok(slot) => slot.as_ref().is_some_and(|b| b.is_connected()),
            Err(_) => self.launched.load(Ordering::SeqCst),
        }
    }

    async fn target_id(&self, id: &str) -> Option<String> {
        self.get(id).map(|c| c.page.target_id.clone())
    }

    async fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let contexts: Vec<Arc<Context>> = lock(&self.inner).contexts.values().cloned().collect();
        for ctx in contexts {
            self.stop_cast(&ctx, None).await;
            if ctx.is_sidecar() {
                let _ = ctx.connection().call(None, "Target.closeTarget", json!({ "targetId": ctx.page.target_id })).await;
                ctx.connection().close();
            }
            self.forget(&ctx.id);
        }
        let both = [self.browser.lock().await.take(), self.local_browser.lock().await.take()];
        for browser in both.into_iter().flatten() {
            browser.close().await;
        }
        self.launched.store(false, Ordering::SeqCst);
    }

    async fn navigate(&self, id: &str, url: &str, timeout_ms: Option<u64>) -> EngineResult<NavResult> {
        let url = self.scheme_guard(url)?;
        // Before the flight: rebuilding a context forgets the one in progress.
        let moved = self.move_to_local(id, &url).await;
        let result = self.flights.run(id, &url, self.run_navigation(id, &url, timeout_ms)).await;
        if moved {
            (self.hooks.on_rebuilt)(id);
        }
        result
    }

    async fn go_back(&self, id: &str) -> EngineResult<PageInfo> {
        let ctx = self.live(id).await?;
        let _ = ctx.page.history_step(-1).await;
        Ok(self.after_history(&ctx).await)
    }

    async fn go_forward(&self, id: &str) -> EngineResult<PageInfo> {
        let ctx = self.live(id).await?;
        let _ = ctx.page.history_step(1).await;
        Ok(self.after_history(&ctx).await)
    }

    async fn reload(&self, id: &str) -> EngineResult<()> {
        let ctx = self.live(id).await?;
        let _ = ctx.page.reload().await;
        ctx.touch();
        Ok(())
    }

    fn nav_replay(&self, id: &str) -> Option<Value> {
        self.flights.replay(id)
    }

    async fn click(&self, id: &str, at: Point, button: Option<&str>) -> EngineResult<()> {
        self.live(id).await?.page.click_at(at.x, at.y, button.unwrap_or("left"), 1).await
    }

    async fn click_selector(&self, id: &str, selector: &str, button: Option<&str>) -> EngineResult<()> {
        self.live(id).await?.page.click_selector(selector, button.unwrap_or("left"), 1, Duration::from_secs(10), "click").await
    }

    async fn fill_selector(&self, id: &str, selector: &str, value: &str) -> EngineResult<()> {
        self.live(id).await?.page.fill_selector(selector, value, Duration::from_secs(10), "fill").await
    }

    async fn type_text(&self, id: &str, text: &str) -> EngineResult<()> {
        self.live(id).await?.page.type_text(text).await
    }

    async fn keypress(&self, id: &str, key: &str) -> EngineResult<()> {
        self.live(id).await?.page.press(key).await
    }

    async fn scroll(&self, id: &str, at: Point, delta_x: f64, delta_y: f64) -> EngineResult<()> {
        let ctx = self.live(id).await?;
        ctx.page.mouse_move(at.x, at.y).await?;
        ctx.page.wheel(delta_x, delta_y).await
    }

    async fn hover(&self, id: &str, at: Point) -> EngineResult<()> {
        self.live(id).await?.page.mouse_move(at.x, at.y).await
    }

    async fn dispatch_input(&self, id: &str, kind: InputKind, payload: InputPayload) -> EngineResult<()> {
        let ctx = self.live(id).await?;
        let page = &ctx.page;
        let at = payload.x.zip(payload.y);
        match kind {
            InputKind::Click => {
                let (x, y) = at.ok_or_else(|| err("dispatchInput click: x and y required"))?;
                page.click_at(x, y, payload.button.as_deref().unwrap_or("left"), 1).await
            }
            InputKind::Type => {
                let text = payload.text.filter(|t| !t.is_empty()).ok_or_else(|| err("dispatchInput type: text required"))?;
                page.type_text(&text).await
            }
            InputKind::Scroll => {
                page.mouse_move(payload.x.unwrap_or(0.0), payload.y.unwrap_or(0.0)).await?;
                page.wheel(payload.delta_x.unwrap_or(0.0), payload.delta_y.unwrap_or(0.0)).await
            }
            InputKind::MouseMove => {
                let (x, y) = at.ok_or_else(|| err("dispatchInput mousemove: x and y required"))?;
                page.mouse_move(x, y).await
            }
            InputKind::Keypress => {
                let key = payload.key.filter(|k| !k.is_empty()).ok_or_else(|| err("dispatchInput keypress: key required"))?;
                page.press(&key).await
            }
        }
    }

    async fn resize(&self, id: &str, size: Viewport, device_scale_factor: Option<f64>) -> EngineResult<()> {
        // Recorded before the context may exist, so it is born at this size.
        let dsf = clamp_dsf(device_scale_factor.or_else(|| lock(&self.inner).viewport_hints.get(id).map(|h| h.1)));
        if let Some(ctx) = self.get(id) {
            if lock(&ctx.data).viewport == Some(size) {
                ctx.touch();
                return Ok(());
            }
        }
        lock(&self.inner).viewport_hints.insert(id.to_owned(), (size, dsf));
        let ctx = self.live(id).await?;
        // A live context keeps the density it was created with.
        apply_viewport(&ctx.page, size, ctx.device_scale_factor).await?;
        lock(&ctx.data).viewport = Some(size);
        let cast = ctx.cast.lock().await;
        if cast.running {
            // The cast locks its size at start: restart it.
            let params = cast_params(&cast.options, size, ctx.device_scale_factor);
            let restarted = match ctx.page.send("Page.stopScreencast", json!({})).await {
                Ok(_) => ctx.page.send("Page.startScreencast", params).await,
                Err(e) => Err(e),
            };
            if let Err(e) = restarted {
                eprintln!("[browser] screencast restart on resize failed for {id}: {e}");
            }
        }
        Ok(())
    }

    async fn viewport(&self, id: &str) -> EngineResult<Viewport> {
        let ctx = self.live(id).await?;
        Ok(self.current_viewport(&ctx).await)
    }

    async fn screenshot(&self, id: &str, opts: ScreenshotOptions) -> EngineResult<Vec<u8>> {
        let ctx = self.live(id).await?;
        let quality = opts.quality.filter(|q| *q > 0).unwrap_or(self.cfg.screenshot_quality);
        let data = ctx.page.screenshot(opts.format, quality, opts.full_page, None).await?;
        base64::engine::general_purpose::STANDARD.decode(data).map_err(|e| err(e.to_string()))
    }

    async fn start_screencast(&self, id: &str, opts: ScreencastOptions) -> EngineResult<Screencast> {
        let ctx = self.live(id).await?;
        let size = self.current_viewport(&ctx).await;
        let mut cast = ctx.cast.lock().await;
        let viewer = self.next_viewer.fetch_add(1, Ordering::SeqCst);
        let (tx, frames) = mpsc::channel(2);
        cast.viewers.push((viewer, tx));
        // Further viewers join the running cast.
        if !cast.running {
            let params = cast_params(&opts, size, ctx.device_scale_factor);
            if let Err(e) = ctx.page.send("Page.startScreencast", params).await {
                cast.viewers.clear();
                return Err(e);
            }
            cast.options = opts;
            cast.running = true;
            ctx.casting.store(true, Ordering::SeqCst);
        }
        Ok(Screencast { viewer, frames })
    }

    async fn stop_screencast(&self, id: &str, viewer: Option<u64>) {
        if let Some(ctx) = self.get(id) {
            self.stop_cast(&ctx, viewer).await;
        }
    }

    async fn snapshot(&self, id: &str, max: Option<u32>) -> EngineResult<Value> {
        self.live(id).await?.page.call_fn(SNAPSHOT, &json!({ "max": max.unwrap_or(200) })).await
    }

    async fn act_by_ref(&self, id: &str, reference: u64, action: RefAction, payload: ActPayload) -> EngineResult<()> {
        self.live(id).await?.page.act_by_ref(reference, action, &payload).await
    }

    async fn get_text(&self, id: &str, reference: Option<u64>, max: Option<u64>) -> EngineResult<TextResult> {
        let ctx = self.live(id).await?;
        let text = match reference {
            Some(r) => ctx.page.inner_text(&format!("[data-topics-ref=\"{r}\"]"), Duration::from_secs(15)).await.unwrap_or_default(),
            None => ctx.page.eval_json("document.body ? document.body.innerText : \"\"").await?.and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default(),
        };
        let max = max.unwrap_or(20_000) as usize;
        let text = tidy(&text);
        let (cut, length) = utf16_cut(&text, max);
        Ok(TextResult { truncated: length > max, length: length as u64, text: cut.to_owned() })
    }

    async fn extract_fields(&self, id: &str, fields: Value) -> EngineResult<Value> {
        self.live(id).await?.page.call_fn(EXTRACT, &fields).await
    }

    async fn evaluate(&self, id: &str, expression: &str) -> EngineResult<Value> {
        Ok(self.live(id).await?.page.eval_string(expression).await?.unwrap_or(Value::Null))
    }

    async fn eval_expression(&self, id: &str, expression: &str) -> EngineResult<Value> {
        let ctx = self.live(id).await?;
        let value = match ctx.page.eval_string(expression).await {
            Ok(v) => v,
            // Statements, not an expression: wrap them.
            Err(e) if ["SyntaxError", "Illegal return", "Unexpected token", "Unexpected identifier", "Unexpected end"].iter().any(|m| e.0.contains(m)) => {
                ctx.page.eval_string(&format!("(async () => {{ {expression} }})()")).await?
            }
            Err(e) => return Err(e),
        };
        let Some(value) = value else { return Ok(json!({})) };
        let text = match &value {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        let (cut, total) = utf16_cut(&text, 8000);
        Ok(if total > 8000 { json!({ "result": format!("{cut}…[truncated]") }) } else { json!({ "result": value }) })
    }

    async fn settle(&self, id: &str, timeout_ms: u64) -> EngineResult<()> {
        self.live(id).await?.page.settle(Duration::from_millis(timeout_ms)).await;
        Ok(())
    }

    async fn accessibility_snapshot(&self, id: &str) -> EngineResult<AriaSnapshot> {
        let ctx = self.live(id).await?;
        let aria = match ctx.page.aria_snapshot().await {
            Ok(a) => a,
            Err(_) => ctx.page.inner_text("body", Duration::from_secs(30)).await.unwrap_or_default(),
        };
        let d = lock(&ctx.data);
        Ok(AriaSnapshot { url: d.url.clone(), title: d.title.clone(), aria_snapshot: aria })
    }

    async fn extract_indexed_elements(&self, id: &str, max_elements: Option<u32>) -> EngineResult<Value> {
        let max = max_elements.unwrap_or(50).clamp(1, 100);
        self.live(id).await?.page.call_fn(WALKER, &json!(max)).await
    }

    async fn annotated_screenshot(&self, id: &str, elements: Value, quality: Option<u8>) -> EngineResult<String> {
        let ctx = self.live(id).await?;
        let shot = match ctx.page.call_fn(OVERLAY, &elements).await {
            Ok(_) => ctx.page.screenshot(ImageFormat::Jpeg, quality.unwrap_or(70), false, None).await,
            Err(e) => Err(e),
        };
        if let Err(e) = ctx.page.call_fn(OVERLAY_CLEANUP, &Value::Null).await {
            eprintln!("[browser] annotated screenshot cleanup failed: {e}");
        }
        shot
    }

    async fn resolve_element_at(&self, id: &str, at: Point) -> Option<Value> {
        let ctx = self.get(id)?;
        match ctx.page.call_fn(RESOLVE, &json!(at)).await {
            Ok(v) => {
                ctx.touch();
                (!v.is_null()).then_some(v)
            }
            Err(e) => {
                eprintln!("[browser] resolveElementAtPoint failed for {id}: {e}");
                None
            }
        }
    }

    async fn describe_element_at(&self, id: &str, at: Point, screenshot: bool) -> Option<Value> {
        let ctx = self.get(id)?;
        let mut described = match ctx.page.call_fn(DESCRIBE, &json!(at)).await {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[browser] describeElementAtPoint failed for {id}: {e}");
                return None;
            }
        };
        ctx.touch();
        if described.is_null() || !screenshot {
            return (!described.is_null()).then_some(described);
        }
        // The crop with a thin margin, in viewport CSS pixels.
        const PAD: f64 = 8.0;
        let n = |p: &str| described.pointer(p).and_then(Value::as_f64).unwrap_or(0.0);
        let (vw, vh) = (Some(n("/viewport/w")).filter(|v| *v != 0.0).unwrap_or(1280.0), Some(n("/viewport/h")).filter(|v| *v != 0.0).unwrap_or(720.0));
        let (x, y) = ((n("/bbox/x") - PAD).floor().max(0.0), (n("/bbox/y") - PAD).floor().max(0.0));
        let (w, h) = ((n("/bbox/w") + PAD * 2.0).ceil().min(vw - x), (n("/bbox/h") + PAD * 2.0).ceil().min(vh - y));
        if w < 2.0 || h < 2.0 {
            return Some(described);
        }
        let lossless = w * h <= 640.0 * 640.0;
        let format = if lossless { ImageFormat::Png } else { ImageFormat::Jpeg };
        match ctx.page.screenshot(format, 80, false, Some((x, y, w, h))).await {
            Ok(data) => {
                let kind = if lossless { "png" } else { "jpeg" };
                described["screenshot"] = json!({ "dataUrl": format!("data:image/{kind};base64,{data}"), "w": w as u64, "h": h as u64 });
            }
            Err(e) => eprintln!("[browser] element crop failed for {id}: {e}"),
        }
        Some(described)
    }

    /// Best effort and fast: the answer is only useful while the keyboard rises.
    async fn focused_field(&self, id: &str) -> Option<Value> {
        let ctx = self.get(id)?;
        let read = ctx.page.call_fn(FOCUSED, &Value::Null);
        tokio::time::timeout(FOCUS_TIMEOUT, read).await.ok()?.ok().filter(|v| !v.is_null())
    }

    fn console_messages(&self, id: &str) -> Vec<ConsoleMessage> {
        self.get(id).map(|c| lock(&c.data).console.iter().cloned().collect()).unwrap_or_default()
    }

    fn network_entries(&self, id: &str) -> Vec<Value> {
        self.get(id).map(|c| lock(&c.data).network.iter().map(NetworkEntry::to_json).collect()).unwrap_or_default()
    }

    fn last_dialog(&self, id: &str) -> Option<DialogInfo> {
        self.get(id).and_then(|c| lock(&c.data).dialog.clone())
    }

    async fn fetch_resource(&self, id: &str, url: &str) -> EngineResult<Option<Resource>> {
        let Some(ctx) = self.get(id).filter(|c| !c.is_dead()) else { return Ok(None) };
        let res = ctx
            .page
            .send("Network.loadNetworkResource", json!({ "frameId": ctx.page.frame_id, "url": url, "options": { "disableCache": false, "includeCredentials": true } }))
            .await?;
        let res = &res["resource"];
        let status = res["httpStatusCode"].as_u64().unwrap_or(0) as u16;
        if status == 0 {
            return Err(err(format!("get: {}", res["netErrorName"].as_str().unwrap_or("request failed"))));
        }
        let content_type = res["headers"]
            .as_object()
            .and_then(|h| h.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")))
            .and_then(|(_, v)| v.as_str())
            .unwrap_or("application/octet-stream")
            .to_owned();
        let mut body = Vec::new();
        if let Some(stream) = res["stream"].as_str() {
            loop {
                let chunk = ctx.page.send("IO.read", json!({ "handle": stream })).await?;
                let data = chunk["data"].as_str().unwrap_or("");
                if chunk["base64Encoded"] == true {
                    body.extend(base64::engine::general_purpose::STANDARD.decode(data).map_err(|e| err(e.to_string()))?);
                } else {
                    body.extend_from_slice(data.as_bytes());
                }
                if chunk["eof"] == true {
                    break;
                }
            }
            let _ = ctx.page.send("IO.close", json!({ "handle": stream })).await;
        }
        Ok(Some(Resource { status, content_type, body }))
    }

    async fn export_storage_state(&self, id: &str) -> EngineResult<Value> {
        let ctx = self.live(id).await?;
        storage_state(&ctx).await
    }

    /// `applyStateToPage`: cookies, then localStorage origin by origin.
    async fn import_storage_state(&self, id: &str, state: Value) -> EngineResult<Value> {
        let ctx = self.live(id).await?;
        let cookies = state["cookies"].as_array().cloned().unwrap_or_default();
        let origins = state["origins"].as_array().cloned().unwrap_or_default();
        // To the end whatever the caller does: the tab it writes through is closed by nobody else.
        let restored = tokio::spawn(async move {
            add_cookies(ctx.connection(), ctx.browser_context(), &cookies).await?;
            // The pane leaves the site while its storage is written, then comes back to it signed in: a page left open
            // holds its databases and writes its own storage over the restored one.
            let back = Some(ctx.url()).filter(|url| state::is_web_url(url));
            if back.is_some() {
                let _ = ctx.page.goto("about:blank", Duration::from_secs(10), false).await;
            }
            let written = restore_origins(ctx.connection(), ctx.browser_context(), &origins).await;
            if let Some(url) = back {
                let _ = ctx.page.goto(&url, Duration::from_secs(20), false).await;
            }
            written?;
            lock(&ctx.data).origins.extend(origins.iter().filter_map(|o| o["origin"].as_str().map(str::to_owned)));
            Ok(json!({ "cookies": cookies.len(), "origins": origins.len() }))
        });
        restored.await.map_err(|e| err(e.to_string()))?
    }

    async fn flush_storage_state(&self, id: &str) -> bool {
        let Some(ctx) = self.get(id).filter(|c| !c.is_sidecar()) else { return false };
        match self.save_state(&ctx).await {
            Ok(()) => true,
            Err(e) => {
                eprintln!("[browser] flushStorageState({id}) failed: {e}");
                false
            }
        }
    }

    async fn save_cookies(&self, id: &str) {
        if let Some(ctx) = self.get(id) {
            self.save_cookie_file(&ctx).await;
        }
    }

    async fn load_cookies(&self, id: &str) {
        if let Some(ctx) = self.get(id) {
            self.load_cookie_file(&ctx).await;
        }
    }

    async fn site_data_records(&self, id: &str) -> Value {
        let (supported, _, state) = self.read_site_data(id).await;
        json!({ "supported": supported, "records": state::site_data_records(state.as_ref()) })
    }

    async fn forget_site(&self, id: &str, display_names: &[String]) -> Value {
        let mut names: Vec<String> = display_names.iter().map(|n| n.trim().to_lowercase()).filter(|n| !n.is_empty()).collect();
        names.sort();
        names.dedup();
        let (supported, ctx, state) = self.read_site_data(id).await;
        if !supported {
            return json!({ "supported": false, "removed": 0 });
        }
        if names.is_empty() {
            return json!({ "supported": true, "removed": 0 });
        }
        // The live context first, or its autosave writes the identity back.
        if let Some(ctx) = &ctx {
            self.purge_live(ctx, &names, state.as_ref()).await;
        }
        let Some(state) = state else { return json!({ "supported": true, "removed": 0 }) };
        let (next, removed) = state::forget_silos(&state, &names);
        match self.store.save_storage_state(id, &next) {
            Ok(()) => json!({ "supported": true, "removed": removed }),
            Err(e) => json!({ "supported": true, "removed": 0, "error": e.to_string() }),
        }
    }

    fn set_agent_action(&self, id: &str, action: Option<&str>) {
        let mut inner = lock(&self.inner);
        match action.filter(|a| !a.is_empty()) {
            Some(a) => inner.agent_actions.insert(id.to_owned(), a.to_owned()),
            None => inner.agent_actions.remove(id),
        };
    }

    fn broadcast_agent_active(&self, id: &str, active: bool) {
        let action = {
            let mut inner = lock(&self.inner);
            if active {
                inner.agent_driven.insert(id.to_owned());
            } else {
                inner.agent_driven.remove(id);
            }
            if active { inner.agent_actions.get(id).cloned() } else { inner.agent_actions.remove(id).and(None) }
        };
        let mut msg = json!({ "type": "agent_active", "active": active });
        if let Some(a) = action {
            msg["action"] = json!(a);
        }
        self.broadcast(id, msg);
    }

    fn set_engine_hint(&self, id: &str, engine: EngineKind) {
        let mut inner = lock(&self.inner);
        match engine {
            EngineKind::Default => inner.engine_hints.remove(id),
            chromium => inner.engine_hints.insert(id.to_owned(), chromium),
        };
    }

    async fn enable_dom_mode(&self, id: &str) -> EngineResult<Option<Vec<Value>>> {
        let ctx = self.live(id).await?;
        if !ctx.dom_bound.load(Ordering::SeqCst) {
            if let Err(e) = ctx.page.send("Runtime.addBinding", json!({ "name": "__rrwebEmit" })).await {
                eprintln!("[browser] rrweb binding failed for {id}: {e}");
                return Ok(None);
            }
            ctx.dom_bound.store(true, Ordering::SeqCst);
        }
        ctx.dom_emit.store(true, Ordering::SeqCst);
        lock(&ctx.data).dom = DomBuffer::default();
        if let Err(e) = self.start_recording(&ctx).await {
            // Waiting on a navigation: the snapshot follows by broadcast.
            if self.flights.in_flight(id) {
                return Ok(Some(Vec::new()));
            }
            eprintln!("[browser] rrweb start failed for {id}: {e}");
            return Ok(None);
        }
        if !Self::wait_full_snapshot(&ctx).await {
            if self.flights.in_flight(id) {
                return Ok(Some(Vec::new()));
            }
            // The document may have been swapped right after the injection.
            ctx.page.settle(Duration::from_secs(10)).await;
            if self.start_recording(&ctx).await.is_ok() {
                Self::wait_full_snapshot(&ctx).await;
            }
        }
        let data = lock(&ctx.data);
        if data.dom.full.is_none() {
            eprintln!("[browser] rrweb produced no FullSnapshot for {id}, DOM mode unsupported here");
            return Ok(None);
        }
        Ok(Some(data.dom.bootstrap()))
    }

    async fn set_dom_emit(&self, id: &str, on: bool) {
        let Some(ctx) = self.get(id) else { return };
        ctx.dom_emit.store(on, Ordering::SeqCst);
        if !on && ctx.dom_bound.load(Ordering::SeqCst) {
            let _ = ctx.page.eval_json(RECORD_STOP).await;
        }
    }
}

/// Trailing blanks and runs of empty lines out of a page's text.
fn tidy(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut blanks = String::new();
    let mut newlines = 0;
    for c in text.chars() {
        match c {
            ' ' | '\t' => blanks.push(c),
            '\n' => {
                blanks.clear();
                newlines += 1;
                if newlines <= 2 {
                    out.push('\n');
                }
            }
            _ => {
                out.push_str(&blanks);
                blanks.clear();
                newlines = 0;
                out.push(c);
            }
        }
    }
    out.push_str(&blanks);
    out.trim().to_owned()
}

/// Sidecar registry wired to the engine: the pane is rebuilt on the other side.
pub async fn switch_engine(engine: &dyn BrowserEngine, registry: &sidecar::EngineRegistry, id: &str, chromium: bool) -> EngineResult<()> {
    let kind = if chromium {
        EngineKind::Chromium { cdp_endpoint: registry.switch_to_chromium(id).await? }
    } else {
        registry.release(id);
        EngineKind::Default
    };
    engine.set_engine_hint(id, kind);
    engine.destroy_context(id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers CDPPORT-01
    #[test]
    fn ports_and_density() {
        let env = |port: &'static str| move |k: &str| (k == "BUN_PORT").then(|| port.to_owned());
        assert_eq!(default_cdp_port(env("13334")), 19334);
        assert_eq!(default_cdp_port(env("3333")), 19222);
        assert_eq!(clamp_dsf(Some(3.0)), 2.0);
        assert_eq!(clamp_dsf(None), 1.0);
    }

    #[test]
    fn page_text_is_tidied_like_bun() {
        assert_eq!(tidy("  a \t\nb\n\n\n\nc  "), "a\nb\n\nc");
    }
}
