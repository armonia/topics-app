//! `native/server-projects` in the server without Bun: projects, checkpoints and
//! the reads of the worktrees. The writes of the worktrees are in `worktrees.rs`.
//!
//! What a write leaves to the host goes to its owner at the moment of use: a
//! project row to the hub, window by window; a deleted project's folder to the
//! file watchers; the icons served to the watch this file ticks.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::DefaultBodyLimit;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use serde_json::Value;
use topics_server_chat::api::HeldTurns;
use topics_server_core::rusqlite::Connection;
use topics_server_core::{dirs, Ctx, DbError, Reply};
use topics_server_files::watch::Watchers;
use topics_server_hub::local::LocalHub;
use topics_server_metering::money::api::SharedProjectQuota;
use topics_server_metering::schedule::jobs::JobsService;
use topics_server_projects as projects;
use topics_server_projects::project_links::{self, GroupChatsCache, Sources};
use topics_server_projects::{pause, IconChange, IconWatch};
use topics_server_prompt::agents::{read_agents, registry_home};
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;
use topics_server_shared::services::channels_db_path::channels_db_path;

use crate::wire::chat_around::person::Person;
use crate::App;

mod family;

/// Bun's own limit on a request body.
const MAX_BODY: usize = 128 * 1024 * 1024;

/// How often the icons the windows draw are looked at again.
const ICON_CHECK: Duration = Duration::from_secs(2);

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(projects::Env {
        home: app.ctx.home.clone(),
        topics_home: dirs::topics_home(),
        worktrees_dir: std::env::var("TOPICS_WORKTREES_DIR").ok(),
        state_dir: dirs::state_dir(&app.root),
    }));
    app.services.put(Arc::new(IconWatch::default()));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let env = app.services.get::<projects::Env>();
    let host = app.clone();
    // The quota routes, the session defaults and the icon need a neighbour or the
    // request's headers.
    let project_answer = {
        let env = env.clone();
        move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| project(host.clone(), env.clone(), ctx, method, uri, headers, body)
    };
    let other = app.clone();
    let answer_with = move |ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
        answer(other.clone(), env.clone(), ctx, method, uri, headers, body)
    };
    // The folders' GET goes through the writing door too: it writes nothing.
    let folders = any(answer_with.clone());
    let reads_and_writes = any(project_answer);
    // Only these methods here: the others of `/api/worktrees` belong to `worktrees.rs`.
    let worktree_reads = get(answer_with.clone());
    // Every method: the refusal of the global coordinator covers the whole namespace.
    let checkpoints = any(answer_with);
    Router::new()
        .route("/api/sidebar-folders", folders.clone())
        .route("/api/sidebar-folders/{id}", folders)
        .route("/api/projects", reads_and_writes.clone())
        .route("/api/projects/{id}", reads_and_writes.clone())
        .route("/api/projects/{id}/{action}", reads_and_writes.clone())
        .route("/api/projects/{id}/quota/{action}", reads_and_writes)
        .route("/api/project-links", any(links_route(app)))
        .route("/api/worktrees", worktree_reads.clone())
        .route("/api/worktrees/{id}", worktree_reads)
        .route("/api/topics/{id}/checkpoints", checkpoints.clone())
        .route("/api/topics/{id}/checkpoints/{index}/{action}", checkpoints.clone())
        .route("/api/topics/{id}/turn-checkpoints", checkpoints.clone())
        .route("/api/topics/{id}/turn-checkpoints/{action}", checkpoints)
        .layer(DefaultBodyLimit::max(MAX_BODY))
}

/// `/api/project-links`: the jobs and channels with no project yet.
fn links_route(
    app: &Arc<App>,
) -> impl Fn(Ctx, Method, Uri, HeaderMap, Bytes) -> std::pin::Pin<Box<dyn std::future::Future<Output = Response> + Send>> + Clone + Send + Sync + 'static {
    let host = app.clone();
    let chats = Arc::new(GroupChatsCache::default());
    move |ctx, method, uri, headers, body| Box::pin(links(host.clone(), chats.clone(), ctx, method, uri, headers, body))
}

