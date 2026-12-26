//! What the routes need from the live browser. The CDP engine is another crate's
//! work (`native/server-browser`); these are the operations of `BrowserService`
//! and `BrowserOps` that the routes call, with errors as the message Bun would
//! have put in its answer.

use async_trait::async_trait;
use serde_json::Value;

use crate::snapshot::Snapshot;

pub type Result<T> = std::result::Result<T, String>;

#[derive(Default)]
pub struct ShotOptions {
    /// `jpeg` or `png`; `None` is the engine's default.
    pub format: Option<String>,
    pub quality: Option<f64>,
    pub full_page: Option<bool>,
}

pub struct Ariasnapshot {
    pub url: String,
    pub title: String,
    pub aria_snapshot: String,
}

/// A resource of a page, fetched through its context for a DOM mirror viewer.
pub struct Resource {
    pub status: u16,
    pub content_type: String,
    pub body: Vec<u8>,
}

pub struct ForgetResult {
    pub supported: bool,
    pub removed: u64,
    pub error: Option<String>,
}

#[async_trait]
pub trait BrowserEngine: Send + Sync {
    fn is_launched(&self) -> bool;
    fn list_contexts(&self) -> Vec<Value>;
    /// The answer of `GET /api/browsers/engines`.
    fn engine_info(&self) -> Value;
    fn url_of(&self, id: &str) -> Option<Value>;
    fn console_messages(&self, id: &str) -> Value;
    /// The requests the page made, the oldest first.
    fn network_entries(&self, id: &str) -> Vec<Value>;
    /// The last `alert`, `confirm` or `prompt`, which closes by itself.
    fn last_dialog(&self, id: &str) -> Option<Value>;

    fn broadcast_agent_active(&self, id: &str, active: bool);
    fn set_agent_action(&self, id: &str, action: &str);
    /// Drops the engine reference a closed pane held, and its engine hint.
    fn release_engine(&self, id: &str);

    async fn navigate(&self, id: &str, url: &str) -> Result<Value>;
    async fn go_back(&self, id: &str) -> Result<Value>;
    async fn go_forward(&self, id: &str) -> Result<Value>;
    async fn reload(&self, id: &str) -> Result<()>;
    async fn click(&self, id: &str, x: &Value, y: &Value, button: &Value, modifiers: &Value) -> Result<()>;
    async fn click_selector(&self, id: &str, selector: &Value, button: &Value) -> Result<()>;
    async fn fill_selector(&self, id: &str, selector: &Value, value: &Value) -> Result<()>;
    async fn type_text(&self, id: &str, text: &Value) -> Result<()>;
    async fn keypress(&self, id: &str, key: &Value) -> Result<()>;
    async fn scroll(&self, id: &str, x: &Value, y: &Value, delta_x: &Value, delta_y: &Value) -> Result<()>;
    async fn hover(&self, id: &str, x: &Value, y: &Value) -> Result<()>;
    async fn resize(&self, id: &str, width: &Value, height: &Value) -> Result<()>;
    async fn evaluate(&self, id: &str, script: &Value) -> Result<Value>;
    async fn screenshot(&self, id: &str, options: ShotOptions) -> Result<Vec<u8>>;
    async fn accessibility_snapshot(&self, id: &str) -> Result<Ariasnapshot>;
    async fn save_cookies(&self, id: &str) -> Result<()>;
    async fn load_cookies(&self, id: &str) -> Result<()>;
    async fn destroy_context(&self, id: &str) -> Result<()>;
    async fn site_data_records(&self, id: &str) -> Result<Value>;
    async fn forget_site(&self, id: &str, display_names: &[String]) -> Result<ForgetResult>;
    async fn element_at_point(&self, id: &str, x: f64, y: f64) -> Result<Option<Value>>;
    async fn describe_element_at_point(&self, id: &str, x: f64, y: f64, screenshot: bool) -> Result<Option<Value>>;

    /// Same network and cookies as the page; `None` when the context is not open.
    async fn fetch_resource(&self, id: &str, url: &str) -> Result<Option<Resource>>;

    // Ref-based operations (`browser-ops-adapter.ts`).
    async fn snapshot(&self, id: &str, max: f64) -> Result<Snapshot>;
    async fn act_by_ref(&self, id: &str, reference: f64, action: &str, text: Option<&str>, value: Option<&str>, key: Option<&str>) -> Result<()>;
    async fn get_text(&self, id: &str, reference: Option<f64>, max: Option<f64>) -> Result<Value>;
    async fn extract_fields(&self, id: &str, fields: &Value) -> Result<Value>;
    /// `{ "result": ... }`.
    async fn eval_expression(&self, id: &str, expression: &str) -> Result<Value>;
    async fn dispatch_input(&self, id: &str, kind: &str, payload: Value) -> Result<()>;
    /// The annotated screenshot of the indexed elements, base64.
    async fn annotated_screenshot(&self, id: &str, max_elements: f64) -> Result<String>;
    async fn viewport(&self, id: &str) -> Result<Value>;
    /// Bounded wait for the network to go idle; never fails.
    async fn settle(&self, id: &str);
    async fn export_storage_state(&self, id: &str) -> Result<Value>;
    /// `{ "cookies": n, "origins": n }`.
    async fn import_storage_state(&self, id: &str, state: &Value) -> Result<Value>;
}

/// The Mac's native panes: the DOM mirror hosts (`native-dom-host.ts`), the
/// delegated executors (`browser-native-delegate.ts`) and the viewer count of
/// the streaming socket.
#[async_trait]
pub trait NativePanes: Send + Sync {
    fn viewer_count(&self, id: &str) -> u64;
    fn is_hosting(&self, id: &str) -> bool;
    fn hosted_page(&self, id: &str) -> Option<Value>;
    fn host_command(&self, id: &str, frame: Value);
    fn is_delegated(&self, id: &str) -> bool;
    async fn delegate_op(&self, id: &str, tool: &str, args: Value) -> Result<Value>;
}

/// The allowlist of `/api/media`, which decides what local file an agent may see.
pub trait LocalFiles: Send + Sync {
    fn is_path_allowed(&self, path: &str) -> bool;
    /// `Err` when the project folders cannot be asked at all.
    fn resolve_project_path(&self, path: &str) -> Result<Option<String>>;
    fn exists(&self, path: &str) -> bool;
    /// How the server reaches itself, e.g. `https://127.0.0.1:3333`.
    fn origin(&self) -> String;
}

/// The external vision model behind `agent/point` and `agent/read-screen`
/// (`moondream-client.ts`): its answers, the soft errors included, go to the agent.
#[async_trait]
pub trait Vision: Send + Sync {
    /// Gives a context its call budget back.
    fn reset(&self, id: &str);
    async fn describe_image(&self, id: &str, image_base64: &str, question: Option<&str>) -> Result<Value>;
    /// `{ "points": [{x, y}] }` in viewport pixels, or `{ "error": ... }`.
    async fn point_object(&self, id: &str, image_base64: &str, description: &str, viewport: &Value) -> Result<Value>;
}

/// Which page resources a mirror viewer reads through this server (`dom-resource-rewrite.ts`).
pub trait DomResources: Send + Sync {
    /// An http(s) URL on a host only this machine reaches.
    fn is_routable(&self, context: &str, url: &str) -> bool;
    /// The token the rewritten URL carries, bound to its context.
    fn has_token(&self, context: &str, token: Option<&str>) -> bool;
}
