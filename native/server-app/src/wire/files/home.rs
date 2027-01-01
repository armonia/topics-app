//! `/api/home-files/*` (`server/routes/home-files.ts`): the home folder, for the
//! desktop app of this machine (HOME-FILE-01..08). The door is checked once,
//! before any route is looked at, so a route added below is born closed. The
//! disk is `server-files::home`; here are who may ask, and what is asked of the
//! operating system.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Query};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::Router;
use serde_json::{json, Value};
use topics_server_core::js::now_ms;
use topics_server_core::{Ctx, Reply};
use topics_server_files::exec::{self, Run};
use topics_server_files::home::{Home, HomeError};
use topics_server_files::HEAVY_DIRS;

use crate::wire::chat_around::person::Person;
use crate::App;

#[cfg(test)]
mod door_tests;

const GRANT_HEADER: &str = "x-topics-home-files";
const IDLE_MS: i64 = 12 * 3_600_000;
/// One window is one grant; past this the oldest goes.
const MAX_GRANTS: usize = 32;
/// The undo is offered while a message is on the screen; the item stays in the Trash anyway.
const UNDO_KEPT: usize = 500;
/// How many answers of the index the boundary looks at.
const INDEXED_MAX: usize = 2_000;
/// Past this a read is waiting for somebody, most likely for the answer to a request of macOS.
const READ_LIMIT: Duration = Duration::from_millis(2_500);
/// A write is not told "waiting" while it may still happen: the time of a large copy.
const WRITE_LIMIT: Duration = Duration::from_secs(600);
/// A text of 2 MB as JSON, with room for its escapes.
const BODY_LIMIT: usize = 16 * 1024 * 1024;

fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(windows) {
        "win32"
    } else {
        "linux"
    }
}

/// Who holds a live grant, and what can be put back. In memory only: a restart
/// asks for the gesture again.
#[derive(Default)]
struct Held {
    /// Grant to its last use.
    grants: HashMap<String, i64>,
    /// Id to (where the Trash put it, where it was), oldest first.
    undo: Vec<(String, PathBuf, PathBuf)>,
}

struct HomeFiles {
    home: Home,
    held: Mutex<Held>,
    /// Reads at once: a disk waiting for the person holds these and nothing else.
    reads: Arc<tokio::sync::Semaphore>,
    /// Saves and what finishes them run one after the other.
    writes: Arc<tokio::sync::Mutex<()>>,
    copies: Arc<tokio::sync::Mutex<()>>,
}

enum Failed {
    Home(HomeError),
    Waiting,
}

impl From<HomeError> for Failed {
    fn from(error: HomeError) -> Self {
        Self::Home(error)
    }
}

type Done<T> = Result<T, Failed>;

fn random() -> String {
    let mut bytes = [0u8; 32];
    // A grant that cannot be random is not given.
    getrandom::fill(&mut bytes).expect("the system gives no random bytes");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

impl HomeFiles {
    fn new(home: Home) -> Self {
        Self { home, held: Mutex::default(), reads: Arc::new(tokio::sync::Semaphore::new(8)), writes: Arc::default(), copies: Arc::default() }
    }

    fn held(&self) -> std::sync::MutexGuard<'_, Held> {
        self.held.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn mint(&self, now: i64) -> String {
        let grant = random();
        let mut held = self.held();
        held.grants.insert(grant.clone(), now);
        while held.grants.len() > MAX_GRANTS {
            let Some(oldest) = held.grants.iter().min_by_key(|(_, at)| **at).map(|(g, _)| g.clone()) else { break };
            held.grants.remove(&oldest);
        }
        grant
    }

    /// True for a live grant, whose idle time starts over.
    fn live(&self, grant: &str, now: i64) -> bool {
        let mut held = self.held();
        let Some(last) = held.grants.remove(grant) else { return false };
        let live = now - last <= IDLE_MS;
        if live {
            held.grants.insert(grant.to_owned(), now);
        }
        live
    }

    /// Runs `work` off the runtime. The permit goes with the work: a request that
    /// gives up leaves it held until the disk answers.
    async fn run<T: Send + 'static, P: Send + 'static>(
        &self,
        limit: Duration,
        permit: impl std::future::Future<Output = P>,
        work: impl FnOnce(&Home) -> Result<T, HomeError> + Send + 'static,
    ) -> Done<T> {
        let home = self.home.clone();
        let asked = async move {
            let permit = permit.await;
            tokio::task::spawn_blocking(move || {
                let done = work(&home);
                drop(permit);
                done
            })
            .await
        };
        match tokio::time::timeout(limit, asked).await {
            Err(_) => Err(Failed::Waiting),
            Ok(Err(error)) => Err(Failed::Home(HomeError { code: "failed", detail: Some(error.to_string()) })),
            Ok(Ok(done)) => Ok(done?),
        }
    }

    async fn read<T: Send + 'static>(&self, work: impl FnOnce(&Home) -> Result<T, HomeError> + Send + 'static) -> Done<T> {
        self.run(READ_LIMIT, self.reads.clone().acquire_owned(), work).await
    }

    async fn write<T: Send + 'static>(&self, work: impl FnOnce(&Home) -> Result<T, HomeError> + Send + 'static) -> Done<T> {
        self.run(WRITE_LIMIT, self.writes.clone().lock_owned(), work).await
    }

    /// Reads a file; if a save of it was cut in half, that is finished first.
    async fn whole<T: Send + 'static>(&self, path: String, work: impl Fn(&Home, &str) -> Result<T, HomeError> + Send + Sync + 'static) -> Done<T> {
        let work = Arc::new(work);
        let (again, asked) = (work.clone(), path.clone());
        match self.read(move |home| work(home, &asked)).await {
            Err(Failed::Home(error)) if error.code == "unfinished_save" => {
                let finished = path.clone();
                self.write(move |home| home.finish(&finished)).await?;
                self.read(move |home| again(home, &path)).await
            }
            other => other,
        }
    }
}