async fn links(app: Arc<App>, chats: Arc<GroupChatsCache>, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let Some(jobs) = app.services.find::<JobsService>() else {
        eprintln!("[project-links] not wired: server-metering::schedule::jobs::JobsService");
        return Reply::error(500, "Internal Server Error");
    };
    let person = Person::new(&app, &ctx);
    let device = ctx.caller.device.clone();
    let home = app.ctx.home.clone();
    let asked = method.clone();
    // The registry and the channel service are files, the database blocks: all of it off the async threads.
    let answer = move |db: &Connection| {
        let channels_env = std::env::var("JARVIS_CHANNELS_HOME").ok();
        let registry = registry_home(channels_env.as_deref(), &home);
        let agents = read_agents(&registry, str::to_owned).unwrap_or_default();
        let channels = channels_db_path(&topics_server_shared::api::process_env(), &home.to_string_lossy());
        let group_chats = || chats.read(Path::new(&channels));
        let sources = Sources { jobs: &*jobs, group_chats: &group_chats, agent_names: agents.into_iter().map(|a| a.name).collect() };
        let is_person = || person.signer_is_human(&headers);
        Ok(project_links::handle(db, &sources, &project_links::Asked { method: asked.as_str(), device_id: device.as_deref(), body: &body, is_person: &is_person }))
    };
    let answered = if method == Method::POST { ctx.db.write(answer).await } else { ctx.db.read(answer).await };
    match answered {
        Ok(Some(answered)) => {
            for row in answered.updated {
                publish(&app, &ctx, Vec::new(), Some(("project:updated", row))).await;
            }
            respond(answered.reply, None)
        }
        Ok(None) => (StatusCode::NOT_FOUND, "Not Found").into_response(),
        Err(error) => {
            eprintln!("[project-links] {method} {}: {error}", uri.path());
            Reply::error(500, "Internal Server Error")
        }
    }
}

/// `isVerifiedPerson` for a write of this request: `None` for the person, else the 403 body.
fn person_gate<'a>(app: &'a Arc<App>, ctx: &'a Ctx, asked: &'a Asked, headers: &'a HeaderMap) -> impl Fn(&str) -> Option<Value> + 'a {
    move |what| {
        let target = asked.uri.path_and_query().map_or(asked.uri.path(), |p| p.as_str());
        let verified = Person::new(app, ctx).verified(asked.method.as_str(), target, headers, &asked.body);
        (!verified).then(|| Person::only_body(what))
    }
}

pub fn start(app: &Arc<App>) {
    family::adopt_worktree_projects(app);
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        eprintln!("[projects] no runtime: the project icons are not watched");
        return;
    };
    let app = Arc::downgrade(app);
    runtime.spawn(async move {
        loop {
            tokio::time::sleep(ICON_CHECK).await;
            let Some(app) = app.upgrade() else { return };
            let Some(watch) = app.services.find::<IconWatch>() else { return };
            // With no window there is nobody to tell: one that connects asks the versions itself.
            if watch.is_empty() || app.services.find::<LocalHub>().is_none_or(|hub| hub.client_count() == 0) {
                continue;
            }
            match tokio::task::spawn_blocking(move || watch.check()).await {
                Ok(changes) => push_icons(&app, changes).await,
                Err(error) => eprintln!("[projects] the icon check stopped: {error}"),
            }
        }
    });
}

/// `project:icon` carries a path: only to who sees the project (`broadcastToProjectViewers`).
async fn push_icons(app: &Arc<App>, changes: Vec<IconChange>) {
    if changes.is_empty() {
        return;
    }
    let Some(hub) = app.services.find::<LocalHub>() else {
        eprintln!("[projects] project:icon not sent: not wired: hub::LocalHub");
        return;
    };
    let db = app.ctx.db.clone();
    let sent = tokio::task::spawn_blocking(move || {
        for change in changes {
            match db.read_blocking(|c| Ok(change.frame(c))) {
                Ok((frame, project)) => hub.broadcast_to_project_viewers(&frame, &project),
                Err(error) => eprintln!("[projects] project:icon not sent: {error}"),
            }
        }
    });
    if let Err(error) = sent.await {
        eprintln!("[projects] project:icon not sent: {error}");
    }
}

