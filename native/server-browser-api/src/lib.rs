//! The routes of `server/routes/browser.ts` (slice S10 of the Rust port), with
//! no transport and no browser.
//!
//! What a route needs from outside is a trait: the CDP engine
//! ([`BrowserEngine`]), the native panes of the Mac and the viewers of the
//! streaming socket ([`NativePanes`]), the vision model ([`Vision`]). While Bun
//! runs the browser a front claims only the [`stateless`] routes; the server
//! without Bun answers all of them, [`stateless`] first.

#[path = "../../turn-host/src/connect_ceiling.rs"]
mod connect_ceiling;
mod dispatch;
pub mod engine;
mod framing;
mod http;
mod local_file;
mod loopback;
mod routes;
pub mod slice;
pub mod snapshot;
mod states;
mod tools;

use std::path::PathBuf;

pub use dispatch::{allow_all_schemes, dispatch, Computer};
pub use engine::{BrowserEngine, DomResources, LocalFiles, NativePanes, Resource, Vision};
pub use http::post as https_post;
/// For an adapter that implements the async traits of this crate.
pub use async_trait::async_trait;
pub use framing::{is_framable, is_private_ip, FramingProbe};
pub use local_file::{resolve_agent_nav_url, servable_url};
pub use routes::{collect_browser_context_ids, handle_stateful};
pub use states::safe_handle;
pub use tools::ToolCaches;

use serde_json::{json, Value};

/// The native panes as a registry entry: whoever owns `/ws/browser` installs
/// it, the routes look it up at the moment of the request.
pub struct PanesHandle(pub std::sync::Arc<dyn NativePanes>);

/// A query string, decoded as `URLSearchParams` decodes it.
pub fn parse_query(query: &str) -> Vec<(String, String)> {
    url::form_urlencoded::parse(query.as_bytes()).into_owned().collect()
}

/// What the engine's hooks need from the routes, as a registry entry: they are
/// built by another crate, which looks it up when a hook fires.
pub struct EngineSupport {
    /// A context was torn down: drop its ref cache and vision budget (`onDestroy`).
    pub forget_context: Box<dyn Fn(&str) + Send + Sync>,
    /// [`servable_url`] over this server's allowlist, for the `resolve_url` hook.
    pub resolve_url: Box<dyn Fn(&str) -> Result<Option<String>, String> + Send + Sync>,
}

/// Hands a read-only connection to Bun's database to the closure; does not call it when there is none.
pub type Database<'a> = dyn Fn(&mut dyn FnMut(&rusqlite::Connection)) + Sync + 'a;

pub struct Request {
    pub method: String,
    /// The pathname of the URL, still percent-encoded.
    pub path: String,
    /// Decoded, in the order of the URL.
    pub query: Vec<(String, String)>,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
}

impl Request {
    pub(crate) fn param(&self, name: &str) -> Option<&str> {
        self.query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
    /// `readJSON`: `null` for anything that does not parse.
    pub(crate) fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }
}

#[derive(Debug)]
pub struct Reply {
    pub status: u16,
    /// Names in lower case.
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

impl Reply {
    /// `json()` of `server/utils.ts`: never cached.
    pub fn json(status: u16, value: &Value) -> Self {
        Self {
            status,
            headers: vec![("content-type", "application/json".into()), ("cache-control", "no-store".into())],
            body: value.to_string().into_bytes(),
        }
    }
    pub fn ok(value: Value) -> Self {
        Self::json(200, &value)
    }
    /// `errorResponse()` of `server/utils.ts`, which sets no cache header.
    pub fn error(status: u16, message: &str) -> Self {
        Self { status, headers: vec![("content-type", "application/json".into())], body: json!({ "error": message }).to_string().into_bytes() }
    }
    pub(crate) fn bytes(content_type: &str, cache: Option<&str>, body: Vec<u8>) -> Self {
        let mut headers = vec![("content-type", content_type.to_string())];
        if let Some(cache) = cache {
            headers.push(("cache-control", cache.to_string()));
        }
        Self { status: 200, headers, body }
    }
}

/// Everything the routes reach.
pub struct Deps<'a> {
    pub data_dir: PathBuf,
    /// Root of the Topics files (`~/.topics`), for agent screenshots.
    pub topics_home: PathBuf,
    /// The companion tool's saved logins, when the host has one.
    pub external_states_dir: Option<PathBuf>,
    pub engine: &'a dyn BrowserEngine,
    pub panes: &'a dyn NativePanes,
    pub local_files: Option<&'a dyn LocalFiles>,
    pub caches: &'a ToolCaches,
    pub vision: &'a dyn Vision,
    pub dom: &'a dyn DomResources,
    pub db: &'a Database<'a>,
}

/// The routes that need neither an engine nor a socket, safe to answer while
/// Bun still runs the browser. `None`: not one of them, so it is Bun's.
pub async fn stateless(req: &Request, probe: &FramingProbe, db: &Database<'_>) -> Option<Reply> {
    routes::stateless(req, probe, db).await
}