fn status_of(code: &str) -> u16 {
    match code {
        "outside_home" | "macos_permission" | "no_access" | "secret_file" | "topics_secret" => 403,
        "not_found" => 404,
        "exists" | "changed_on_disk" | "into_itself" | "other_disk" | "special_file" | "unfinished_save" => 409,
        "no_space" => 507,
        "too_large" => 413,
        "not_text" => 415,
        _ => 400,
    }
}

/// `path`: what was asked for, which says which of the two panels of macOS to offer.
fn refuse(home: &Home, failed: Failed, path: Option<&str>) -> Response {
    let error = match failed {
        Failed::Waiting => return Reply::json_status(503, json!({ "error": "the system is waiting for an answer", "code": "macos_waiting" })),
        Failed::Home(error) => error,
    };
    let mut body = json!({ "error": error.to_string(), "code": error.code });
    if error.code == "macos_permission" {
        // The folders macOS opens one by one; for anything else only full access to the disk helps.
        let gated = path.is_some_and(|p| ["Desktop", "Documents", "Downloads"].iter().any(|name| topics_server_files::paths::is_inside(Path::new(p), &home.root.join(name))));
        body["panel"] = if gated { "files" } else { "disk" }.into();
    }
    Reply::json_status(status_of(error.code), body)
}

// ---- the operating system ----

/// The names the index knows that contain `q`, as a Spotlight query: `q` is only ever a name.
fn spotlight_query(q: &str) -> String {
    let escaped: String = q.chars().flat_map(|c| ['\\'].into_iter().take(usize::from("\\\"*'?".contains(c))).chain([c])).collect();
    format!("kMDItemFSName == \"*{escaped}*\"cd")
}

/// `trash -v` answers `# Moved "<from>" to "<to>"`: where the undo starts from.
#[cfg(any(target_os = "macos", test))]
fn trashed_to(output: &str, from: &str) -> Option<PathBuf> {
    let rest = output.split_once(&format!("Moved \"{from}\" to \""))?.1;
    rest.rfind('"').filter(|end| *end > 0).map(|end| PathBuf::from(&rest[..end]))
}

/// Where the item went, when the system says so.
type Trashed = Result<Option<PathBuf>, String>;

#[cfg(not(windows))]
fn trash_by_hand(path: &Path) -> Trashed {
    use topics_server_system_around::housekeeping::trash::{home_trash_dir, move_to_trash_dir};
    let var = |name: &str| std::env::var(name).ok();
    let root = home_trash_dir(platform(), var("HOME").as_deref(), var("XDG_DATA_HOME").as_deref()).ok_or("no Trash on this system")?;
    let done = move_to_trash_dir(path, &root, !cfg!(target_os = "macos"));
    match done.ok {
        true => Ok(done.target.map(PathBuf::from)),
        false => Err(done.error.unwrap_or_default()),
    }
}