struct Asked {
    env: Arc<projects::Env>,
    method: Method,
    uri: Uri,
    body: Bytes,
    device: Option<String>,
}

impl Asked {
    fn request(&self) -> projects::Request<'_> {
        projects::Request {
            method: self.method.as_str(),
            path: self.uri.path(),
            query: self.uri.query().unwrap_or(""),
            body: &self.body,
            device_id: self.device.as_deref(),
        }
    }
}

/// What a neighbour adds to a `/api/projects` request.
async fn project(app: Arc<App>, env: Arc<projects::Env>, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let asked = Arc::new(Asked { env: env.clone(), method: method.clone(), uri: uri.clone(), body: body.clone(), device: ctx.caller.device.clone() });
    if let Some(route) = pause::route(method.as_str(), uri.path()) {
        return quota(app, ctx, asked, matches!(route, pause::QuotaRoute::Pause(_))).await;
    }
    if method == Method::PUT && uri.path().ends_with("/session-defaults") {
        if let Some(registry) = app.services.find::<Registry>() {
            let names: Vec<String> = registry.list().into_iter().map(|p| p.name).collect();
            let written = ctx.db.write(move |c| Ok(projects::session_defaults_put(&asked.request(), c, &names))).await;
            return send(&app, &ctx, &method, &uri, written).await;
        }
    }
    let doomed = uri.path().strip_prefix("/api/projects/").filter(|id| method == Method::DELETE && !id.contains('/')).map(str::to_string);
    let chats = match doomed {
        Some(id) => ctx.db.read(move |c| sessions_of(c, &id)).await.unwrap_or_else(|error| {
            eprintln!("[projects] chats of a project to delete: {error}");
            Vec::new()
        }),
        None => Vec::new(),
    };
    let response = answer(app.clone(), env, ctx, method, uri, headers.clone(), body).await;
    if response.status().is_success() {
        stop_turns(&app, chats).await;
    }
    revalidated(&headers, response)
}

/// The sessions of the chats of a project, read while its row is still there.
fn sessions_of(db: &Connection, id: &str) -> topics_server_core::rusqlite::Result<Vec<String>> {
    db.prepare("SELECT t.session_key FROM topics t JOIN projects p ON p.path = t.project_path WHERE p.id = ?")?.query_map([id], |r| r.get(0))?.collect()
}

/// The chats outlive their project, their turns do not: with the project gone
/// from the column nobody sees that they still spend.
async fn stop_turns(app: &Arc<App>, sessions: Vec<String>) {
    let Some(prompt) = app.services.find::<PromptService>() else { return };
    for session in sessions {
        if prompt.streams().is_streaming(&session).is_some() {
            crate::wire::chat_api::turn::stop_for_person(app, &session).await;
        }
    }
}

/// `If-None-Match` of the icon: its entity tag answers 304 without the bytes.
fn revalidated(asked: &HeaderMap, response: Response) -> Response {
    let tag = response.headers().get(header::ETAG);
    if response.status() != StatusCode::OK || tag.is_none() || asked.get(header::IF_NONE_MATCH) != tag {
        return response;
    }
    let mut unchanged = Response::new(Body::empty());
    *unchanged.status_mut() = StatusCode::NOT_MODIFIED;
    for name in [header::ETAG, header::CACHE_CONTROL] {
        if let Some(value) = response.headers().get(&name) {
            unchanged.headers_mut().insert(name, value.clone());
        }
    }
    unchanged
}

