//! Projects, worktrees and checkpoints of the Topics server, without a transport.
//!
//! `handle` answers the part of slice S9 that can move today: the reads of
//! `server/routes/projects.ts`, `worktrees.ts` and `checkpoints.ts`, and the
//! manual checkpoint (a JSON file and a git ref, no table). It returns `None`
//! for everything else, which the front hands to Bun: every route that writes a
//! table Bun still writes, or depends on state Bun holds in memory.
//!
//! `None` is also the answer whenever this code cannot be sure to say what Bun
//! says (a database error, an undecodable path, an odd body).

use std::path::PathBuf;

use rusqlite::Connection;
use serde_json::{json, Value};
use topics_server_shared::services::project_visibility as visibility;

mod checkpoints;
mod folders;
mod icon;
mod icon_watch;
mod js;
pub mod pause;
pub mod project_links;
mod projects;
mod quota;
mod restore;
mod roots;
mod rows;
mod turns;
mod worktrees;
pub use checkpoints::Reads;
pub use roots::worktree_root;
mod writes;

pub use icon_watch::{IconChange, IconSeen, IconWatch};
pub use writes::{session_defaults_put, write_project_defaults};

pub use turns::{capture_turn_checkpoint, drop_turn_checkpoints, TurnCheckpoint};

/// What the host knows about the machine and its folders.
pub struct Env {
    /// The home folder of the user running the server.
    pub home: PathBuf,
    /// `TOPICS_HOME`, or `<home>/.topics`.
    pub topics_home: PathBuf,
    /// `TOPICS_WORKTREES_DIR`, when set.
    pub worktrees_dir: Option<String>,
    /// Where Bun keeps its runtime state (`checkpoints/<topic>.json` lives there).
    pub state_dir: PathBuf,
}

pub struct Request<'a> {
    pub method: &'a str,
    /// The pathname as received, still percent-encoded.
    pub path: &'a str,
    /// The query string without `?`.
    pub query: &'a str,
    pub body: &'a [u8],
    /// The paired device of the caller; `None` is the machine itself.
    pub device_id: Option<&'a str>,
}

impl Request<'_> {
    pub(crate) fn param(&self, name: &str) -> Option<String> {
        url::form_urlencoded::parse(self.query.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
    }
}

#[derive(Debug)]
pub struct Reply {
    pub status: u16,
    pub body: Value,
    /// An `errorResponse` of Bun: same JSON, without `cache-control: no-store`.
    pub refusal: bool,
}

impl Reply {
    pub(crate) fn ok(body: Value) -> Reply {
        Reply { status: 200, body, refusal: false }
    }
    /// `ctx.json(.., status)`.
    pub(crate) fn json(status: u16, body: Value) -> Reply {
        Reply { status, body, refusal: false }
    }
    /// `ctx.errorResponse`.
    pub(crate) fn error(status: u16, message: &str) -> Reply {
        Reply { status, body: json!({ "error": message }), refusal: true }
    }
}

enum Route {
    Projects,
    ResolveOpen,
    QuotaLimit,
    Project(String),
    SessionDefaults(String),
    Worktrees,
    Worktree(String),
    Checkpoints(String),
    TurnCheckpoints(String),
}