/// The account's home, which `HOME` may not be on a test server.
#[cfg(target_os = "macos")]
fn account_home() -> Option<PathBuf> {
    // SAFETY: the record is read at once, on the thread that asked.
    unsafe {
        let record = libc::getpwuid(libc::getuid());
        let dir = record.as_ref()?.pw_dir;
        (!dir.is_null()).then(|| PathBuf::from(std::ffi::CStr::from_ptr(dir).to_string_lossy().into_owned()))
    }
}

#[cfg(target_os = "macos")]
fn system_trash(path: &Path) -> Trashed {
    const MAC_TRASH: &str = "/usr/bin/trash";
    // The system's Trash is the account's: with HOME elsewhere it is not ours to fill.
    let ours = std::env::var_os("HOME").map(PathBuf::from) == account_home();
    if !Path::new(MAC_TRASH).exists() || !ours {
        return trash_by_hand(path);
    }
    let shown = path.to_string_lossy();
    let done = exec::run(&[MAC_TRASH, "-v", &shown], Run::default(), exec::WRITE).map_err(|e| e.to_string())?;
    if done.code != Some(0) || path.symlink_metadata().is_ok() {
        let said = done.stderr.trim();
        return Err(if said.is_empty() { format!("trash {:?}", done.code) } else { said.to_owned() });
    }
    Ok(trashed_to(&format!("{}{}", done.stdout, done.stderr), &shown))
}

#[cfg(windows)]
fn system_trash(path: &Path) -> Trashed {
    // The path travels in the environment, so no name can be read as a piece of the script.
    const RECYCLE: &str = "$p=$env:TOPICS_RECYCLE; Add-Type -AssemblyName Microsoft.VisualBasic; $f=[Microsoft.VisualBasic.FileIO.FileSystem]; if (Test-Path -LiteralPath $p -PathType Container) { $f::DeleteDirectory($p,'OnlyErrorDialogs','SendToRecycleBin') } else { $f::DeleteFile($p,'OnlyErrorDialogs','SendToRecycleBin') }";
    let run = Run { env: vec![("TOPICS_RECYCLE".into(), path.to_string_lossy().into_owned())], ..Run::default() };
    let done = exec::run(&["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", RECYCLE], run, exec::WRITE).map_err(|e| e.to_string())?;
    match done.code == Some(0) && path.symlink_metadata().is_err() {
        true => Ok(None),
        false => Err(done.stderr.trim().to_owned()),
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn system_trash(path: &Path) -> Trashed {
    // By hand, with its `.trashinfo`: `gio trash` does not say where the item went, and the undo needs it.
    trash_by_hand(path)
}

/// Quick Look draws documents, photos and videos without opening their applications.
fn thumbnail(real: &Path) -> Option<Vec<u8>> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let dir = std::env::temp_dir().join(format!("topics-thumb-{}", &random()[..16]));
    std::fs::create_dir(&dir).ok()?;
    let (into, file) = (dir.to_string_lossy().into_owned(), real.to_string_lossy().into_owned());
    let done = exec::run(&["/usr/bin/qlmanage", "-t", "-s", "640", "-o", &into, &file], Run::default(), Duration::from_secs(8));
    let png = done.ok().filter(|d| d.code == Some(0)).and_then(|_| {
        let drawn = std::fs::read_dir(&dir).ok()?.flatten().find(|e| e.file_name().to_string_lossy().ends_with(".png"))?;
        std::fs::read(drawn.path()).ok()
    });
    let _ = std::fs::remove_dir_all(&dir);
    png
}

/// What the page may draw from raw bytes. Everything else travels as an attachment.
fn mime_of(path: &Path) -> Option<&'static str> {
    Some(match path.extension()?.to_string_lossy().to_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "ogg" => "audio/ogg",
        "flac" => "audio/flac",
        _ => return None,
    })
}

fn bytes_reply(headers: &[(header::HeaderName, &str)], bytes: Vec<u8>) -> Response {
    let mut response = Response::new(Body::from(bytes));
    for (name, value) in headers {
        if let Ok(value) = value.parse() {
            response.headers_mut().insert(name.clone(), value);
        }
    }
    response
}

// ---- reads ----

