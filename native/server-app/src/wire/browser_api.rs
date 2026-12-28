//! `native/server-browser-api` in the server without Bun: the routes of
//! `server/routes/browser.ts` over the Chromium engine of the browser wiring,
//! the panes of the Mac and the services of the neighbours.
//!
//! The engine and the panes are asked to the registry when a request arrives:
//! `wire/browser.rs` owns them and installs them before the listener opens.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::http::{header, HeaderName, HeaderValue, Request, StatusCode};
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use serde_json::{json, Value};
use topics_server_agents_around::api::{has_dom_resource_token, routed_resource_url, Moondream, Viewport as VisionViewport};
use topics_server_agents_around::machine::broad_cwd::is_broad_cwd;
use topics_server_agents_around::machine::upload_allowlist::{check_upload_path, parse_extra_roots, upload_allowed_roots, UploadRootsInput};
use topics_server_agents_around::machine::{chrome_cookies, process_env};
use topics_server_agents_around::ports::{VisionReply, VisionTransport};
use topics_server_browser::{ActPayload, BrowserEngine as _, ChromiumEngine, EngineError, EngineKind, ImageFormat, InputKind, InputPayload, Point, RefAction, ScreenshotOptions, Viewport};
use topics_server_browser_api::engine::{Ariasnapshot, ForgetResult, Result, ShotOptions};
use topics_server_browser_api::snapshot::Snapshot;
use topics_server_browser_api::{
    allow_all_schemes, async_trait, dispatch, handle_stateful, resolve_agent_nav_url, servable_url, stateless, BrowserEngine, Computer, Deps, DomResources, EngineSupport, FramingProbe, LocalFiles, PanesHandle, Reply, Resource,
    ToolCaches, Vision,
};
use topics_server_chat_around::ports::ProjectDirPorts;
use topics_server_chat_around::utils::paths::KnownDirs;
use topics_server_chat_around::utils::{paths, Roots};
use topics_server_core::{dirs, rusqlite, Ctx};
use topics_server_shared::services::project_path_resolver::scan_workspace_projects;
use topics_server_system_around::product::ports::ProjectDirSources;
use topics_server_system_around::product::projects::{known_project_dirs, topic_project_paths_of};

use crate::App;

/// A macro: this crate names no `serde` to bound a function with.
macro_rules! as_json {
    ($value:expr) => {
        serde_json::to_value($value).map_err(|e| e.to_string())
    };
}

/// `maxRequestBodySize` of Bun.
const MAX_BODY: usize = 256 * 1024 * 1024;

/// What the routes keep between requests.
#[derive(Default)]
struct State {
    /// Also in the registry: the engine's `on_destroy` hook clears it.
    caches: Arc<ToolCaches>,
    vision: Arc<Moondream>,
    probe: FramingProbe,
    /// The project allowlist of `resolveProjectPath`, with its window of validity.
    projects: Mutex<KnownDirs>,
}

pub fn install(app: &Arc<App>) {
    let state = Arc::new(State::default());
    let forget = state.clone();
    let weak = Arc::downgrade(app);
    app.services.put(Arc::new(EngineSupport {
        resolve_url: Box::new(move |url| match weak.upgrade() {
            Some(app) => servable_url(url, &Files::new(&app)),
            None => Ok(None),
        }),
        forget_context: Box::new(move |id| {
            forget.caches.clear(id);
            forget.vision.reset_counter(id);
        }),
    }));
    app.services.put(state.caches.clone());
    app.services.put(state);
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let app = app.clone();
    let route = any(move |req: Request<Body>| {
        let app = app.clone();
        async move { answer(app, req).await }
    });
    ["/api/browser/status", "/api/browser/recorder.js", "/api/browser/resource", "/api/browsers", "/api/browsers/", "/api/browsers/{*rest}"]
        .into_iter()
        .fold(Router::new(), |router, path| router.route(path, route.clone()))
}

/// `browser.ts` arms no timer of its own: the reapers belong to the engine.
pub fn start(_app: &Arc<App>) {}

