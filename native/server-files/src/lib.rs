//! Files and git of the Topics server, without a transport.
//!
//! `handle` answers the routes of `server/routes/files.ts` (all but the AI commit
//! message, which needs a model provider) and the file-only ones of `media.ts`.
//! It returns `None` for anything else, which the front hands to Bun.
//!
//! What stays with the host: the list of known project folders (read from tables
//! other slices own), multipart parsing, the topic store, the model of the commit
//! message and the rate gate of network git calls. A front leaves the watchers to
//! Bun; alone, `watch` runs them (`Response::watch`).

// The refusal of a route IS its response: large as an error type, and returned once.
#![allow(clippy::result_large_err)]

pub mod commit;
pub mod exec;
mod files;
mod flat;
mod git;
pub mod home;
pub mod host;
mod ignored;
mod media;
mod native;
pub mod paths;
mod scripts;
pub mod served;
mod trash;
pub mod watch;

#[cfg(all(test, unix))]
mod boundary_tests;

use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub use files::{invalidate_file_tree, HEAVY_DIRS};
pub use ignored::all_ignored;
pub use trash::{has_trash, move_to_trash, move_to_trash_dir};
pub use git::{invalidate_status, refresh_status};
pub use native::{set_git_switch, snapshots as native_snapshots};
use serde_json::{json, Value};

pub trait Host: Sync {
    /// Real paths of the project folders the server knows. `fresh` asks to read
    /// them again, before a refusal that a stale list would cause.
    fn project_dirs(&self, fresh: bool) -> Vec<PathBuf>;
    /// Where undo backups are kept (`<state dir>/.backups`).
    fn backups_dir(&self) -> PathBuf;
    fn uploads_dir(&self) -> PathBuf;
    fn app_data_dir(&self) -> PathBuf;
    /// Folders `/api/media` serves besides the project folders.
    fn media_dirs(&self) -> Vec<PathBuf>;
    /// Where the context files of the topics are kept (`<state dir>/context-files`).
    fn context_dir(&self) -> PathBuf {
        PathBuf::new()
    }
    /// The topic store; `None` leaves the context file routes unanswered.
    fn context_topics(&self) -> Option<&dyn ContextTopics> {
        None
    }
    /// Waits for a slot before a call that reaches GitHub.
    fn network_gate(&self) -> Result<(), String> {
        Ok(())
    }
}

pub enum ContextTopic {
    Missing,
    /// The registered global coordinator, which gets no file storage.
    Coordinator,
    Ordinary,
}

/// The part of the topic store the context files write.
pub trait ContextTopics: Send + Sync {
    fn topic(&self, id: &str) -> Result<ContextTopic, String>;
    fn add_file(&self, id: &str, path: &str) -> Result<(), String>;
    fn remove_file(&self, id: &str, path: &str) -> Result<(), String>;
}

pub struct FormPart {
    pub name: String,
    /// Set for a file part.
    pub file_name: Option<String>,
    pub content_type: Option<String>,
    pub data: Vec<u8>,
}

pub enum Body {
    Bytes(Vec<u8>),
    Form(Vec<FormPart>),
}

pub struct Request {
    pub method: String,
    pub path: String,
    /// Decoded, in the order of the URL.
    pub query: Vec<(String, String)>,
    /// Names in lower case.
    pub headers: Vec<(String, String)>,
    pub body: Body,
}

