//! Slice S3, files and git: `native/server-files` behind HTTP. The library
//! decides every answer; here are the request off the wire, the folders it may
//! touch, and the response onto it.

use std::collections::HashMap;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::extract::{FromRequest, Multipart, Request};
use axum::http::{header, HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::{on, MethodFilter};
use axum::Router;
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_core::{dirs, paths, Ctx, Reply, Slice};
use topics_server_files as files;

/// Bun's own limit on a request body.
const MAX_BODY: usize = 128 * 1024 * 1024;

const GET: MethodFilter = MethodFilter::GET;
const POST: MethodFilter = MethodFilter::POST;
const DELETE: MethodFilter = MethodFilter::DELETE;

/// What `files::handle` answers.
const ROUTES: &[(MethodFilter, &str)] = &[
    (GET, "/api/files"), (GET, "/api/files/search"), (GET, "/api/files/content"), (POST, "/api/files/save"),
    (POST, "/api/files/apply-edit"), (POST, "/api/files/undo-edit"), (POST, "/api/files/create"), (POST, "/api/files/rename"),
    (DELETE, "/api/files/delete"), (POST, "/api/files/move"), (POST, "/api/files/copy"), (POST, "/api/files/duplicate"),
    (POST, "/api/files/reveal"), (GET, "/api/files/flat"), (GET, "/api/files/package-scripts"), (POST, "/api/files/upload"),
    (GET, "/api/git/status"), (GET, "/api/git/diff"), (GET, "/api/git/hunks"), (POST, "/api/git/apply-hunks"),
    (GET, "/api/git/branches"), (POST, "/api/git/checkout"), (GET, "/api/git/log"), (GET, "/api/git/show"),
    (GET, "/api/git/commit-files"), (POST, "/api/git/stage"), (POST, "/api/git/stage-all"), (GET, "/api/git/diff-summary"),
    (POST, "/api/git/unstage"), (POST, "/api/git/unstage-all"), (POST, "/api/git/discard"), (POST, "/api/git/commit"),
    (POST, "/api/git/pull"), (POST, "/api/git/fetch"), (POST, "/api/git/push"), (POST, "/api/git/init"),
    (POST, "/api/git/create-branch"), (POST, "/api/git/delete-branch"), (GET, "/api/git/remotes"), (POST, "/api/git/remote-add"),
    (POST, "/api/git/remote-remove"), (GET, "/api/git/line-changes"),
    (GET, "/api/media-cleanup/removed"), (GET, "/api/media"), (POST, "/api/upload-image"), (POST, "/api/upload"),
];

#[derive(Default)]
struct Shared {
    projects: Mutex<Option<(Instant, Vec<PathBuf>)>>,
    /// When Bun was last asked to watch a folder.
    watched: Mutex<HashMap<String, Instant>>,
}

#[derive(Default)]
pub struct Files(Arc<Shared>);

impl Slice for Files {
    fn id(&self) -> &str {
        "files"
    }

    fn router(&self) -> Router<Ctx> {
        ROUTES.iter().fold(Router::new(), |router, (method, path)| {
            let shared = self.0.clone();
            router.route(path, on(*method, move |ctx: Ctx, req: Request| answer(shared, ctx, req)))
        })
    }
}

async fn answer(shared: Arc<Shared>, ctx: Ctx, req: Request) -> Response {
    let method = req.method().as_str().to_string();
    let path = req.uri().path().to_string();
    let query = url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes()).into_owned().collect();
    let headers: Vec<(String, String)> = req.headers().iter().map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned())).collect();
    let body = match body_of(req).await {
        Ok(body) => body,
        Err(refusal) => return refusal,
    };
    let asked = files::Request { method, path, query, headers, body };
    let host = Host { shared: shared.clone(), ctx: ctx.clone(), state: dirs::state_dir(&root()) };
    // git and the file system block: off the threads that move bytes.
    let Ok(answered) = tokio::task::spawn_blocking(move || files::handle(&host, &asked)).await else {
        return Reply::error(500, "Internal Server Error");
    };
    let Some(reply) = answered else { return Reply::error(404, "Not Found") };
    if let Some(watch) = reply.watch {
        ask_bun_to_watch(&shared, &ctx, watch);
    }
    let body = match reply.file {
        None => Body::from(reply.body),
        Some(slice) => match stream(slice).await {
            Ok(body) => body,
            Err(error) => return Reply::error(500, &error.to_string()),
        },
    };
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    for (name, value) in reply.headers {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_bytes(value.as_bytes())) {
            response.headers_mut().append(name, value);
        }
    }
    response
}