async fn answer(app: Arc<App>, req: Request<Body>) -> Response {
    let (parts, body) = req.into_parts();
    let Ok(body) = axum::body::to_bytes(body, MAX_BODY).await else { return respond(Reply::error(413, "Payload Too Large")) };
    let request = topics_server_browser_api::Request {
        method: parts.method.as_str().to_string(),
        path: parts.uri.path().to_string(),
        query: topics_server_browser_api::parse_query(parts.uri.query().unwrap_or("")),
        content_type: parts.headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string),
        body: body.to_vec(),
    };
    let state = app.services.get::<State>();
    let db = reader(&app);
    if let Some(reply) = stateless(&request, &state.probe, &db).await {
        return respond(reply);
    }
    let parts = Parts::new(&app);
    match handle_stateful(&parts.deps(&db), &request).await {
        Some(reply) => respond(reply),
        None => not_found(),
    }
}

fn reader(app: &App) -> impl Fn(&mut dyn FnMut(&rusqlite::Connection)) + Sync {
    let ctx = app.ctx.clone();
    move |run: &mut dyn FnMut(&rusqlite::Connection)| {
        // SQLite waits on a busy database: off the threads that move bytes.
        tokio::task::block_in_place(|| {
            let read = ctx.db.read_blocking(|connection| {
                run(connection);
                Ok(())
            });
            if let Err(error) = read {
                eprintln!("[browser] database: {error}");
            }
        });
    }
}

/// What one call borrows, held together for as long as it runs.
struct Parts {
    app: Arc<App>,
    state: Arc<State>,
    engine: Engine,
    panes: Arc<PanesHandle>,
    files: Files,
    vision: SharedVision,
}

impl Parts {
    fn new(app: &Arc<App>) -> Self {
        let state = app.services.get::<State>();
        Self {
            engine: Engine(app.services.get::<ChromiumEngine>()),
            panes: app.services.get::<PanesHandle>(),
            files: Files::new(app),
            vision: SharedVision(state.vision.clone()),
            app: app.clone(),
            state,
        }
    }

    fn deps<'a>(&'a self, db: &'a topics_server_browser_api::Database<'a>) -> Deps<'a> {
        Deps {
            data_dir: self.app.ctx.data_dir.clone(),
            topics_home: dirs::topics_home(),
            external_states_dir: external_states_dir(),
            engine: &self.engine,
            panes: &*self.panes.0,
            local_files: Some(&self.files),
            caches: &self.state.caches,
            vision: &self.vision,
            dom: &Mirror,
            db,
        }
    }
}

/// A tool call of an agent, where the context lives now: whoever calls has asked
/// for the native page and waits for a dropped one (`wire/browser/pages.rs`).
pub(super) async fn run_tool(app: &Arc<App>, tool: &str, args: Value, context: &str) -> Result<Value> {
    let db = reader(app);
    let parts = Parts::new(app);
    dispatch(&parts.deps(&db), &ThisComputer(app.clone()), tool, args, context).await
}

/// The address a pane is given for the one an agent asked, or why not.
pub(super) fn resolve_agent_url(app: &Arc<App>, url: &str, tool: &str) -> Result<String> {
    resolve_agent_nav_url(url, tool, true, Some(&Files::new(app)), allow_all_schemes())
}

struct ThisComputer(Arc<App>);

impl ThisComputer {
    async fn read_store<T: Send + 'static>(&self, read: impl FnOnce(&str) -> T + Send + 'static) -> Result<T> {
        let home = self.0.ctx.home.to_string_lossy().into_owned();
        tokio::task::spawn_blocking(move || read(&home)).await.map_err(|e| e.to_string())
    }
}