async fn search(files: &HomeFiles, folder: String, q: String) -> Done<Vec<Value>> {
    let asked = folder.clone();
    let within = files.read(move |home| home.searchable(&asked)).await?;
    if q.chars().count() < 2 {
        return Ok(Vec::new());
    }
    if !cfg!(target_os = "macos") {
        return files.read(move |home| home.walk(&folder, &q, &HEAVY_DIRS)).await;
    }
    files
        .read(move |home| {
            let shown = within.to_string_lossy().into_owned();
            let done = exec::run(&["/usr/bin/mdfind", "-0", "-onlyin", &shown, &spotlight_query(&q)], Run::default(), exec::SEARCH)?;
            let mut paths: Vec<PathBuf> = done.stdout.split('\0').filter(|p| !p.is_empty()).map(PathBuf::from).collect();
            // Shorter paths first: the nearest result is the one meant.
            paths.sort_by_key(|p| p.components().count());
            paths.truncate(INDEXED_MAX);
            home.found(&folder, &paths)
        })
        .await
}

async fn read(files: &HomeFiles, route: &str, query: &HashMap<String, String>) -> Done<Option<Response>> {
    let value = |key: &str| query.get(key).cloned().unwrap_or_default();
    let confirmed = value("confirmed") == "1";
    let path = value("path");
    let response = match route {
        "list" => {
            let quick = value("quick") == "1";
            let mut response = Reply::json(files.read(move |home| home.list(&path, quick)).await?);
            response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
            response
        }
        "content" => Reply::json(files.whole(path, move |home, path| home.text(path, confirmed)).await?),
        "aside" => {
            let id = value("id");
            Reply::json(files.read(move |home| home.aside(&path, &id, confirmed)).await?)
        }
        "raw" => {
            let asked = path.clone();
            let (_, bytes) = files.whole(path, |home, path| home.bytes(path)).await?;
            let kind = mime_of(Path::new(&asked));
            let mut headers = vec![
                (header::CONTENT_TYPE, kind.unwrap_or("application/octet-stream")),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (header::CONTENT_SECURITY_POLICY, "sandbox; default-src 'none'"),
                (header::CACHE_CONTROL, "no-store"),
            ];
            if kind.is_none() {
                headers.push((header::CONTENT_DISPOSITION, "attachment"));
            }
            bytes_reply(&headers, bytes)
        }
        "thumbnail" => {
            let real = files.whole(path, |home, path| home.drawable(path)).await?;
            match tokio::task::spawn_blocking(move || thumbnail(&real)).await.ok().flatten() {
                Some(png) => bytes_reply(&[(header::CONTENT_TYPE, "image/png"), (header::CACHE_CONTROL, "no-store")], png),
                None => StatusCode::NO_CONTENT.into_response(),
            }
        }
        "search" => Reply::json(json!({ "entries": search(files, path, value("q").trim().to_owned()).await? })),
        _ => return Ok(None),
    };
    Ok(Some(response))
}

// ---- writes ----

/// One after the other, each with its own outcome: one refused item does not stop the rest.
async fn each<F: std::future::Future<Output = Done<Value>>>(items: Vec<String>, act: impl Fn(String) -> F) -> Value {
    let (mut done, mut failed) = (Vec::new(), Vec::new());
    for item in items {
        match act(item.clone()).await {
            Ok(result) => done.push(result),
            Err(Failed::Home(error)) => failed.push(json!({ "item": item, "code": error.code })),
            Err(Failed::Waiting) => failed.push(json!({ "item": item, "code": "macos_waiting" })),
        }
    }
    json!({ "done": done, "failed": failed })
}

async fn throw_away(files: &HomeFiles, path: String) -> Done<Value> {
    let entry = files.read(move |home| home.trashable(&path)).await?;
    let taken = entry.clone();
    let target = tokio::task::spawn_blocking(move || system_trash(&taken))
        .await
        .map_err(|e| e.to_string())
        .and_then(|done| done)
        .map_err(|error| HomeError { code: "trash_refused", detail: Some(error) })?;
    let id = random()[..16].to_owned();
    let undoable = target.is_some();
    if let Some(target) = target {
        let mut held = files.held();
        held.undo.push((id.clone(), target, entry.clone()));
        if held.undo.len() > UNDO_KEPT {
            held.undo.remove(0);
        }
    }
    Ok(json!({ "id": id, "path": entry, "undoable": undoable }))
}

async fn put_back(files: &HomeFiles, id: String) -> Done<Value> {
    let item = files.held().undo.iter().find(|(known, ..)| *known == id).map(|(_, trashed, original)| (trashed.clone(), original.clone()));
    let (trashed, original) = item.ok_or_else(|| HomeError::new("not_found"))?;
    let back = original.clone();
    files.write(move |home| home.restore(&trashed, &back)).await?;
    files.held().undo.retain(|(known, ..)| *known != id);
    Ok(json!({ "id": id, "path": original }))
}