impl Request {
    pub(crate) fn param(&self, name: &str) -> Option<&str> {
        self.query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
    /// A query parameter that is there and not empty.
    pub(crate) fn filled(&self, name: &str) -> Option<&str> {
        self.param(name).filter(|v| !v.is_empty())
    }
    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
    pub(crate) fn json(&self) -> Value {
        match &self.body {
            Body::Bytes(bytes) => serde_json::from_slice(bytes).unwrap_or(Value::Null),
            Body::Form(_) => Value::Null,
        }
    }
}

/// What a route asks the host to start watching.
#[derive(Debug, PartialEq)]
pub enum Watch {
    GitDir(PathBuf),
    ProjectFiles(PathBuf),
}

pub struct Response {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
    /// Instead of `body`: a slice of a file for the host to stream, so a large
    /// video is never held in memory.
    pub file: Option<FileSlice>,
    pub watch: Option<Watch>,
}

pub struct FileSlice {
    pub path: PathBuf,
    pub offset: u64,
    pub length: u64,
}

impl Response {
    pub(crate) fn new(status: u16, headers: Vec<(&'static str, String)>, body: impl Into<Vec<u8>>) -> Self {
        Response { status, headers, body: body.into(), file: None, watch: None }
    }
    pub(crate) fn text(body: impl Into<Vec<u8>>) -> Self {
        Self::new(200, vec![("content-type", "text/plain; charset=utf-8".into())], body)
    }
}

/// The JSON answer of `ctx.json`.
pub(crate) fn json_status(status: u16, value: Value) -> Response {
    Response::new(status, vec![("content-type", "application/json".into()), ("cache-control", "no-store".into())], value.to_string())
}

pub(crate) fn ok(value: Value) -> Response {
    json_status(200, value)
}

pub(crate) fn fail(status: u16, message: impl Into<String>) -> Response {
    json_status(status, json!({ "error": message.into() }))
}

/// `ctx.errorResponse`: the same body, without `cache-control`.
pub(crate) fn invalid(message: &str) -> Response {
    Response::new(400, vec![("content-type", "application/json".into())], json!({ "error": message }).to_string())
}

pub(crate) type Answer = Result<Response, Response>;

/// `resolveProjectPath`: the resolved path when its REAL path is inside a known project.
/// The one boundary: whoever else asks "is this a project folder" calls this.
pub fn project_path(host: &dyn Host, input: &str) -> Option<PathBuf> {
    if input.is_empty() {
        return None;
    }
    let expanded = match input.strip_prefix('~') {
        Some(rest) => {
            let home = exec::home_dir();
            if home.as_os_str().is_empty() {
                return None;
            }
            format!("{}{rest}", paths::text(&home))
        }
        None => input.to_owned(),
    };
    let resolved = paths::resolve(&expanded);
    if expanded.contains('\0') || paths::is_secret(&paths::text(&resolved)) {
        return None;
    }
    let real = paths::real_for_new_entry(&resolved)?;
    if paths::is_secret(&paths::text(&real)) {
        return None;
    }
    let inside = |dirs: Vec<PathBuf>| dirs.iter().any(|dir| paths::is_inside(&real, dir));
    (inside(host.project_dirs(false)) || inside(host.project_dirs(true))).then_some(resolved)
}

pub(crate) fn allowed_path(host: &dyn Host, input: &str) -> Result<PathBuf, Response> {
    project_path(host, input).ok_or_else(|| invalid("Invalid path"))
}

/// Writers of the backup index take turns (one process owns it).
pub(crate) static BACKUPS: Mutex<()> = Mutex::new(());

/// A string field of the body, when it is there and not empty.
pub(crate) fn field<'a>(body: &'a Value, name: &str) -> Option<&'a str> {
    body.get(name).and_then(Value::as_str).filter(|v| !v.is_empty())
}

pub fn handle(host: &dyn Host, request: &Request) -> Option<Response> {
    let route = (request.method.as_str(), request.path.as_str());
    let answer = files::route(host, request, route)
        .or_else(|| git::route(host, request, route))
        .or_else(|| media::route(host, request, route))?;
    Some(answer.unwrap_or_else(|refusal| refusal))
}

/// The same, for who sits at this computer: a file of `~/.claude` that is no
/// credential also opens and is saved. Only the named file: nothing is listed,
/// moved or thrown away there, and a link that leaves the folder leads nowhere.
pub fn handle_here(host: &dyn Host, request: &Request) -> Option<Response> {
    let asked = match (request.method.as_str(), request.path.as_str()) {
        ("GET", "/api/files/content") => request.filled("path").map(str::to_owned),
        ("POST", "/api/files/save") => field(&request.json(), "path").map(str::to_owned),
        _ => None,
    };
    match asked.filter(|path| project_path(host, path).is_none()).and_then(|path| claude_file(&path)) {
        Some(file) => handle(&WithFile { host, file }, request),
        None => handle(host, request),
    }
}

/// The real path of `input` when it is below `~/.claude` and its name, or the one
/// it leads to, is not the name of a key.
fn claude_file(input: &str) -> Option<PathBuf> {
    let home = paths::real_or_same(&exec::home_dir());
    let path = match input.strip_prefix("~/") {
        Some(rest) => paths::resolve(home.join(rest)),
        None => paths::resolve(input),
    };
    let real = paths::real_for_new_entry(&path)?;
    let closed = |path: &Path| paths::is_secret(&paths::text(path)) || home::secret::is_secret_file(&home, path);
    (paths::is_inside(&real, &paths::real_or_same(&home.join(".claude"))) && !closed(&path) && !closed(&real)).then_some(real)
}

/// `host`, and one file more.
struct WithFile<'a> {
    host: &'a dyn Host,
    file: PathBuf,
}

impl Host for WithFile<'_> {
    fn project_dirs(&self, _fresh: bool) -> Vec<PathBuf> {
        vec![self.file.clone()]
    }
    fn backups_dir(&self) -> PathBuf {
        self.host.backups_dir()
    }
    fn uploads_dir(&self) -> PathBuf {
        self.host.uploads_dir()
    }
    fn app_data_dir(&self) -> PathBuf {
        self.host.app_data_dir()
    }
    fn media_dirs(&self) -> Vec<PathBuf> {
        self.host.media_dirs()
    }
}

/// What `--native-selftest` of the server program reads.
pub use topics_native::{git_head_commit_id, native_version};