#[async_trait]
impl Computer for ThisComputer {
    /// The folders of `server/boot/core.ts`, read at every call: a project
    /// registered now counts now.
    fn check_upload(&self, real_path: &str) -> Result<()> {
        let text = |path: PathBuf| path.to_string_lossy().into_owned();
        let app = &self.0;
        let data = dirs::app_data_dir();
        let own = app.ctx.home.join(".topics");
        let projects = tokio::task::block_in_place(|| Projects(app).project_store_paths()).unwrap_or_default();
        let roots = upload_allowed_roots(&UploadRootsInput {
            media_dirs: [own.join("media"), own.join("workspace"), data.join("media"), data.join("workspace")].map(text).to_vec(),
            uploads_dir: Some(text(dirs::state_dir(&app.root).join("uploads"))),
            project_paths: projects.iter().filter_map(|p| p.as_str().map(str::to_owned)).collect(),
            extra_roots: upload_extra_roots(),
        });
        check_upload_path(real_path, &roots)
    }
    async fn cookie_hosts(&self, domains: Vec<String>, profile: String, browser: Option<String>) -> Result<Value> {
        self.read_store(move |home| chrome_cookies::list_chrome_cookie_hosts(&domains, &profile, browser.as_deref(), home)).await?
    }
    async fn cookie_browsers(&self, domains: Vec<String>, profile: Option<String>) -> Vec<Value> {
        self.read_store(move |home| chrome_cookies::scan_browsers_for_domains(&domains, profile.as_deref(), home)).await.unwrap_or_default()
    }
    async fn cookies(&self, domains: Vec<String>, profile: String, browser: Option<String>) -> Result<Value> {
        self.read_store(move |home| chrome_cookies::decrypt_chrome_cookies(&domains, &profile, browser.as_deref(), home, &chrome_cookies::SecurityKeychain)).await?
    }
}

/// What Bun's front door answers when no router took an `/api/` request
/// (`server/routes/front-door.ts`).
fn not_found() -> Response {
    let mut response = Response::new(Body::from("Not Found"));
    *response.status_mut() = StatusCode::NOT_FOUND;
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain;charset=utf-8"));
    response
}

fn respond(reply: Reply) -> Response {
    let mut response = Response::new(Body::from(reply.body));
    *response.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    for (name, value) in reply.headers {
        if let Ok(value) = HeaderValue::from_str(&value) {
            response.headers_mut().insert(HeaderName::from_static(name), value);
        }
    }
    response
}

/// The companion tool's saved logins: opt-in by environment only. Bun also
/// adopts one tool's own folder under the home when it exists; a server without
/// Bun names no such folder.
fn external_states_dir() -> Option<PathBuf> {
    ["TOPICS_EXTERNAL_STATES_DIR", "JARVIS_STATES_DIR"].into_iter().find_map(|name| std::env::var_os(name).filter(|v| !v.is_empty())).map(PathBuf::from)
}

/// The folders `TOPICS_UPLOAD_ROOTS` adds to what a page may be given.
fn upload_extra_roots() -> Vec<String> {
    parse_extra_roots(process_env("TOPICS_UPLOAD_ROOTS").as_deref())
}

/// `setLocalFileServing` of `server/boot/listen.ts`.
struct Files {
    app: Arc<App>,
    roots: Roots,
    origin: String,
}

impl Files {
    fn new(app: &Arc<App>) -> Self {
        let state_dir = dirs::state_dir(&app.root);
        let roots = Roots::new(&state_dir, state_dir.join("context-files"), dirs::app_data_dir(), dirs::topics_home(), app.ctx.home.clone(), None);
        // The scheme follows the listener, as `server-rs` decides it.
        let certs = std::env::var_os("TOPICS_TLS_DIR").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| app.root.join("certs"));
        let tls = std::env::var_os("NO_TLS").is_none_or(|v| v.is_empty()) && certs.join("fullchain.pem").is_file() && certs.join("key.pem").is_file();
        Self { app: app.clone(), roots, origin: format!("{}://127.0.0.1:{}", if tls { "https" } else { "http" }, app.port) }
    }
}

impl LocalFiles for Files {
    // SECURITY (as in Bun): containment is checked on the path as written, so a
    // link inside an allowed folder that points outside it can be shown.
    fn is_path_allowed(&self, path: &str) -> bool {
        paths::is_path_allowed(path, &self.roots)
    }
    fn resolve_project_path(&self, path: &str) -> Result<Option<String>> {
        let state = self.app.services.get::<State>();
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
        // The sources are read from SQLite and from disk: off the threads that move bytes.
        let found = tokio::task::block_in_place(|| {
            let mut known = state.projects.lock().unwrap_or_else(PoisonError::into_inner);
            known.resolve_project_path(&Projects(&self.app), path, &self.app.ctx.home, now)
        });
        Ok(found.map(|p| p.to_string_lossy().into_owned()))
    }
    fn exists(&self, path: &str) -> bool {
        Path::new(path).exists()
    }
    fn origin(&self) -> String {
        self.origin.clone()
    }
}