/// `decodeURIComponent`; `None` where it would throw.
fn decode(segment: &str) -> Option<String> {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            if !hex.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            out.push(u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The claimed routes. Everything not listed stays in Bun.
fn route(method: &str, path: &str) -> Option<Route> {
    // Bun matches the pathname the WHATWG parser normalised; dot segments are left to it.
    let lower = path.to_ascii_lowercase();
    if lower.split('/').any(|s| matches!(s, "." | ".." | "%2e" | ".%2e" | "%2e." | "%2e%2e")) || path.contains('\\') {
        return None;
    }
    let parts: Vec<&str> = path.split('/').collect();
    match (method, parts.as_slice()) {
        ("GET", ["", "api", "projects"]) => Some(Route::Projects),
        ("GET", ["", "api", "projects", "resolve-open"]) => Some(Route::ResolveOpen),
        ("GET", ["", "api", "projects", "quota-limit"]) => Some(Route::QuotaLimit),
        // The icon stays in Bun: it must not be taken for a project id.
        ("GET", ["", "api", "projects", "icon"]) => None,
        ("GET", ["", "api", "projects", id]) if !id.is_empty() => decode(id).map(Route::Project),
        ("GET", ["", "api", "projects", id, "session-defaults"]) => decode(id).map(Route::SessionDefaults),
        ("GET", ["", "api", "worktrees"]) => Some(Route::Worktrees),
        // Git inventory, GC preview and the hook door stay in Bun.
        ("GET", ["", "api", "worktrees", "branches" | "placement" | "register" | "unregister"]) => None,
        ("GET", ["", "api", "worktrees", id]) if !id.is_empty() => decode(id).map(Route::Worktree),
        ("GET" | "POST", ["", "api", "topics", id, "checkpoints"]) => decode(id).map(Route::Checkpoints),
        ("GET", ["", "api", "topics", id, "turn-checkpoints"]) => decode(id).map(Route::TurnCheckpoints),
        _ => None,
    }
}

/// One project row by a column, for the modules beside the writes.
pub(crate) fn by_column(db: &Connection, column: &str, value: &str) -> rusqlite::Result<Option<Value>> {
    Ok(rows::projects(db, &format!("SELECT * FROM projects WHERE {column} = ?"), &[&value])?.into_iter().next())
}

/// Whether `handle` may answer this request: the host buffers the body only then.
pub fn claims(method: &str, path: &str) -> bool {
    route(method, path).is_some()
}

pub fn handle(env: &Env, db: &Connection, request: &Request) -> Option<Reply> {
    let answer = match route(request.method, request.path)? {
        Route::Projects => projects::list(db, request),
        Route::ResolveOpen => projects::resolve_open(db, request),
        Route::QuotaLimit => quota::limit(env, db, request),
        Route::Project(id) => projects::one(db, request, &id),
        Route::SessionDefaults(id) => projects::session_defaults(db, request, &id),
        Route::Worktrees => worktrees::list(db, request),
        Route::Worktree(id) => worktrees::one(db, &id),
        Route::Checkpoints(id) if request.method == "POST" => return checkpoints::create(env, db, request, &id).ok().flatten(),
        Route::Checkpoints(id) => checkpoints::list(env, db, &id),
        Route::TurnCheckpoints(id) => return checkpoints::turn_list(db, &id).ok().flatten(),
    };
    answer.ok().flatten()
}

/// The routes that ask git and write no table: [`handle_with_git`] answers them, so that no
/// connection is held while git works. A rollback and a restore are not among them: they
/// hold the writer on purpose, which keeps a turn from starting under the files they change.
pub fn runs_git(method: &str, path: &str) -> bool {
    match route(method, path) {
        Some(Route::Checkpoints(_)) => method == "POST",
        Some(Route::TurnCheckpoints(_)) => true,
        Some(_) => false,
        None => restore::is_plan(method, path),
    }
}

/// The answer to a request [`runs_git`] names.
pub fn handle_with_git(env: &Env, db: &impl Reads, request: &Request, streaming: &dyn Fn(&str) -> bool) -> Option<Outcome> {
    let answer = match route(request.method, request.path) {
        Some(Route::Checkpoints(id)) if request.method == "POST" => checkpoints::create(env, db, request, &id),
        Some(Route::TurnCheckpoints(id)) => checkpoints::turn_list(db, &id),
        _ => return restore::handle(env, db, None, request, streaming),
    };
    answer.ok().flatten().map(Outcome::from)
}

/// What a writing request did besides answering.
#[derive(Debug)]
pub struct Outcome {
    pub reply: Reply,
    /// Frames for every connected client (`ctx.broadcastToAll`), in order.
    pub frames: Vec<Value>,
    /// A body that is not JSON: content type, extra headers, bytes. `reply.body` is ignored.
    pub raw: Option<Raw>,
    /// A frame with a whole project row (`ctx.broadcastProject`): its type and
    /// the row. After `frames`, and never to everyone alike: each window gets
    /// the row or a retraction, by what it may see.
    pub project: Option<(&'static str, Value)>,
    /// A folder that is no project's any more: its watchers go (`unwatchGitDir`,
    /// `unwatchProjectFiles`).
    pub unwatch: Option<String>,
    /// The icons this request resolved, for [`IconWatch::observe`].
    pub icons: Vec<IconSeen>,
}

#[derive(Debug)]
pub struct Raw {
    pub headers: Vec<(&'static str, String)>,
    pub bytes: Vec<u8>,
}

impl From<Reply> for Outcome {
    fn from(reply: Reply) -> Self {
        Outcome { reply, frames: Vec::new(), raw: None, project: None, unwatch: None, icons: Vec::new() }
    }
}

/// Whatever [`handle`] leaves: the routes that write a table or a folder. `db` is
/// the writer connection, so this server must be the only writer of the tables.
/// `None`: nothing here answers this request.
pub fn write(env: &Env, db: &Connection, request: &Request) -> Option<Outcome> {
    write_while(env, db, request, &|_| false)
}

/// [`write`] in a server that knows which sessions are streaming (`activeStreams`):
/// a restore is refused for them.
pub fn write_while(env: &Env, db: &Connection, request: &Request, streaming: &dyn Fn(&str) -> bool) -> Option<Outcome> {
    // Nobody to verify a person with: what only the person may do is refused.
    let gate = |what: &str| Some(topics_server_shared::server::person_signature::person_only_body(what, None));
    write_gated(env, db, request, streaming, &gate, &|| false)
}

/// `isVerifiedPerson`, asked only when an action needs it: `None` for the
/// person, else the 403 body naming the action (`personOnlyBody`).
pub type PersonGate<'a> = &'a dyn Fn(&str) -> Option<Value>;

/// [`write_while`] in a server that can verify the person. `from_app`: the
/// interface asked and no agent credential came with it (`resolveRequestSigner`),
/// enough for a choice that can be taken back.
pub fn write_gated(env: &Env, db: &Connection, request: &Request, streaming: &dyn Fn(&str) -> bool, gate: PersonGate, from_app: &dyn Fn() -> bool) -> Option<Outcome> {
    if let Some(answer) = folders::handle(db, request) {
        return Some(writes::answered(request, answer));
    }
    writes::handle(env, db, request, gate, from_app).or_else(|| restore::handle(env, db, Some(db), request, streaming))
}

/// `Ok(None)` and `Err` both leave the request to Bun.
pub(crate) type Answer = rusqlite::Result<Option<Reply>>;
