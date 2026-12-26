//! The routes of `/api/machines` and `/api/nodes` that the Rust server can answer
//! with what is on disk: the database (read only), a few state files and git.
//!
//! [`handle`] returns `None` for everything else, and the host forwards the request
//! to Bun. That covers the routes not ported at all and, inside a ported route,
//! every case that needs Bun's memory or has to write a table Bun still writes.
//!
//! The host must call it only behind the access gate, and only for a request whose
//! gate verdict carries no pending effect (Bun writes those before routing).

mod capabilities;
mod ingress;
mod model_token;
pub mod ports;
mod repo;
mod retry;
mod runs;
mod scope;
mod serve;
mod worktrees;

pub use serve::{delegated_authorization, Call, Nodes};

/// The device half of `authorizeNodeWorktreeCall`, for the origin's routes of the
/// same name: a paired server that does not hold this node's channel.
pub fn worktree_device_refused(db: &Connection, device: &str) -> rusqlite::Result<bool> {
    Ok(scope::is_node_device(db, device) && !scope::may_drive_node_runs(db, device)?)
}

use std::ffi::OsString;
use std::path::PathBuf;

use rusqlite::Connection;
use serde_json::{json, Value};

/// Who the access gate accepted.
#[derive(Debug, Clone, Default)]
pub struct Identity {
    pub owner: bool,
    pub device_id: Option<String>,
    /// Set only for a delegated node credential (always a guest).
    pub delegated_authorization_id: Option<String>,
}

pub struct Request<'a> {
    pub method: &'a str,
    /// The pathname the gate judged.
    pub pathname: &'a str,
    pub query: Option<&'a str>,
    /// First value of a header, by lowercase name.
    pub header: &'a dyn Fn(&str) -> Option<String>,
    pub identity: &'a Identity,
}

/// What this process reads once from its environment.
#[derive(Debug, Clone)]
pub struct Env {
    /// Bun's `STATE_DIR`.
    pub state_dir: PathBuf,
    /// Bun's `resolveSecretsDir(stateDir)`.
    pub secrets_dir: PathBuf,
    pub hostname: String,
    /// `TOPICS_DECLARED_TOOLS`.
    pub declared_tools: Option<String>,
    /// `PATH`.
    pub search_path: Option<OsString>,
}

impl Env {
    pub fn from_process(state_dir: PathBuf) -> Self {
        let var = |name| std::env::var_os(name).filter(|v| !v.is_empty());
        let own_state = var("TOPICS_DATA_DIR").is_some() || var("DATA_DIR").is_some();
        let secrets_dir = match var("TOPICS_SECRETS_DIR") {
            Some(dir) if !own_state => PathBuf::from(dir),
            _ => state_dir.join(".topics-secrets"),
        };
        Self {
            state_dir,
            secrets_dir,
            hostname: gethostname::gethostname().to_string_lossy().into_owned(),
            declared_tools: std::env::var("TOPICS_DECLARED_TOOLS").ok(),
            search_path: std::env::var_os("PATH"),
        }
    }
}

#[derive(Debug)]
pub enum Body {
    Json(Value),
    /// The host streams this file.
    File(PathBuf),
    /// The host streams the standard output of `git` with these arguments.
    Git(Vec<String>),
    /// Written as it is.
    Text(String),
}

#[derive(Debug)]
pub struct Answer {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Body,
}

/// Bun's `json()`.
pub(crate) fn json_answer(status: u16, value: Value) -> Answer {
    let headers = vec![("content-type", "application/json".into()), ("cache-control", "no-store".into())];
    Answer { status, headers, body: Body::Json(value) }
}

/// Bun's `errorResponse()`: no `Cache-Control`.
pub(crate) fn error_response(status: u16, message: &str) -> Answer {
    Answer { status, headers: vec![("content-type", "application/json".into())], body: Body::Json(json!({ "error": message })) }
}

pub(crate) fn coded(status: u16, error: &str, code: &str) -> Answer {
    json_answer(status, json!({ "error": error, "code": code }))
}

/// `None` leaves the request to Bun. A database that cannot answer does too:
/// Bun meets the same error and answers it its own way.
pub fn handle(db: &Connection, env: &Env, req: &Request) -> Option<Answer> {
    if req.pathname.starts_with("/api/nodes/") {
        nodes(db, env, req).ok().flatten()
    } else {
        model_token::route(db, env, req).ok().flatten()
    }
}

/// `matchRoute` of Bun: same number of segments, parameters percent-decoded.
/// An escape Bun would throw on does not match, so the request goes to Bun.
pub(crate) fn match_one(pathname: &str, pattern: &str) -> Option<String> {
    let (mut path, mut want) = (pathname.split('/'), pattern.split('/'));
    let mut param = None;
    loop {
        match (path.next(), want.next()) {
            (None, None) => return param,
            (Some(p), Some(w)) if w.starts_with(':') => param = Some(decode_component(p)?),
            (Some(p), Some(w)) if p == w => {}
            _ => return None,
        }
    }
}

fn decode_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let pair = text.get(i + 1..i + 3).filter(|h| h.bytes().all(|b| b.is_ascii_hexdigit()))?;
            out.push(u8::from_str_radix(pair, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

const EPOCH_HEADER: &str = "x-topics-primary-epoch";

fn nodes(db: &Connection, env: &Env, req: &Request) -> rusqlite::Result<Option<Answer>> {
    // A call that declares a primary epoch moves Bun's memory of the primary
    // (`guardNodesCall`): refused when stale, adopted when higher, and recorded as
    // a sign of life. Without the header the guard does nothing at all.
    let declares_epoch = (req.header)(EPOCH_HEADER).is_some_and(|raw| {
        let raw = raw.trim();
        !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit())
    });
    if declares_epoch {
        return Ok(None);
    }
    if let Some(refusal) = scope::refuse_foreign_node_run(db, req.pathname, req.identity.device_id.as_deref())? {
        return Ok(Some(refusal));
    }
    if req.method == "GET" && req.pathname == "/api/nodes/capabilities" {
        return Ok(capabilities::answer(env));
    }
    let confined = req.pathname.starts_with("/api/nodes/delegated-runs");
    if !confined && !req.pathname.starts_with("/api/nodes/runs") {
        return Ok(None);
    }
    if !confined && !req.identity.owner {
        return Ok(Some(coded(403, "owner device required", "owner_required")));
    }
    if confined && (req.identity.owner || req.identity.delegated_authorization_id.as_deref().is_none_or(str::is_empty)) {
        return Ok(Some(coded(403, "delegated credential required", "delegated_credential_required")));
    }
    if req.method != "GET" {
        return Ok(None);
    }
    runs::route(db, env, req)
}

#[cfg(test)]
mod serve_tests;