/// The files route's rule on what may be read, for a route outside this module.
pub(crate) fn allowed_project_path(app: &App, path: &str) -> Option<PathBuf> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
    tokio::task::block_in_place(|| KnownDirs::default().resolve_project_path(&Projects(app), path, &app.ctx.home, now))
}

/// The six sources of `knownProjectDirs` (`server/services/known-project-dirs.ts`).
struct Projects<'a>(&'a App);

impl Projects<'_> {
    fn column(&self, sql: &str) -> std::result::Result<Vec<Value>, ()> {
        self.0
            .ctx
            .db
            .read_blocking(|db| db.prepare(sql)?.query_map([], |r| Ok(json!(r.get::<_, Option<String>>(0)?)))?.collect())
            .map_err(|error| eprintln!("[browser] project folders: {error}"))
    }
}

impl ProjectDirPorts for Projects<'_> {
    fn known_project_dirs(&self) -> (Vec<PathBuf>, Vec<String>) {
        let mut inputs = Vec::new();
        let dirs = known_project_dirs(self, &mut inputs);
        (dirs, inputs)
    }
    /// Only `resolveTopicCwd` asks, and no route here does.
    fn ready_worktree_path(&self, _: &str) -> Option<String> {
        None
    }
}

impl ProjectDirSources for Projects<'_> {
    fn project_store_paths(&self) -> std::result::Result<Vec<Value>, ()> {
        self.column("SELECT path FROM projects")
    }
    fn topic_project_paths(&self) -> std::result::Result<Vec<Value>, ()> {
        let found = self.0.ctx.db.read_blocking(topic_project_paths_of).map_err(|error| eprintln!("[browser] project folders: {error}"))?;
        Ok(found.into_iter().map(Value::from).collect())
    }
    fn worktree_paths(&self) -> std::result::Result<Vec<Value>, ()> {
        self.column("SELECT abs_path FROM worktrees")
    }
    fn terminal_cwds(&self) -> std::result::Result<Vec<Value>, ()> {
        self.column("SELECT DISTINCT cwd FROM terminal_sessions")
    }
    fn ui_state_values(&self) -> std::result::Result<Vec<Value>, ()> {
        self.column("SELECT value FROM ui_state")
    }
    fn workspace_projects(&self) -> std::result::Result<Vec<String>, ()> {
        Ok(scan_workspace_projects(&dirs::app_data_dir().join("workspace").to_string_lossy()))
    }
    fn home_dir(&self) -> String {
        self.0.ctx.home.to_string_lossy().into_owned()
    }
    fn is_broad_cwd(&self, dir: &str, home: &str) -> bool {
        is_broad_cwd(dir, home)
    }
}

struct Mirror;

impl DomResources for Mirror {
    fn is_routable(&self, context: &str, url: &str) -> bool {
        routed_resource_url(context, url).is_some()
    }
    fn has_token(&self, context: &str, token: Option<&str>) -> bool {
        has_dom_resource_token(context, token)
    }
}

/// The POST of the vision client, which runs on a blocking thread.
struct Transport(tokio::runtime::Handle);

impl VisionTransport for Transport {
    fn post(&self, url: &str, headers: &[(&str, &str)], body: &str, timeout_ms: u64) -> Result<VisionReply> {
        let (status, body) = self.0.block_on(topics_server_browser_api::https_post(url, headers, body, Duration::from_millis(timeout_ms)))?;
        Ok(VisionReply { status, body })
    }
}

struct SharedVision(Arc<Moondream>);

impl SharedVision {
    async fn ask(&self, call: impl FnOnce(&Moondream, &Transport) -> Result<Value> + Send + 'static) -> Result<Value> {
        let client = self.0.clone();
        let transport = Transport(tokio::runtime::Handle::current());
        tokio::task::spawn_blocking(move || call(&client, &transport)).await.map_err(|e| e.to_string())?
    }
}

