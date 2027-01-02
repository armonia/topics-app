//! The routes of slice S6 that live on people: access (`server/routes/auth.ts`),
//! account, people and profile. Only what can be answered from the database and
//! the machine is here; a route that writes a table with other writers in Bun, or
//! that reads state Bun holds in memory, is delegated: [`handle`] says
//! [`Outcome::Delegate`] and the caller forwards the request.
//!
//! Parity with Bun comes first: its defects are reproduced, not fixed.

#[path = "../../turn-host/src/outbound_client.rs"]
mod outbound_client;
mod access;
mod db;
mod install;
mod js;
mod people;
mod profile;
pub use profile::owner_name;
pub mod solo;

use serde_json::Value;
use topics_server_core::rusqlite::Connection;

/// What a route needs of a request. No route ported here reads a body.
pub struct Request<'a> {
    pub method: &'a str,
    /// Still percent-encoded, as `url.pathname` is.
    pub path: &'a str,
    pub query: Option<&'a str>,
    /// The paired device the access gate accepted; `None` for the computer itself.
    pub device_id: Option<&'a str>,
    /// Local transport: a loopback peer on the main door.
    pub loopback: bool,
    pub cookie: Option<&'a str>,
}

/// What comes from the process and not from the request or the database.
pub struct Env {
    /// `TOPICS_ACCOUNT_URL`, unparsed.
    pub account_url: Option<String>,
    pub now_ms: i64,
    /// What Bun said a stale GitHub copy is now, after [`Outcome::RefreshGitHub`].
    pub github: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Body {
    Json(Value),
    Svg(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub body: Body,
    /// `Cache-Control`, when Bun sends one.
    pub cache_control: Option<&'static str>,
}

impl Reply {
    /// `ctx.json` of Bun.
    fn json(status: u16, value: Value) -> Self {
        Self { status, body: Body::Json(value), cache_control: Some("no-store") }
    }

    /// `ctx.errorResponse` of Bun: no `Cache-Control`.
    fn error(status: u16, message: &str) -> Self {
        Self { status, body: Body::Json(serde_json::json!({ "error": message })), cache_control: None }
    }

    pub fn content_type(&self) -> &'static str {
        match self.body {
            Body::Json(_) => "application/json",
            Body::Svg(_) => "image/svg+xml; charset=utf-8",
        }
    }

    pub fn bytes(&self) -> Vec<u8> {
        match &self.body {
            Body::Json(value) => topics_server_core::js::stringify(value).into_bytes(),
            Body::Svg(svg) => svg.clone().into_bytes(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Answer(Reply),
    /// This method of this path is Bun's: the registry never sends it here.
    Delegate,
    /// The profile's GitHub copy is stale and only Bun may fetch it: ask Bun for
    /// the person, then call [`handle`] again with [`Env::github`].
    RefreshGitHub,
    /// Bun would have thrown here (an escape it cannot decode, a database error).
    Failed,
}

/// The tables this crate writes: nothing else in Bun writes them.
pub const OWNED_TABLES: &[&str] = &["follows", "friendships"];

/// Does this request write? The caller hands [`handle`] a writable connection then.
pub fn writes(method: &str, path: &str) -> bool {
    matches!(method, "POST" | "DELETE") && path.starts_with("/api/people/")
}

/// The answer to a request. `db` must be writable when [`writes`] says so.
pub fn handle(db: &Connection, env: &Env, req: &Request) -> Outcome {
    let answered = if req.path.starts_with("/api/auth/") {
        access::route(db, env, req)
    } else if req.path.starts_with("/api/people") || req.path == "/api/friendships" {
        people::route(db, env, req)
    } else if req.path.starts_with("/api/profile") {
        profile::route(db, env, req)
    } else {
        Ok(Outcome::Delegate)
    };
    answered.unwrap_or(Outcome::Failed)
}
