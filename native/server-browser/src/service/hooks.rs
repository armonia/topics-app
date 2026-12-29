//! What the server around the engine decides.

use std::sync::Arc;

use serde_json::Value;

use crate::engine::Viewport;
use crate::nav::Publish;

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
    /// May the shared Chromium go to the background, given these live contexts?
    /// One person on any of them is enough to say no.
    pub background_wanted: Arc<dyn Fn(&[String]) -> bool + Send + Sync>,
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
            // Without a criterion no context is an agent's: only an empty
            // browser has nobody waiting on it.
            background_wanted: Arc::new(|contexts| contexts.is_empty()),
        }
    }
}