#[async_trait]
impl Vision for SharedVision {
    fn reset(&self, id: &str) {
        self.0.reset_counter(id);
    }
    async fn describe_image(&self, id: &str, image_base64: &str, question: Option<&str>) -> Result<Value> {
        let (id, image, question) = (id.to_owned(), image_base64.to_owned(), question.map(str::to_owned));
        self.ask(move |client, transport| client.describe_image(transport, &process_env, &id, &image, question.as_deref(), None, None)).await
    }
    async fn point_object(&self, id: &str, image_base64: &str, description: &str, viewport: &Value) -> Result<Value> {
        let (id, image, description) = (id.to_owned(), image_base64.to_owned(), description.to_owned());
        let size = |key: &str| viewport[key].as_f64().unwrap_or(0.0);
        let viewport = VisionViewport { width: size("width"), height: size("height") };
        self.ask(move |client, transport| client.point_object(transport, &process_env, &id, &image, &description, &viewport, None)).await
    }
}

fn message(error: EngineError) -> String {
    error.0
}

fn kind_of(value: &Value) -> &'static str {
    match value {
        Value::Null => "undefined",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        _ => "object",
    }
}

/// The checks Playwright makes on what a body put in a call.
fn number(value: &Value, what: &str) -> Result<f64> {
    value.as_f64().ok_or_else(|| format!("{what}: expected float, got {}", kind_of(value)))
}

fn text<'a>(value: &'a Value, what: &str) -> Result<&'a str> {
    value.as_str().ok_or_else(|| format!("{what}: expected string, got {}", kind_of(value)))
}

fn size(value: &Value, what: &str) -> Result<u32> {
    Ok(number(value, what)?.round().clamp(0.0, f64::from(u32::MAX)) as u32)
}

/// A ref as the page stamps it; anything else matches no element.
fn element(reference: f64) -> Option<u64> {
    (reference.fract() == 0.0 && reference >= 0.0 && reference < 9e15).then_some(reference as u64)
}

/// The routes' view of the engine.
struct Engine(Arc<ChromiumEngine>);

#[async_trait]
impl BrowserEngine for Engine {
    fn is_launched(&self) -> bool {
        self.0.is_launched()
    }
    fn list_contexts(&self) -> Vec<Value> {
        self.0.list_contexts().into_iter().filter_map(|c| as_json!(c).ok()).collect()
    }
    fn engine_info(&self) -> Value {
        // Both disk walks once per process, as Bun memoizes them.
        static INFO: OnceLock<Value> = OnceLock::new();
        INFO.get_or_init(|| {
            use topics_server_browser::sidecar::{discover_engines, extension_dirs, home_dir, pick_extensions};
            let engines = discover_engines();
            json!({ "enabled": true, "chromium": {
                "available": !engines.is_empty(),
                "engine": engines.first().map(|e| e.name),
                "extensions": pick_extensions(&extension_dirs(&home_dir())).len(),
            } })
        })
        .clone()
    }
    fn url_of(&self, id: &str) -> Option<Value> {
        self.0.url_of(id).and_then(|info| as_json!(info).ok())
    }
    fn console_messages(&self, id: &str) -> Value {
        as_json!(self.0.console_messages(id)).unwrap_or_else(|_| json!([]))
    }
    fn network_entries(&self, id: &str) -> Vec<Value> {
        self.0.network_entries(id)
    }
    fn last_dialog(&self, id: &str) -> Option<Value> {
        as_json!(self.0.last_dialog(id)?).ok()
    }
    fn broadcast_agent_active(&self, id: &str, active: bool) {
        self.0.broadcast_agent_active(id, active);
    }
    fn set_agent_action(&self, id: &str, action: &str) {
        self.0.set_agent_action(id, Some(action));
    }
    fn release_engine(&self, id: &str) {
        topics_server_browser::slice::engine_registry().release(id);
        self.0.set_engine_hint(id, EngineKind::Default);
    }

