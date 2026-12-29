//! What the sockets ask of the server's own browser: the part of
//! `BrowserService` they call. A trait so the wiring is tested with a fake.

use std::path::Path;
use std::sync::{Arc, OnceLock};

use async_trait::async_trait;
use serde_json::Value;

use crate::sidecar::{self, EngineRegistry};
use crate::{BrowserEngine, ChromiumEngine, ImageFormat, InputKind, InputPayload, Screencast, ScreencastOptions, Viewport};

pub type PaneResult<T> = Result<T, String>;

#[async_trait]
pub trait PaneBrowser: Send + Sync + 'static {
    fn nav_replay(&self, id: &str) -> Option<Value>;
    fn expect_url(&self, id: &str, url: &str);
    fn url_of(&self, id: &str) -> Option<String>;
    fn broadcast_agent_active(&self, id: &str, active: bool);
    async fn start_screencast(&self, id: &str) -> PaneResult<Screencast>;
    async fn stop_screencast(&self, id: &str, viewer: u64);
    /// `Ok(Some)`: the page stayed where it was, and every viewer was already told.
    async fn navigate(&self, id: &str, url: &str) -> PaneResult<Option<String>>;
    async fn dispatch_input(&self, id: &str, action: &str, payload: Value) -> PaneResult<()>;
    async fn focused_field(&self, id: &str) -> Option<Value>;
    async fn resize(&self, id: &str, width: u32, height: u32, device_scale_factor: Option<f64>) -> PaneResult<()>;
    async fn destroy_context(&self, id: &str) -> PaneResult<()>;
    async fn flush_storage_state(&self, id: &str);
    async fn enable_dom_mode(&self, id: &str) -> PaneResult<Option<Vec<Value>>>;
    async fn set_dom_emit(&self, id: &str, on: bool);
    async fn target_id(&self, id: &str) -> Option<String>;
    async fn switch_engine(&self, id: &str, chromium: bool) -> PaneResult<()>;
    /// A viewer came or went: who is using the shared browser may have changed.
    fn refresh_priority(&self, _reason: &str) {}
    /// For the toolbar badge of a pane on the sidecar.
    fn extensions_count(&self) -> u64;
}

/// The real one, over the engine of this process.
pub struct ChromiumPane {
    engine: Arc<ChromiumEngine>,
    registry: Arc<EngineRegistry>,
    extensions: OnceLock<u64>,
}

impl ChromiumPane {
    pub fn new(engine: Arc<ChromiumEngine>, registry: Arc<EngineRegistry>) -> Self {
        Self { engine, registry, extensions: OnceLock::new() }
    }
}

#[async_trait]
impl PaneBrowser for ChromiumPane {
    fn refresh_priority(&self, reason: &str) {
        self.engine.refresh_background_priority(reason);
    }
    fn nav_replay(&self, id: &str) -> Option<Value> {
        self.engine.nav_replay(id)
    }
    fn expect_url(&self, id: &str, url: &str) {
        self.engine.expect_url(id, url);
    }
    fn url_of(&self, id: &str) -> Option<String> {
        self.engine.url_of(id).map(|u| u.url)
    }
    fn broadcast_agent_active(&self, id: &str, active: bool) {
        self.engine.broadcast_agent_active(id, active);
    }
    async fn start_screencast(&self, id: &str) -> PaneResult<Screencast> {
        let options = ScreencastOptions { format: ImageFormat::Jpeg, ..Default::default() };
        self.engine.start_screencast(id, options).await.map_err(|e| e.0)
    }
    async fn stop_screencast(&self, id: &str, viewer: u64) {
        self.engine.stop_screencast(id, Some(viewer)).await;
    }
    async fn navigate(&self, id: &str, url: &str) -> PaneResult<Option<String>> {
        self.engine.navigate(id, url, None).await.map(|r| r.error.filter(|e| !e.is_empty())).map_err(|e| e.0)
    }
    async fn dispatch_input(&self, id: &str, action: &str, payload: Value) -> PaneResult<()> {
        let kind = match action {
            "click" => InputKind::Click,
            "type" => InputKind::Type,
            "scroll" => InputKind::Scroll,
            "mousemove" => InputKind::MouseMove,
            "keypress" => InputKind::Keypress,
            other => return Err(format!("unknown input action: {other}")),
        };
        let payload: InputPayload = serde_json::from_value(payload).map_err(|e| e.to_string())?;
        self.engine.dispatch_input(id, kind, payload).await.map_err(|e| e.0)
    }
    async fn focused_field(&self, id: &str) -> Option<Value> {
        self.engine.focused_field(id).await
    }
    async fn resize(&self, id: &str, width: u32, height: u32, device_scale_factor: Option<f64>) -> PaneResult<()> {
        self.engine.resize(id, Viewport { width, height }, device_scale_factor).await.map_err(|e| e.0)
    }
    async fn destroy_context(&self, id: &str) -> PaneResult<()> {
        self.engine.destroy_context(id).await.map_err(|e| e.0)
    }
    async fn flush_storage_state(&self, id: &str) {
        self.engine.flush_storage_state(id).await;
    }
    async fn enable_dom_mode(&self, id: &str) -> PaneResult<Option<Vec<Value>>> {
        self.engine.enable_dom_mode(id).await.map_err(|e| e.0)
    }
    async fn set_dom_emit(&self, id: &str, on: bool) {
        self.engine.set_dom_emit(id, on).await;
    }
    async fn target_id(&self, id: &str) -> Option<String> {
        self.engine.target_id(id).await
    }
    async fn switch_engine(&self, id: &str, chromium: bool) -> PaneResult<()> {
        crate::service::switch_engine(self.engine.as_ref(), &self.registry, id, chromium).await.map_err(|e| e.0)
    }
    fn extensions_count(&self) -> u64 {
        *self.extensions.get_or_init(|| sidecar::pick_extensions(&sidecar::extension_dirs(Path::new(&sidecar::home_dir()))).len() as u64)
    }
}
