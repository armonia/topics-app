//! The public surface of the crate: a request off the wire goes in, the answer
//! and the work to run after it come out. No transport and no runtime here.

use std::sync::{Arc, Mutex};

use crate::ports::Ports;

/// One request. `path` is percent-encoded as on the wire, `query` is decoded.
#[derive(Debug, Clone, Default)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Request {
    /// `headers.get(name)`: case-insensitive, repeated values joined by `, `.
    pub fn header(&self, name: &str) -> Option<String> {
        let found: Vec<&str> = self.headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str()).collect();
        (!found.is_empty()).then(|| found.join(", "))
    }

    /// `searchParams.get(name)`: the first value.
    pub fn param(&self, name: &str) -> Option<&str> {
        self.query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
}

/// The answer: header names as Bun writes them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// Work Bun started without waiting for it. The caller runs each job once, off
/// the request, after the reply has left; in order when determinism matters.
pub type Job = Box<dyn FnOnce() + Send + 'static>;

pub struct Outcome {
    pub reply: Reply,
    pub after: Vec<Job>,
}

/// The publish-status answer is kept for a short while; a publish empties it.
#[derive(Debug, Clone)]
pub(crate) struct PublishCache {
    pub key: String,
    pub until: i64,
    pub body: serde_json::Value,
}

/// The task and board routes, over the neighbours in [`Ports`].
pub struct TasksApi {
    pub(crate) ports: Arc<dyn Ports>,
    pub(crate) publish_cache: Arc<Mutex<Option<PublishCache>>>,
}

impl TasksApi {
    pub fn new(ports: Arc<dyn Ports>) -> Self {
        Self { ports, publish_cache: Arc::default() }
    }

    /// `None`: not a route of this crate, so whoever asked goes on (to Bun).
    /// Blocks: git, the database and the neighbours; call it off the async threads.
    pub fn handle(&self, request: &Request) -> Option<Outcome> {
        crate::router::handle(self, request)
    }
}

/// Whether [`TasksApi::handle`] may answer this path: what a transport claims.
pub fn claims(path: &str) -> bool {
    const PREFIXES: [&str; 5] = ["/api/tasks/", "/api/all-boards/", "/api/boards/", "/api/orchestrator-sessions/", "/api/sessions/"];
    const EXACT: [&str; 5] = [
        "/api/system/dispatch-capacity",
        "/api/dispatch/memory-queue",
        "/api/dispatch/brakes",
        "/api/dispatch/brakes/lift",
        "/api/mail-waits",
    ];
    PREFIXES.iter().any(|p| path.starts_with(p)) || EXACT.contains(&path) || path.starts_with("/api/mail-waits/")
}