    async fn navigate(&self, id: &str, url: &str) -> Result<Value> {
        as_json!(self.0.navigate(id, url, None).await.map_err(message)?)
    }
    async fn go_back(&self, id: &str) -> Result<Value> {
        as_json!(self.0.go_back(id).await.map_err(message)?)
    }
    async fn go_forward(&self, id: &str) -> Result<Value> {
        as_json!(self.0.go_forward(id).await.map_err(message)?)
    }
    async fn reload(&self, id: &str) -> Result<()> {
        self.0.reload(id).await.map_err(message)
    }
    async fn click(&self, id: &str, x: &Value, y: &Value, button: &Value, _modifiers: &Value) -> Result<()> {
        // `modifiers` reaches no key in Bun either: `page.mouse.click` has no such option.
        let at = Point { x: number(x, "mouse.click: x")?, y: number(y, "mouse.click: y")? };
        self.0.click(id, at, button.as_str()).await.map_err(message)
    }
    async fn click_selector(&self, id: &str, selector: &Value, button: &Value) -> Result<()> {
        self.0.click_selector(id, text(selector, "page.click: selector")?, button.as_str()).await.map_err(message)
    }
    async fn fill_selector(&self, id: &str, selector: &Value, value: &Value) -> Result<()> {
        let (selector, value) = (text(selector, "page.fill: selector")?, text(value, "page.fill: value")?);
        self.0.fill_selector(id, selector, value).await.map_err(message)
    }
    async fn type_text(&self, id: &str, value: &Value) -> Result<()> {
        self.0.type_text(id, text(value, "keyboard.type: text")?).await.map_err(message)
    }
    async fn keypress(&self, id: &str, key: &Value) -> Result<()> {
        self.0.keypress(id, text(key, "keyboard.press: key")?).await.map_err(message)
    }
    async fn scroll(&self, id: &str, x: &Value, y: &Value, delta_x: &Value, delta_y: &Value) -> Result<()> {
        let at = Point { x: number(x, "mouse.move: x")?, y: number(y, "mouse.move: y")? };
        let (dx, dy) = (number(delta_x, "mouse.wheel: deltaX")?, number(delta_y, "mouse.wheel: deltaY")?);
        self.0.scroll(id, at, dx, dy).await.map_err(message)
    }
    async fn hover(&self, id: &str, x: &Value, y: &Value) -> Result<()> {
        let at = Point { x: number(x, "mouse.move: x")?, y: number(y, "mouse.move: y")? };
        self.0.hover(id, at).await.map_err(message)
    }
    async fn resize(&self, id: &str, width: &Value, height: &Value) -> Result<()> {
        let to = Viewport { width: size(width, "page.setViewportSize: width")?, height: size(height, "page.setViewportSize: height")? };
        self.0.resize(id, to, None).await.map_err(message)
    }
    async fn evaluate(&self, id: &str, script: &Value) -> Result<Value> {
        self.0.evaluate(id, text(script, "page.evaluate: expression")?).await.map_err(message)
    }
    async fn screenshot(&self, id: &str, options: ShotOptions) -> Result<Vec<u8>> {
        let options = ScreenshotOptions {
            format: if options.format.as_deref() == Some("png") { ImageFormat::Png } else { ImageFormat::Jpeg },
            quality: options.quality.map(|q| q.clamp(0.0, 100.0) as u8),
            full_page: options.full_page == Some(true),
        };
        self.0.screenshot(id, options).await.map_err(message)
    }
    async fn accessibility_snapshot(&self, id: &str) -> Result<Ariasnapshot> {
        let snap = self.0.accessibility_snapshot(id).await.map_err(message)?;
        Ok(Ariasnapshot { url: snap.url, title: snap.title, aria_snapshot: snap.aria_snapshot })
    }
    async fn save_cookies(&self, id: &str) -> Result<()> {
        self.0.save_cookies(id).await;
        Ok(())
    }
    async fn load_cookies(&self, id: &str) -> Result<()> {
        self.0.load_cookies(id).await;
        Ok(())
    }
    async fn destroy_context(&self, id: &str) -> Result<()> {
        self.0.destroy_context(id).await.map_err(message)
    }
    async fn site_data_records(&self, id: &str) -> Result<Value> {
        Ok(self.0.site_data_records(id).await)
    }
    async fn forget_site(&self, id: &str, display_names: &[String]) -> Result<ForgetResult> {
        let done = self.0.forget_site(id, display_names).await;
        Ok(ForgetResult { supported: done["supported"] == true, removed: done["removed"].as_u64().unwrap_or(0), error: done["error"].as_str().map(str::to_owned) })
    }
    async fn element_at_point(&self, id: &str, x: f64, y: f64) -> Result<Option<Value>> {
        Ok(self.0.resolve_element_at(id, Point { x, y }).await)
    }
    async fn describe_element_at_point(&self, id: &str, x: f64, y: f64, screenshot: bool) -> Result<Option<Value>> {
        Ok(self.0.describe_element_at(id, Point { x, y }, screenshot).await)
    }
    async fn fetch_resource(&self, id: &str, url: &str) -> Result<Option<Resource>> {
        let found = self.0.fetch_resource(id, url).await.map_err(message)?;
        Ok(found.map(|r| Resource { status: r.status, content_type: r.content_type, body: r.body }))
    }

