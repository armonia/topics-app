//! Slice S3, files and git: `native/server-files` behind HTTP. The library
//! decides every answer; here are the request off the wire, the folders it may
//! touch, and the response onto it.

use std::collections::HashMap;
use std::io::SeekFrom;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::extract::{FromRequest, Multipart, Request};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::{on, MethodFilter};
use axum::Router;
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use topics_server_core::{dirs, paths, Ctx, Reply, Slice};
use topics_server_files as files;
use topics_server_files::host::{recorded_paths, ServerHost};
use topics_server_files::watch::Watchers;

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

/// Behind a front (the default) Bun watches the folders; alone, this process does.
enum Watching {
    Bun {
        /// When Bun was last asked to watch a folder.
        asked: Mutex<HashMap<String, Instant>>,
    },
    Here {
        host: Arc<ServerHost>,
        watchers: Arc<Watchers>,
    },
}

struct Shared {
    /// The host of the front, built on the first request; alone, the wiring's.
    front: OnceLock<Arc<ServerHost>>,
    watching: Watching,
}

impl Shared {
    fn host(&self, ctx: &Ctx) -> Arc<ServerHost> {
        if let Watching::Here { host, .. } = &self.watching {
            return host.clone();
        }
        self.front
            .get_or_init(|| {
                let db = ctx.db.clone();
                let recorded = move || {
                    db.read_blocking(recorded_paths).unwrap_or_else(|error| {
                        eprintln!("[front] project folders: {error}");
                        Vec::new()
                    })
                };
                Arc::new(ServerHost::new(dirs::state_dir(&root()), dirs::app_data_dir(), dirs::topics_home(), ctx.home.clone(), recorded))
            })
            .clone()
    }
}

pub struct Files(Arc<Shared>);

impl Default for Files {
    fn default() -> Self {
        Files(Arc::new(Shared { front: OnceLock::new(), watching: Watching::Bun { asked: Mutex::default() } }))
    }
}

impl Files {
    /// Without Bun.
    pub fn alone(host: Arc<ServerHost>, watchers: Arc<Watchers>) -> Self {
        Files(Arc::new(Shared { front: OnceLock::new(), watching: Watching::Here { host, watchers } }))
    }
}

impl Slice for Files {
    fn id(&self) -> &str {
        "files"
    }

    fn router(&self) -> Router<Ctx> {
        // The context files are Bun's behind a front: only the whole server answers them.
        let alone: &[(MethodFilter, &str)] = match self.0.watching {
            Watching::Here { .. } => &[(DELETE, "/api/context-file"), (POST, "/api/context-upload")],
            Watching::Bun { .. } => &[],
        };
        ROUTES.iter().chain(alone).fold(Router::new(), |router, (method, path)| {
            let shared = self.0.clone();
            router.route(path, on(*method, move |ctx: Ctx, req: Request| answer(shared, ctx, req)))
        })
    }
}

/// What a proxy in front of this port writes. It calls from this computer, and
/// whoever it speaks for may be anywhere.
const FORWARDED: [&str; 8] =
    ["forwarded", "via", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "cf-connecting-ip", "tailscale-user-login"];

/// Was this asked on this computer, and not by a device or for somebody else?
/// The gate reads no cookie on loopback: one that is there came with a request
/// passed on from a device.
fn asked_here(caller: &topics_server_core::Caller, headers: &HeaderMap) -> bool {
    let cookies = || headers.get_all(header::COOKIE).iter().any(|c| topics_gate::read_session_cookie(c.to_str().ok()).is_some());
    caller.is_owner() && caller.is_loopback() && !caller.via_tunnel && caller.device.is_none()
        && !FORWARDED.iter().any(|name| headers.contains_key(*name))
        && !headers.contains_key("x-topics-delegated-capability")
        && !cookies()
}

async fn answer(shared: Arc<Shared>, ctx: Ctx, req: Request) -> Response {
    let here = asked_here(&ctx.caller, req.headers());
    let method = req.method().as_str().to_string();
    let path = req.uri().path().to_string();
    let query = url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes()).into_owned().collect();
    let headers: Vec<(String, String)> = req.headers().iter().map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned())).collect();
    let body = match body_of(req).await {
        Ok(body) => body,
        Err(refusal) => return refusal,
    };
    let asked = files::Request { method, path, query, headers, body };
    let host = shared.host(&ctx);
    // git and the file system block: off the threads that move bytes.
    let Ok(answered) = tokio::task::spawn_blocking(move || if here { files::handle_here(host.as_ref(), &asked) } else { files::handle(host.as_ref(), &asked) }).await else {
        return Reply::error(500, "Internal Server Error");
    };
    let Some(reply) = answered else { return Reply::error(404, "Not Found") };
    if let Some(watch) = reply.watch {
        match &shared.watching {
            Watching::Bun { asked } => ask_bun_to_watch(asked, &ctx, watch),
            // Starting a watcher walks the tree: off the async threads.
            Watching::Here { watchers, .. } => {
                let (watchers, body) = (watchers.clone(), reply.body.clone());
                if tokio::task::spawn_blocking(move || watchers.observe(&watch, &body)).await.is_err() {
                    eprintln!("[solo] a watcher did not start");
                }
            }
        }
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
fn ask_bun_to_watch(asked: &Mutex<HashMap<String, Instant>>, ctx: &Ctx, watch: files::Watch) {
    let (route, dir) = match watch {
        files::Watch::GitDir(dir) => ("/api/git/status", dir),
        files::Watch::ProjectFiles(dir) => ("/api/files", dir),
    };
    let encoded: String = url::form_urlencoded::byte_serialize(paths::text(&dir).as_bytes()).collect();
    let call = format!("{route}?path={encoded}");
    {
        let mut watched = asked.lock().unwrap_or_else(|p| p.into_inner());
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