/// The quota routes: the points come from the metering reading when it is
/// wired, and a pause that closes releases the turns held for the project.
async fn quota(app: Arc<App>, ctx: Ctx, asked: Arc<Asked>, shown: bool) -> Response {
    let reading = app.services.find::<SharedProjectQuota>();
    let meter = match reading.clone() {
        // The count reads the database and the transcripts: off the async threads.
        // A window that only shows the pause takes the last reading; a click waits for a new one.
        Some(reading) => {
            let counted = tokio::task::spawn_blocking(move || {
                let now = topics_server_core::js::now_ms() as f64;
                if shown { reading.shared(now) } else { reading.fresh(now) }
            });
            pause::Meter::Read(counted.await.ok().flatten().map(|r| r.data))
        }
        None => pause::Meter::NotWired,
    };
    let (method, uri) = (asked.method.clone(), asked.uri.clone());
    let written = ctx.db.write(move |c| Ok(pause::handle(&asked.env, c, &asked.request(), &meter))).await;
    let mut effects = pause::Effects::default();
    let written = written.map(|answer| {
        answer.map(|(outcome, after)| {
            effects = after;
            outcome
        })
    });
    if effects.forget_reading {
        if let Some(reading) = reading {
            reading.forget();
        }
    }
    // Without the chat wired nothing holds a turn, so there is nothing to release.
    if let (Some(project), Some(held)) = (effects.resumed, app.services.find::<HeldTurns>()) {
        tokio::task::spawn_blocking(move || held.fire_project_resumed(&project));
    }
    send(&app, &ctx, &method, &uri, written).await
}

async fn answer(app: Arc<App>, env: Arc<projects::Env>, ctx: Ctx, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let device = ctx.caller.device.clone();
    // The database, git and the disk block: every closure below runs off the async threads.
    let asked = Arc::new(Asked { env, method: method.clone(), uri: uri.clone(), body, device });
    // `activeStreams`: a restore is refused while the chat is writing.
    let prompt = app.services.find::<PromptService>();
    let streaming = move |session: &str| prompt.as_ref().is_some_and(|p| p.streams().is_streaming(session).is_some());
    if projects::runs_git(method.as_str(), uri.path()) {
        let db = ctx.db.clone();
        let work = move || topics_server_core::off_the_loop(|| projects::handle_with_git(&asked.env, &db, &asked.request(), &streaming));
        let outcome = tokio::task::spawn_blocking(work).await.map_err(|e| DbError::Stopped(e.to_string()));
        return send(&app, &ctx, &method, &uri, outcome).await;
    }
    let read = ctx.db.read({
        let asked = asked.clone();
        // A read that writes nothing (the icon among them) keeps off the writer.
        let streaming = streaming.clone();
        move |c| {
            let request = asked.request();
            Ok(match projects::handle(&asked.env, c, &request) {
                Some(reply) => Some(projects::Outcome::from(reply)),
                None if request.method == "GET" => projects::write_while(&asked.env, c, &request, &streaming),
                None => None,
            })
        }
    });
    let outcome = match read.await {
        Ok(None) if asked.method != Method::GET => {
            let (host, context) = (app.clone(), ctx.clone());
            ctx.db
                .write(move |c| {
                    let gate = person_gate(&host, &context, &asked, &headers);
                    let from_app = || Person::new(&host, &context).signer_is_human(&headers);
                    Ok(projects::write_gated(&asked.env, c, &asked.request(), &streaming, &gate, &from_app))
                })
                .await
        }
        other => other,
    };
    send(&app, &ctx, &method, &uri, outcome).await
}

/// Gives each owner what the write left to it and turns the outcome into the response.
async fn send(app: &Arc<App>, ctx: &Ctx, method: &Method, uri: &Uri, outcome: Result<Option<projects::Outcome>, DbError>) -> Response {
    match outcome {
        Ok(Some(mut outcome)) => {
            let watch = app.services.find::<IconWatch>();
            let changed: Vec<IconChange> = outcome.icons.drain(..).filter_map(|seen| watch.as_ref().map(|w| w.observe(seen))).flatten().collect();
            if let (Some(folder), Some(watchers)) = (outcome.unwatch.take(), app.services.find::<Watchers>()) {
                // Closing a watcher waits for macOS to let it go.
                topics_server_core::off_the_loop(|| watchers.unwatch(Path::new(&folder)));
            }
            publish(app, ctx, outcome.frames, outcome.project).await;
            push_icons(app, changed).await;
            respond(outcome.reply, outcome.raw)
        }
        // A read the crate claims and could not answer: the database or git failed.
        Ok(None) if projects::claims(method.as_str(), uri.path()) => {
            eprintln!("[projects] {method} {}: no answer", uri.path());
            Reply::error(500, "Internal Server Error")
        }
        // No such route: Bun's own 404.
        Ok(None) => (StatusCode::NOT_FOUND, "Not Found").into_response(),
        Err(error) => {
            eprintln!("[projects] {method} {}: {error}", uri.path());
            Reply::error(500, "Internal Server Error")
        }
    }
}

