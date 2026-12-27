//! The contract between the browser routes/tools and the engine.
//!
//! One method per operation Bun's `BrowserService` and `BrowserOps` offer, all
//! keyed by context id. Serialized field order follows Bun's objects.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc;

/// The message is what Bun puts in the thrown `Error`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineError(pub String);

impl std::fmt::Display for EngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for EngineError {}

pub type EngineResult<T> = Result<T, EngineError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Viewport {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct PageInfo {
    pub url: String,
    pub title: String,
}

/// Present `error` means the page still reports the previous url and title.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct NavResult {
    pub url: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// `getUrl`: the arrow flags appear once the history has been read.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct UrlInfo {
    pub url: String,
    pub title: String,
    #[serde(rename = "canGoBack", skip_serializing_if = "Option::is_none")]
    pub can_go_back: Option<bool>,
    #[serde(rename = "canGoForward", skip_serializing_if = "Option::is_none")]
    pub can_go_forward: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ContextInfo {
    pub id: String,
    pub url: String,
    pub title: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "lastActivity")]
    pub last_activity: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ConsoleMessage {
    pub level: String,
    pub text: String,
    pub timestamp: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DialogInfo {
    #[serde(rename = "type")]
    pub kind: String,
    pub message: String,
    pub at: u64,
    pub handled: String,
}

/// `chromium` is the user's own Chromium (sidecar), reached over `cdp_endpoint`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum EngineKind {
    #[default]
    Default,
    Chromium { cdp_endpoint: String },
}