async fn reveal(files: &HomeFiles, path: String, open: bool) -> Done<Response> {
    let (real, plain) = files.read(move |home| home.showable(&path)).await?;
    // `open` is for a folder that is certainly only a folder: on anything else it would start an application.
    let open = open && plain;
    let shown = real.to_string_lossy().into_owned();
    let select = format!("/select,{shown}");
    let parent = real.parent().unwrap_or(&real).to_string_lossy().into_owned();
    let command: Vec<String> = match platform() {
        "darwin" if open => vec!["open".into(), shown.clone()],
        "darwin" => vec!["open".into(), "-R".into(), shown.clone()],
        // Explorer splits its argument at commas.
        "win32" if shown.contains(',') => return Err(HomeError::new("bad_name").into()),
        "win32" => vec!["explorer.exe".into(), if open { shown.clone() } else { select }],
        _ => vec!["xdg-open".into(), if open { shown.clone() } else { parent }],
    };
    let code = tokio::task::spawn_blocking(move || {
        let argv: Vec<&str> = command.iter().map(String::as_str).collect();
        exec::run(&argv, Run::default(), exec::QUERY).ok().map(|done| done.code)
    })
    .await
    .ok()
    .flatten();
    // Explorer exits 1 even when the window opened.
    let failed = match code {
        None => true,
        Some(code) => if cfg!(windows) { code.is_none() } else { code != Some(0) },
    };
    if failed {
        return Err(HomeError::new("failed").into());
    }
    Ok(Reply::json(json!({ "ok": true })))
}

async fn write(files: &HomeFiles, route: &str, body: &Value) -> Done<Option<Response>> {
    let text = |key: &str| body[key].as_str().unwrap_or("").to_owned();
    let texts = |key: &str| body[key].as_array().map(|all| all.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect::<Vec<_>>()).unwrap_or_default();
    let response = match route {
        "content" => {
            let (path, content, version) = (text("path"), text("content"), text("version"));
            Reply::json(files.write(move |home| home.write(&path, &content, &version)).await?)
        }
        "drop-aside" => {
            let (path, id) = (text("path"), text("id"));
            files.write(move |home| home.drop_aside(&path, &id)).await?;
            Reply::json(json!({ "ok": true }))
        }
        "create" => {
            let (path, folder) = (text("path"), body["kind"] == "folder");
            Reply::json(files.write(move |home| home.create(&path, folder)).await?)
        }
        "move" => {
            let (from, to) = (text("from"), text("to"));
            Reply::json(files.write(move |home| home.move_entry(&from, &to)).await?)
        }
        "copy" => {
            let (from, to) = (text("from"), text("to"));
            Reply::json(files.run(WRITE_LIMIT, files.copies.clone().lock_owned(), move |home| home.copy(&from, &to)).await?)
        }
        "trash" => Reply::json(each(texts("paths"), |path| throw_away(files, path)).await),
        "restore" => Reply::json(each(texts("ids"), |id| put_back(files, id)).await),
        "reveal" => reveal(files, text("path"), body["open"] == true).await?,
        "permission-panel" => {
            // The two panels of macOS a refusal can depend on: fixed addresses.
            let address = match text("panel").as_str() {
                "files" => Some("x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders"),
                "disk" => Some("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"),
                _ => None,
            };
            match address.filter(|_| cfg!(target_os = "macos")) {
                Some(address) => {
                    let _ = tokio::task::spawn_blocking(move || exec::run(&["open", address], Run::default(), exec::QUERY)).await;
                    Reply::json(json!({ "ok": true }))
                }
                None => Reply::json_status(400, json!({ "error": "unknown panel", "code": "failed" })),
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(response))
}

/// The 404 of Bun's last handler.
fn not_found() -> Response {
    (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "text/plain;charset=utf-8")], "Not Found").into_response()
}