    async fn snapshot(&self, id: &str, max: f64) -> Result<Snapshot> {
        let raw = self.0.snapshot(id, Some(max.clamp(0.0, f64::from(u32::MAX)) as u32)).await.map_err(message)?;
        serde_json::from_value(raw).map_err(|e| format!("snapshot: {e}"))
    }
    async fn act_by_ref(&self, id: &str, reference: f64, action: &str, text: Option<&str>, value: Option<&str>, key: Option<&str>) -> Result<()> {
        // Every `RefAction` of Bun parses; the words are its exhaustiveness guard's.
        let Some(action) = RefAction::parse(action) else { return Err(format!("actByRef: unsupported action {action}")) };
        let Some(target) = element(reference) else { return Err(format!("ref {reference} not found on the page (stale snapshot? call browser_observe again, then act)")) };
        let payload = ActPayload { text: text.map(str::to_owned), value: value.map(str::to_owned), key: key.map(str::to_owned) };
        self.0.act_by_ref(id, target, action, payload).await.map_err(message)
    }
    async fn get_text(&self, id: &str, reference: Option<f64>, max: Option<f64>) -> Result<Value> {
        // A ref that matches nothing reads as empty, not as the whole page.
        let reference = reference.map(|r| element(r).unwrap_or(u64::MAX));
        let read = self.0.get_text(id, reference, max.map(|m| m.max(0.0) as u64)).await.map_err(message)?;
        Ok(json!({ "text": read.text, "truncated": read.truncated, "length": read.length }))
    }
    async fn extract_fields(&self, id: &str, fields: &Value) -> Result<Value> {
        self.0.extract_fields(id, fields.clone()).await.map_err(message)
    }
    async fn eval_expression(&self, id: &str, expression: &str) -> Result<Value> {
        self.0.eval_expression(id, expression).await.map_err(message)
    }
    async fn dispatch_input(&self, id: &str, kind: &str, payload: Value) -> Result<()> {
        let kind = match kind {
            "click" => InputKind::Click,
            "type" => InputKind::Type,
            "scroll" => InputKind::Scroll,
            "mousemove" => InputKind::MouseMove,
            "keypress" => InputKind::Keypress,
            other => return Err(format!("dispatchInput: unknown action {other}")),
        };
        let n = |key: &str| payload[key].as_f64();
        let s = |key: &str| payload[key].as_str().map(str::to_owned);
        let input = InputPayload { x: n("x"), y: n("y"), text: s("text"), key: s("key"), delta_x: n("deltaX"), delta_y: n("deltaY"), button: s("button") };
        self.0.dispatch_input(id, kind, input).await.map_err(message)
    }
    async fn annotated_screenshot(&self, id: &str, max_elements: f64) -> Result<String> {
        let elements = self.0.extract_indexed_elements(id, Some(max_elements.clamp(0.0, f64::from(u32::MAX)) as u32)).await.map_err(message)?;
        self.0.annotated_screenshot(id, elements, None).await.map_err(message)
    }
    async fn viewport(&self, id: &str) -> Result<Value> {
        let size = self.0.viewport(id).await.map_err(message)?;
        Ok(json!({ "width": size.width, "height": size.height }))
    }
    async fn settle(&self, id: &str) {
        let _ = self.0.settle(id, 800).await;
    }
    async fn export_storage_state(&self, id: &str) -> Result<Value> {
        self.0.export_storage_state(id).await.map_err(message)
    }
    async fn import_storage_state(&self, id: &str, state: &Value) -> Result<Value> {
        self.0.import_storage_state(id, state.clone()).await.map_err(message)
    }
}

#[cfg(test)]
mod env_tests {
    use super::*;