/// The checkout Bun runs from, as the front was told.
fn root() -> PathBuf {
    std::env::var_os("TOPICS_FRONT_ROOT").map(PathBuf::from).or_else(|| std::env::current_dir().ok()).unwrap_or_default()
}

async fn body_of(req: Request) -> Result<files::Body, Response> {
    let form = req.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.starts_with("multipart/form-data"));
    let too_large = || Reply::error(413, "Payload Too Large");
    if !form {
        return axum::body::to_bytes(req.into_body(), MAX_BODY).await.map(|b| files::Body::Bytes(b.to_vec())).map_err(|_| too_large());
    }
    let mut req = req;
    req.extensions_mut().insert(axum::extract::DefaultBodyLimit::max(MAX_BODY));
    let req = axum::RequestExt::with_limited_body(req);
    let Ok(mut parts) = Multipart::from_request(req, &()).await else { return Ok(files::Body::Form(Vec::new())) };
    let mut form = Vec::new();
    loop {
        let field = match parts.next_field().await {
            Ok(Some(field)) => field,
            Ok(None) => return Ok(files::Body::Form(form)),
            Err(error) if error.status() == StatusCode::PAYLOAD_TOO_LARGE => return Err(too_large()),
            Err(_) => return Ok(files::Body::Form(Vec::new())),
        };
        let name = field.name().unwrap_or("").to_string();
        let file_name = field.file_name().map(str::to_string);
        // "Unknown" is left out, as Bun does: the library then goes by the file name.
        let content_type = field.content_type().filter(|t| *t != "application/octet-stream").map(str::to_string);
        let data = field.bytes().await.map_err(|_| too_large())?.to_vec();
        form.push(files::FormPart { name, file_name, content_type, data });
    }
}

/// A slice of a file, read as it is sent: a large video is never held in memory.
async fn stream(slice: files::FileSlice) -> std::io::Result<Body> {
    let mut file = tokio::fs::File::open(&slice.path).await?;
    file.seek(SeekFrom::Start(slice.offset)).await?;
    Ok(Body::from_stream(futures_util::stream::try_unfold(file.take(slice.length), |mut rest| async move {
        let mut chunk = vec![0u8; 64 * 1024];
        let read = rest.read(&mut chunk).await?;
        chunk.truncate(read);
        Ok::<_, std::io::Error>((read > 0).then(|| (Bytes::from(chunk), rest)))
    })))
}

/// The watchers that push `git` and file events live in Bun, and Bun starts them
/// when the same route is asked of it.
fn ask_bun_to_watch(shared: &Shared, ctx: &Ctx, watch: files::Watch) {
    let (route, dir) = match watch {
        files::Watch::GitDir(dir) => ("/api/git/status", dir),
        files::Watch::ProjectFiles(dir) => ("/api/files", dir),
    };
    let encoded: String = url::form_urlencoded::byte_serialize(paths::text(&dir).as_bytes()).collect();
    let call = format!("{route}?path={encoded}");
    {
        let mut watched = shared.watched.lock().unwrap_or_else(|p| p.into_inner());
        if watched.get(&call).is_some_and(|at| at.elapsed() < Duration::from_secs(60)) {
            return;
        }
        watched.insert(call.clone(), Instant::now());
    }
    let bun = ctx.bun.clone();
    tokio::spawn(async move {
        if let Err(error) = bun.call("GET", &call, Value::Null).await {
            eprintln!("[front] watch: {error}");
        }
    });
}

struct Host {
    shared: Arc<Shared>,
    ctx: Ctx,
    state: PathBuf,
}

/// The two app data roots of `appDataRoots`.
fn app_roots() -> [PathBuf; 2] {
    [dirs::app_data_dir(), dirs::topics_home()]
}

impl files::Host for Host {
    fn project_dirs(&self, fresh: bool) -> Vec<PathBuf> {
        // The same window as `server/utils.ts`: 5 s, or 500 ms before a refusal.
        let window = if fresh { Duration::from_millis(500) } else { Duration::from_secs(5) };
        let mut cached = self.shared.projects.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, dirs)) = cached.as_ref() {
            if at.elapsed() < window {
                return dirs.clone();
            }
        }
        let known = self.ctx.db.read_blocking(recorded_paths).unwrap_or_else(|error| {
            eprintln!("[front] project folders: {error}");
            Vec::new()
        });
        let dirs = known_dirs(known, &self.ctx.home, &dirs::app_data_dir().join("workspace"));
        *cached = Some((Instant::now(), dirs.clone()));
        dirs
    }
    fn backups_dir(&self) -> PathBuf {
        let dir = self.state.join(".backups");
        let _ = std::fs::create_dir_all(&dir);
        dir
    }
    fn uploads_dir(&self) -> PathBuf {
        self.state.join("uploads")
    }
    fn app_data_dir(&self) -> PathBuf {
        dirs::app_data_dir()
    }
    fn media_dirs(&self) -> Vec<PathBuf> {
        let mut found = vec![self.state.join("uploads"), self.state.join("context-files")];
        for root in app_roots() {
            found.extend([root.join("media"), root.join("workspace")]);
        }
        found
    }
}