#[derive(Debug, Clone, Default)]
pub struct CreateOptions {
    pub viewport: Option<Viewport>,
    pub persist_cookies: bool,
    pub device_scale_factor: Option<f64>,
    pub engine: EngineKind,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ImageFormat {
    #[default]
    Jpeg,
    Png,
}

#[derive(Debug, Clone, Default)]
pub struct ScreenshotOptions {
    pub format: ImageFormat,
    pub quality: Option<u8>,
    pub full_page: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ScreencastOptions {
    pub format: ImageFormat,
    pub quality: Option<u8>,
    pub max_width: Option<u32>,
    pub max_height: Option<u32>,
    pub every_nth_frame: Option<u32>,
}

/// One screencast frame; `data` is the base64 image exactly as CDP sends it.
#[derive(Debug, Clone, Serialize)]
pub struct Frame {
    pub data: std::sync::Arc<str>,
    pub metadata: FrameMetadata,
}

#[derive(Debug, Clone, Serialize)]
pub struct FrameMetadata {
    pub timestamp: f64,
    #[serde(rename = "pageScaleFactor", skip_serializing_if = "Option::is_none")]
    pub page_scale_factor: Option<f64>,
    #[serde(rename = "deviceWidth", skip_serializing_if = "Option::is_none")]
    pub device_width: Option<f64>,
    #[serde(rename = "deviceHeight", skip_serializing_if = "Option::is_none")]
    pub device_height: Option<f64>,
}

/// A viewer of a context's screencast. Dropping `frames` does not stop the cast:
/// call [`BrowserEngine::stop_screencast`] with `viewer`.
pub struct Screencast {
    pub viewer: u64,
    pub frames: mpsc::Receiver<Frame>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct InputPayload {
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub text: Option<String>,
    pub key: Option<String>,
    #[serde(rename = "deltaX")]
    pub delta_x: Option<f64>,
    #[serde(rename = "deltaY")]
    pub delta_y: Option<f64>,
    pub button: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputKind {
    Click,
    Type,
    Scroll,
    MouseMove,
    Keypress,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefAction {
    Click,
    DoubleClick,
    TripleClick,
    Type,
    Fill,
    Select,
    Press,
    Hover,
    Focus,
    Check,
    Uncheck,
    Clear,
}

impl RefAction {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "click" => Self::Click,
            "dblclick" => Self::DoubleClick,
            "triple_click" => Self::TripleClick,
            "type" => Self::Type,
            "fill" => Self::Fill,
            "select" => Self::Select,
            "press" => Self::Press,
            "hover" => Self::Hover,
            "focus" => Self::Focus,
            "check" => Self::Check,
            "uncheck" => Self::Uncheck,
            "clear" => Self::Clear,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Default)]
pub struct ActPayload {
    pub text: Option<String>,
    pub value: Option<String>,
    pub key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TextResult {
    pub text: String,
    pub truncated: bool,
    pub length: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AriaSnapshot {
    pub url: String,
    pub title: String,
    #[serde(rename = "ariaSnapshot")]
    pub aria_snapshot: String,
}

pub struct Resource {
    pub status: u16,
    pub content_type: String,
    pub body: Vec<u8>,
}

/// What the route and tool layer needs from the browser engine.
///
/// Snapshots, described elements and storage state travel as [`Value`]: they
/// are produced by in-page scripts and must reach the caller byte for byte.
#[async_trait]
pub trait BrowserEngine: Send + Sync {
    /// The address a viewer's pane says it shows, before its context exists: it
    /// may decide which engine builds it.
    fn expect_url(&self, _id: &str, _url: &str) {}

    async fn create_context(&self, id: &str, opts: CreateOptions) -> EngineResult<()>;
    async fn destroy_context(&self, id: &str) -> EngineResult<()>;
    /// `getOrCreate`: every operation below does this itself where Bun does.
    async fn ensure_context(&self, id: &str) -> EngineResult<()>;
    fn list_contexts(&self) -> Vec<ContextInfo>;
    fn url_of(&self, id: &str) -> Option<UrlInfo>;
    fn is_launched(&self) -> bool;
    async fn target_id(&self, id: &str) -> Option<String>;
    async fn close(&self);

    async fn navigate(&self, id: &str, url: &str, timeout_ms: Option<u64>) -> EngineResult<NavResult>;
    async fn go_back(&self, id: &str) -> EngineResult<PageInfo>;
    async fn go_forward(&self, id: &str) -> EngineResult<PageInfo>;
    async fn reload(&self, id: &str) -> EngineResult<()>;
    /// `nav_pending` / `nav_failed` frame a newly opened viewer should receive.
    fn nav_replay(&self, id: &str) -> Option<Value>;

    async fn click(&self, id: &str, at: Point, button: Option<&str>) -> EngineResult<()>;
    async fn click_selector(&self, id: &str, selector: &str, button: Option<&str>) -> EngineResult<()>;
    async fn fill_selector(&self, id: &str, selector: &str, value: &str) -> EngineResult<()>;
    async fn type_text(&self, id: &str, text: &str) -> EngineResult<()>;
    async fn keypress(&self, id: &str, key: &str) -> EngineResult<()>;
    async fn scroll(&self, id: &str, at: Point, delta_x: f64, delta_y: f64) -> EngineResult<()>;
    async fn hover(&self, id: &str, at: Point) -> EngineResult<()>;
    async fn dispatch_input(&self, id: &str, kind: InputKind, payload: InputPayload) -> EngineResult<()>;
    async fn resize(&self, id: &str, size: Viewport, device_scale_factor: Option<f64>) -> EngineResult<()>;
    /// Size the page is laid out at right now.
    async fn viewport(&self, id: &str) -> EngineResult<Viewport>;

    async fn screenshot(&self, id: &str, opts: ScreenshotOptions) -> EngineResult<Vec<u8>>;
    async fn start_screencast(&self, id: &str, opts: ScreencastOptions) -> EngineResult<Screencast>;
    /// `None` tears the whole cast down.
    async fn stop_screencast(&self, id: &str, viewer: Option<u64>);

    /// The ref-based snapshot (`{url, title, tree, total, truncated}`).
    async fn snapshot(&self, id: &str, max: Option<u32>) -> EngineResult<Value>;
    async fn act_by_ref(&self, id: &str, reference: u64, action: RefAction, payload: ActPayload) -> EngineResult<()>;
    async fn get_text(&self, id: &str, reference: Option<u64>, max: Option<u64>) -> EngineResult<TextResult>;
    async fn extract_fields(&self, id: &str, fields: Value) -> EngineResult<Value>;
    /// `page.evaluate(expression)`: the raw value, `null` for `undefined`.
    async fn evaluate(&self, id: &str, expression: &str) -> EngineResult<Value>;
    /// `evalOnPage`: `{result}` capped at 8000 characters, statements allowed.
    async fn eval_expression(&self, id: &str, expression: &str) -> EngineResult<Value>;
    /// Engine a context is (re)created on from now; `Default` clears it.
    fn set_engine_hint(&self, id: &str, engine: EngineKind);
    /// DOM co-browse: the bootstrap events, `None` where the page cannot be mirrored.
    async fn enable_dom_mode(&self, id: &str) -> EngineResult<Option<Vec<Value>>>;
    async fn set_dom_emit(&self, id: &str, on: bool);
    /// Wait, bounded, for the network to go quiet after a mutating action.
    async fn settle(&self, id: &str, timeout_ms: u64) -> EngineResult<()>;
    async fn accessibility_snapshot(&self, id: &str) -> EngineResult<AriaSnapshot>;

    /// DOM walker for `browser_observe`: the indexed elements, as Bun returns them.
    async fn extract_indexed_elements(&self, id: &str, max_elements: Option<u32>) -> EngineResult<Value>;
    /// Base64 JPEG with a numbered box over every element.
    async fn annotated_screenshot(&self, id: &str, elements: Value, quality: Option<u8>) -> EngineResult<String>;
    async fn resolve_element_at(&self, id: &str, at: Point) -> Option<Value>;
    async fn describe_element_at(&self, id: &str, at: Point, screenshot: bool) -> Option<Value>;
    async fn focused_field(&self, id: &str) -> Option<Value>;

    fn console_messages(&self, id: &str) -> Vec<ConsoleMessage>;
    fn network_entries(&self, id: &str) -> Vec<Value>;
    fn last_dialog(&self, id: &str) -> Option<DialogInfo>;
    async fn fetch_resource(&self, id: &str, url: &str) -> EngineResult<Option<Resource>>;

    /// Playwright `storageState` shape (cookies + per-origin localStorage).
    async fn export_storage_state(&self, id: &str) -> EngineResult<Value>;
    /// Returns `{cookies, origins}` counts.
    async fn import_storage_state(&self, id: &str, state: Value) -> EngineResult<Value>;
    async fn flush_storage_state(&self, id: &str) -> bool;
    async fn save_cookies(&self, id: &str);
    async fn load_cookies(&self, id: &str);
    async fn site_data_records(&self, id: &str) -> Value;
    async fn forget_site(&self, id: &str, display_names: &[String]) -> Value;

    /// Frames for the context's viewers (`agent_active`).
    fn set_agent_action(&self, id: &str, action: Option<&str>);
    fn broadcast_agent_active(&self, id: &str, active: bool);
}