    #[test]
    fn the_variables_add_upload_roots_and_name_the_login_states() {
        std::env::set_var("TOPICS_UPLOAD_ROOTS", "/a:/b");
        assert_eq!(upload_extra_roots(), ["/a", "/b"]);
        std::env::remove_var("TOPICS_UPLOAD_ROOTS");
        std::env::set_var("JARVIS_STATES_DIR", "/old");
        assert_eq!(external_states_dir(), Some("/old".into()));
        std::env::set_var("TOPICS_EXTERNAL_STATES_DIR", "/new");
        assert_eq!(external_states_dir(), Some("/new".into()));
        std::env::remove_var("TOPICS_EXTERNAL_STATES_DIR");
        std::env::remove_var("JARVIS_STATES_DIR");
        assert_eq!(external_states_dir(), None);
    }
}

/// The reading tools of an agent, asked as a tool call asks them, on a real
/// headless page. Skipped where the machine has no Chromium.
#[cfg(test)]
mod tool_tests {
    use std::io::{Read, Write};

    use serde_json::json;
    use topics_server_core::Ctx;

    use super::*;

    const PAGE: &str = "<!doctype html><title>Reading</title><h1>Quarterly figures</h1><script>console.error('boom-in-console'); fetch('/api/missing')</script>";

    fn serve() -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}/", listener.local_addr().unwrap().port());
        std::thread::spawn(move || {
            for mut socket in listener.incoming().flatten() {
                std::thread::spawn(move || {
                    let mut buf = [0u8; 4096];
                    let n = socket.read(&mut buf).unwrap_or(0);
                    let (status, body) = if String::from_utf8_lossy(&buf[..n]).starts_with("GET /api/") { ("500 Internal Server Error", "no") } else { ("200 OK", PAGE) };
                    let answer = format!("HTTP/1.1 {status}\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    let _ = socket.write_all(answer.as_bytes());
                });
            }
        });
        url
    }

    #[test]
    fn the_reading_tools_answer_about_the_page_that_is_open() {
        if topics_server_browser::launch::chromium_path(None).is_err() {
            eprintln!("SKIPPED: no Chromium on this machine");
            return;
        }
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let _entered = runtime.enter();
        // A port of its own: never the one of a server running on this machine.
        let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        std::env::set_var("TOPICS_CDP_PORT", free.to_string());
        std::env::remove_var("MOONDREAM_API_KEY");
        let folder = std::env::temp_dir().join(format!("browser-tools-{}", std::process::id()));
        let data = folder.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
            home: folder.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        let app = App::build(ctx, folder.clone(), 1);
        let url = serve();
        runtime.block_on(async {
            let call = |tool: &'static str, args: Value| {
                let app = app.clone();
                async move { run_tool(&app, tool, args, "reading").await.unwrap() }
            };
            call("browser_open", json!({ "url": url })).await;
            let text = call("browser_get_text", json!({})).await;
            assert!(text.to_string().contains("Quarterly figures"), "{text}");
            let checks = json!([{ "selector": "h1", "text": "Quarterly figures" }, { "selector": "h1", "text": "absent words" }]);
            let verified = call("browser_verify", json!({ "checks": checks })).await;
            assert_eq!((verified["checks"][0]["status"].as_str(), verified["checks"][1]["status"].as_str()), (Some("pass"), Some("fail")), "{verified}");
            // The evidence is kept with the agent screenshots: this one goes.
            let _ = std::fs::remove_file(verified["screenshot"]["path"].as_str().unwrap_or_default());
            assert!(verified["consoleErrors"].to_string().contains("boom-in-console"), "{verified}");
            assert!(verified["failedRequests"].to_string().contains("/api/missing"), "{verified}");
            let network = call("browser_network", json!({ "only_failures": true })).await;
            assert!(network.to_string().contains("/api/missing"), "{network}");
            // The page is captured and handed to the provider, which has no key here.
            let seen = call("browser_read_screen", json!({ "question": "what is it" })).await;
            assert!(seen.to_string().contains("MOONDREAM_API_KEY not set"), "{seen}");
            // The console is a tool of the visible pane alone.
            let console = call("browser_console", json!({})).await;
            assert!(console["error"].as_str().is_some_and(|e| e.contains("only for a visible native browser pane")), "{console}");
        });
        let _ = std::fs::remove_dir_all(folder);
    }
}