async fn answer(app: Arc<App>, files: Arc<HomeFiles>, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let route = uri.path().strip_prefix("/api/home-files/").unwrap_or("");
    // The door, before any route.
    if !ctx.caller.is_loopback() || ctx.caller.via_tunnel {
        return Reply::json_status(403, json!({ "error": "the files of this computer open only from the app on this computer", "code": "home_files_elsewhere" }));
    }
    let agent = topics_server_review::evidence::api::carries_agent_credential(|name| headers.get(name).and_then(|v| v.to_str().ok()))
        || headers.get("x-topics-session-token").is_some_and(|v| !v.as_bytes().trim_ascii().is_empty());
    if route == "unlock" && method == Method::POST {
        let target = uri.path_and_query().map(|p| p.as_str()).unwrap_or_default();
        if agent || !tokio::task::block_in_place(|| Person::new(&app, &ctx).signed_by_this_app(method.as_str(), target, &headers, &body)) {
            return Reply::json_status(403, Person::only_body("Opening the home folder"));
        }
        return match files.read(|home| home.places(platform())).await {
            Ok(mut places) => {
                // A restart takes every grant away, so this comes before the first copy of each run. Nobody waits for it.
                let sweeping = files.clone();
                tokio::spawn(async move {
                    let permit = sweeping.copies.clone().lock_owned();
                    let _ = sweeping.run(WRITE_LIMIT, permit, |home| Ok(home.sweep_copies())).await;
                });
                places["platform"] = platform().into();
                places["grant"] = files.mint(now_ms()).into();
                Reply::json(places)
            }
            Err(failed) => refuse(&files.home, failed, None),
        };
    }
    let grant = headers.get(GRANT_HEADER).and_then(|v| v.to_str().ok()).unwrap_or("");
    if agent || grant.is_empty() || !files.live(grant, now_ms()) {
        return Reply::json_status(403, json!({ "error": "the home folder is locked", "code": "home_files_locked" }));
    }
    if route == "lock" && method == Method::POST {
        files.held().grants.remove(grant);
        return Reply::json(json!({ "ok": true }));
    }
    let Query(query) = Query::<HashMap<String, String>>::try_from_uri(&uri).unwrap_or_else(|_| Query(HashMap::new()));
    let (done, asked) = if method == Method::GET {
        (read(&files, route, &query).await, query.get("path").cloned())
    } else {
        // Saving is the one PUT; everything else is a POST. A route asked with the other verb does not exist.
        if method != if route == "content" { Method::PUT } else { Method::POST } {
            return not_found();
        }
        let body = serde_json::from_slice::<Value>(&body).ok().filter(Value::is_object).unwrap_or_else(|| json!({}));
        let asked = body["path"].as_str().or_else(|| body["from"].as_str()).map(str::to_string);
        (write(&files, route, &body).await, query.get("path").cloned().or(asked))
    };
    match done {
        Ok(response) => response.unwrap_or_else(not_found),
        Err(failed) => refuse(&files.home, failed, asked.as_deref()),
    }
}

fn routes(app: &Arc<App>, files: Arc<HomeFiles>) -> Router<Ctx> {
    let app = app.clone();
    Router::new()
        .route(
            "/api/home-files/{*route}",
            any(move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| answer(app.clone(), files.clone(), ctx, method, uri, headers, body)),
        )
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let state = topics_server_core::dirs::state_dir(&app.root);
    let env = std::env::vars().collect();
    let secrets_dir = PathBuf::from(topics_server_shared::api::resolve_secrets_dir(&state.to_string_lossy(), &env, ""));
    routes(app, Arc::new(HomeFiles::new(Home { root: app.ctx.home.clone(), secrets_dir })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_grant_lives_while_it_is_used_and_only_so_many_are_kept() {
        let files = HomeFiles::new(Home { root: PathBuf::from("/h"), secrets_dir: PathBuf::from("/s") });
        let grant = files.mint(0);
        assert!(!files.live("made-up", 0));
        assert!(files.live(&grant, IDLE_MS));
        // The idle time started over at the last use.
        assert!(files.live(&grant, 2 * IDLE_MS));
        assert!(!files.live(&grant, 3 * IDLE_MS + 1));
        assert!(!files.live(&grant, 3 * IDLE_MS + 1), "an idle one is gone");
        let first = files.mint(1);
        for at in 2..=MAX_GRANTS as i64 + 1 {
            files.mint(at);
        }
        assert!(!files.live(&first, 100), "the oldest goes");
    }

    #[test]
    fn what_the_system_is_asked_carries_the_name_as_a_name() {
        assert_eq!(spotlight_query(r#"a*"b"#), "kMDItemFSName == \"*a\\*\\\"b*\"cd");
        assert_eq!(trashed_to("# Moved \"/h/a\" to \"/h/.Trash/a 2\"\n", "/h/a"), Some(PathBuf::from("/h/.Trash/a 2")));
        assert_eq!(trashed_to("nothing", "/h/a"), None);
    }
}