/// The frames for everyone, then the project row, which the hub cuts window by
/// window. Both straight to the hub when there is a row, to keep their order.
async fn publish(app: &Arc<App>, ctx: &Ctx, frames: Vec<Value>, project: Option<(&'static str, Value)>) {
    let hub = app.services.find::<LocalHub>();
    let (Some((kind, row)), Some(hub)) = (&project, hub) else {
        // Without the hub a row would reach whoever must not see it: withheld.
        if let Some((kind, _)) = project {
            eprintln!("[projects] {kind} not sent: not wired: hub::LocalHub::broadcast_project");
        }
        for frame in frames {
            ctx.events.publish(frame);
        }
        return;
    };
    let (kind, row) = (*kind, row.clone());
    let sent = tokio::task::spawn_blocking(move || {
        for frame in frames {
            hub.broadcast_to_all(frame);
        }
        hub.broadcast_project(kind, &row);
    });
    if let Err(error) = sent.await {
        eprintln!("[projects] {kind} not sent: {error}");
    }
}

fn respond(reply: projects::Reply, raw: Option<projects::Raw>) -> Response {
    if let Some(raw) = raw {
        let mut response = Response::new(Body::from(raw.bytes));
        *response.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        for (name, value) in raw.headers {
            if let Ok(value) = HeaderValue::from_str(&value) {
                response.headers_mut().insert(HeaderName::from_static(name), value);
            }
        }
        return response;
    }
    if !reply.refusal {
        return Reply::json_status(reply.status, reply.body);
    }
    let mut response = Response::new(Body::from(topics_server_core::js::stringify(&reply.body)));
    *response.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}

#[cfg(test)]
mod tests {
    use topics_server_core::{Bun, Caller, Db, Events, SOLE_WRITER};
    use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};

    use super::*;

    /// The server on a freshly migrated database, in a folder of its own.
    fn server(name: &str) -> (Arc<App>, Ctx, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("wire-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
        let database = Database::open(&options, &SystemEnv).unwrap();
        let path = database.opened().path.clone();
        database.close(&SystemEnv).unwrap();
        let bun = Bun::new(1, "test");
        let db = Db::new(Some(path), [SOLE_WRITER.to_string()]);
        let ctx = Ctx { db, home: dir.clone(), data_dir: dir.clone(), caller: Caller::unknown(), bun: bun.clone(), events: Events::new(bun) };
        (App::build(ctx.clone(), dir.clone(), 0), ctx, dir)
    }

    /// Four windows ask for the restore points, a checkpoint or a plan of a chat whose git
    /// is stopped: a read and a write of anything else go through.
    ///
    /// @covers RUSTSRV-10
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn the_checkpoints_hold_no_connection_while_git_works() {
        use crate::wire::slow_git::{git, SlowGit};
        let (app, ctx, dir) = server("slow-checkpoints");
        let repo = dir.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-qb", "main"]);
        git(&repo, &["commit", "-qm", "first", "--allow-empty"]);
        let project = repo.to_string_lossy().into_owned();
        let chat = "INSERT INTO topics (id, name, slug, session_key, project_path, created_at, updated_at) VALUES ('t', 't', 't', 'topic:t', ?, 'x', 'x')";
        ctx.db.write(move |c| c.execute(chat, [project])).await.unwrap();
        let env = app.services.get::<projects::Env>();
        let ask = |method: Method, path: &'static str| {
            let asked = answer(app.clone(), env.clone(), ctx.clone(), method, Uri::from_static(path), HeaderMap::new(), Bytes::new());
            tokio::spawn(async {
                let response = asked.await;
                let status = response.status();
                let bytes = axum::body::to_bytes(response.into_body(), MAX_BODY).await.unwrap();
                (status, serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null))
            })
        };
        // The checkpoint the plans go back to.
        let (status, made) = ask(Method::POST, "/api/topics/t/checkpoints").await.unwrap();
        assert!(status == StatusCode::OK && made["checkpoint"]["treeCommit"].is_string(), "{status} {made}");

        let routes = [
            (Method::GET, "/api/topics/t/turn-checkpoints", "/checkpoints/0/kind"),
            (Method::POST, "/api/topics/t/checkpoints/0/plan", "/plan/latestCommit"),
            (Method::POST, "/api/topics/t/turn-checkpoints/plan", "/plan/latestCommit"),
            // Last: four at once write the file of the checkpoints one over the other.
            (Method::POST, "/api/topics/t/checkpoints", "/checkpoint/gitHash"),
        ];
        let mut waited = Vec::new();
        for (method, path, told) in routes {
            let slow = SlowGit::on(&repo);
            let asked = std::time::Instant::now();
            let windows = [(); 4].map(|()| ask(method.clone(), path));
            let stopped = tokio::task::spawn_blocking(move || slow.stopped()).await.unwrap();
            // One git is stopped: the other three windows get there too.
            tokio::time::sleep(Duration::from_millis(300)).await;
            let since = std::time::Instant::now();
            let others = async {
                ctx.db.read(|c| c.query_row("SELECT 1", [], |r| r.get::<_, i64>(0))).await.unwrap();
                ctx.db.write(|c| c.execute("UPDATE topics SET name = 'u'", [])).await.unwrap();
            };
            let free = tokio::time::timeout(Duration::from_secs(3), others).await.is_ok();
            println!("{method} {path}: the others took {:?}", since.elapsed());
            if !free {
                waited.push(path);
            }
            drop(stopped);
            for window in windows {
                let (status, body) = window.await.unwrap();
                // Past the server's own git deadline, one git stayed stopped.
                assert!(status == StatusCode::OK && body.pointer(told).is_some_and(Value::is_string), "{path}: {status} {body} after {:?}", asked.elapsed());
            }
        }
        assert!(waited.is_empty(), "the others waited for the git of {waited:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The route answers on a freshly migrated database, and only the person places.
    #[tokio::test(flavor = "multi_thread")]
    async fn project_links_are_listed_and_only_the_person_writes_them() {
        let (app, ctx, dir) = server("project-links");
        ctx.db
            .write(|c| c.execute_batch("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('h', 'Harbor', 'harbor', '/w/harbor', '1', '1')"))
            .await
            .unwrap();
        let chats = Arc::new(GroupChatsCache::default());
        let ask = |method: Method, headers: HeaderMap, body: &'static str| {
            let answer = links(app.clone(), chats.clone(), ctx.clone(), method, Uri::from_static("/api/project-links"), headers, Bytes::from(body));
            async {
                let response = answer.await;
                let status = response.status();
                let bytes = axum::body::to_bytes(response.into_body(), MAX_BODY).await.unwrap();
                (status, serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null))
            }
        };
        let (status, view) = ask(Method::GET, HeaderMap::new(), "").await;
        assert_eq!((status, &view["projects"][0]["name"]), (StatusCode::OK, &Value::from("Harbor")));
        let refusal = r#"{"refuse":[{"kind":"job","id":"j","projectId":"h"}]}"#;
        assert_eq!(ask(Method::POST, HeaderMap::new(), refusal).await.0, StatusCode::FORBIDDEN);
        let mut person = HeaderMap::new();
        person.insert("x-topics-action-origin", HeaderValue::from_static("interface"));
        let (status, outcome) = ask(Method::POST, person, refusal).await;
        assert_eq!((status, &outcome["linked"]), (StatusCode::OK, &Value::Array(Vec::new())));
        let refused: i64 = ctx.db.read(|c| c.query_row("SELECT COUNT(*) FROM project_link_refusals", [], |r| r.get(0))).await.unwrap();
        assert_eq!(refused, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