/// Sources 1 to 5 of `server/services/known-project-dirs.ts`, as recorded. A
/// table that is not there contributes nothing.
fn recorded_paths(db: &Connection) -> rusqlite::Result<Vec<String>> {
    let column = |sql: &str| -> Vec<String> {
        let read = || -> rusqlite::Result<Vec<Option<String>>> { db.prepare(sql)?.query_map([], |r| r.get(0))?.collect() };
        read().unwrap_or_default().into_iter().flatten().collect()
    };
    let mut found = column("SELECT path FROM projects");
    found.extend(column("SELECT DISTINCT project_path FROM topics WHERE project_path IS NOT NULL AND project_path != ''"));
    found.extend(column("SELECT abs_path FROM worktrees"));
    found.extend(column("SELECT DISTINCT cwd FROM terminal_sessions"));
    for value in column("SELECT value FROM ui_state") {
        found.extend(project_tokens(&value));
    }
    Ok(found)
}

/// `projectPathTokensIn`: the `project:` pane ids of the saved UI state.
fn project_tokens(value: &str) -> Vec<String> {
    static TOKEN: std::sync::LazyLock<Option<regex::Regex>> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"project:((?:%2[Ff]|/|[A-Za-z](?::|%3[Aa])(?:\\\\|[\\/]|%5[Cc]))(?:\\\\|[^"\\])*)"#).ok()
    });
    let Some(token) = TOKEN.as_ref() else { return Vec::new() };
    token
        .captures_iter(value)
        .map(|found| {
            let raw = found[1].replace("\\\\", "\\");
            percent_decode(&raw).unwrap_or(raw)
        })
        .collect()
}

/// `decodeURIComponent`: `None` where it would throw.
fn percent_decode(text: &str) -> Option<String> {
    let mut out = Vec::with_capacity(text.len());
    let mut bytes = text.bytes();
    while let Some(byte) = bytes.next() {
        if byte != b'%' {
            out.push(byte);
            continue;
        }
        let pair = [bytes.next()?, bytes.next()?];
        out.push(u8::from_str_radix(std::str::from_utf8(&pair).ok()?, 16).ok()?);
    }
    String::from_utf8(out).ok()
}

const SKIPPED: [&str; 4] = ["node_modules", "memory", "backups", "test-results"];
const MARKERS: [&str; 15] = [
    ".git", "package.json", "CLAUDE.md", "Cargo.toml", "go.mod", "pyproject.toml", "Makefile", "README.md",
    "tsconfig.json", "requirements.txt", "Dockerfile", "index.html", "server.ts", "server.py", "server.js",
];

/// Real paths, without home or anything above it, and the projects of the workspace.
fn known_dirs(recorded: Vec<String>, home: &Path, workspace: &Path) -> Vec<PathBuf> {
    let workspace_projects = std::fs::read_dir(workspace).into_iter().flatten().flatten().filter_map(|entry| {
        let name = entry.file_name().to_string_lossy().into_owned();
        let project = entry.file_type().ok()?.is_dir() && !name.starts_with('.') && !SKIPPED.contains(&name.as_str())
            && MARKERS.iter().any(|m| entry.path().join(m).exists());
        project.then(|| entry.path())
    });
    let home = paths::real_or_same(home);
    let mut seen = std::collections::HashSet::new();
    let mut out = std::collections::BTreeSet::new();
    for path in recorded.into_iter().map(PathBuf::from).chain(workspace_projects) {
        if path.as_os_str().is_empty() || !seen.insert(path.clone()) {
            continue;
        }
        let Ok(real) = paths::real(&path) else { continue };
        // A root at home or above it is no boundary at all.
        if real.parent().is_none() || paths::is_inside(&home, &real) {
            continue;
        }
        out.insert(real);
    }
    out.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_panes_of_the_saved_state_are_read_in_both_spellings() {
        let value = r#"{"a":"project:%2Fsrv%2Fone","b":["project:/srv/two"],"c":"project:C:\\work"}"#;
        assert_eq!(project_tokens(value), ["/srv/one", "/srv/two", r"C:\work"]);
    }
}
