//! `native/server-nodes` in the server without Bun: this computer seen as a node.
//!
//! The crate has the routes; `host.rs` answers what they ask of the rest of the
//! server, this file puts them on HTTP and arms the revocation retry.

mod host;
mod summary;

use std::net::IpAddr;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body as HttpBody;
use axum::extract::Request as HttpRequest;
use axum::http::{header, HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use serde_json::Value;
use topics_server_core::rusqlite::Connection;
use topics_server_core::js;
use topics_server_db::{notification_log, SystemEnv};
use topics_server_core::{Caller, Ctx, Role};
use topics_server_nodes::{delegated_authorization, Answer, Body, Call, Identity, Nodes};

use crate::App;

/// Bun's `maxRequestBodySize`: a run may carry its branch as a bundle.
const BODY_LIMIT: usize = 128 * 1024 * 1024;
/// The dispatcher's poll, which is what ticks the retry in Bun.
const RETRY_EVERY: Duration = Duration::from_secs(10);

/// `recordNotification` for the revocations of both halves. A row with a topic
/// target is never written from here, so the archived-topic gate does not apply.
pub(crate) fn record_notification(db: &Connection, notification: &Value) {
    let text = |key: &str| notification[key].as_str().map(str::to_string);
    let (Some(kind), Some(title), Some(dedupe_key)) = (text("kind"), text("title"), text("dedupeKey")) else {
        eprintln!("[nodes] a notification without kind, title or key was dropped");
        return;
    };
    let input = notification_log::RecordInput {
        kind,
        title,
        body: text("body"),
        target_kind: text("targetKind"),
        target_id: text("targetId"),
        dedupe_key,
        group_key: text("groupKey"),
        source: text("source"),
        seen: false,
    };
    notification_log::record_notification(db, &SystemEnv, &input, js::now_ms());
}

pub fn install(app: &Arc<App>) {
    summary::install(app);
    app.services.put(Nodes::new(Arc::new(host::NodeHost::new(app))));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let nodes = app.services.get::<Nodes>();
    let paths = [
        "/api/nodes/capabilities",
        "/api/nodes/delegated-requests",
        "/api/nodes/delegated-requests/{id}",
        "/api/nodes/delegated-requests/{id}/approve",
        "/api/nodes/delegated-requests/{id}/deny",
        "/api/nodes/delegated-requests/{id}/claim",
        "/api/nodes/delegated-requests/{id}/ack",
        "/api/nodes/delegated-requests/{id}/owner-revoke",
        "/api/nodes/delegated-runs",
        "/api/nodes/delegated-runs/{id}",
        "/api/nodes/delegated-runs/{id}/bundle",
        "/api/nodes/delegated-runs/{id}/media",
        "/api/nodes/runs",
        "/api/nodes/runs/{id}",
        "/api/nodes/runs/{id}/bundle",
        "/api/nodes/runs/{id}/media",
        "/api/nodes/runs/{id}/answers",
        "/api/nodes/worktrees",
        "/api/nodes/worktrees/gc",
        "/api/nodes/worktree-policy",
    ];
    paths.into_iter().fold(Router::new(), |router, path| {
        let nodes = nodes.clone();
        router.route(path, any(move |ctx: Ctx, request: HttpRequest| answer(nodes.clone(), ctx, request)))
    })
}

pub fn start(app: &Arc<App>) {
    let nodes = app.services.get::<Nodes>();
    tokio::spawn(async move {
        let first = nodes.clone();
        let _ = tokio::task::spawn_blocking(move || first.tick_at_boot()).await;
        loop {
            tokio::time::sleep(RETRY_EVERY).await;
            let nodes = nodes.clone();
            let _ = tokio::task::spawn_blocking(move || nodes.tick()).await;
        }
    });
}

/// `ctx.requestIdentity(req)`.
pub(crate) fn identity(ctx: &Ctx, caller: &Caller, cookie: Option<&str>, capability: Option<&str>) -> Option<Identity> {
    let role = caller.role?;
    let owner = role == Role::Owner;
    // The core's caller does not carry the delegated credential the gate resolved:
    // a guest with no device is one, and the same query names it.
    let delegated = (!owner && caller.device.is_none())
        .then(|| ctx.db.read_blocking(|db| Ok(delegated_authorization(db, cookie, capability))).ok().flatten())
        .flatten();
    Some(Identity { owner, device_id: caller.device.clone(), delegated_authorization_id: delegated })
}

async fn answer(nodes: Arc<Nodes>, ctx: Ctx, request: HttpRequest) -> Response {
    let (parts, body) = request.into_parts();
    let Ok(body) = axum::body::to_bytes(body, BODY_LIMIT).await else { return plain(StatusCode::PAYLOAD_TOO_LARGE) };
    let headers: Vec<(String, String)> = parts
        .headers
        .iter()
        .filter_map(|(name, value)| Some((name.as_str().to_string(), value.to_str().ok()?.to_string())))
        .collect();
    let method = parts.method.as_str().to_string();
    let pathname = parts.uri.path().to_string();
    let query = parts.uri.query().map(str::to_string);
    let handled = tokio::task::spawn_blocking(move || {
        let header = |name: &str| headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
        let identity = identity(&ctx, &ctx.caller, header("cookie"), header("x-topics-delegated-capability"));
        let peer: Option<IpAddr> = Some(ctx.caller.address);
        let call = Call { method, pathname, query, headers, body: body.to_vec(), identity, peer, via_tunnel: ctx.caller.via_tunnel };
        nodes.handle(&call)
    })
    .await;
    match handled {
        Ok(answer) => respond(answer).await,
        Err(error) => {
            eprintln!("[nodes] the handler stopped: {error}");
            plain(StatusCode::INTERNAL_SERVER_ERROR)
        }
    }
}

fn plain(status: StatusCode) -> Response {
    let mut response = Response::new(HttpBody::empty());
    *response.status_mut() = status;
    response
}

async fn respond(answer: Answer) -> Response {
    let body = match answer.body {
        Body::Json(value) => HttpBody::from(topics_server_core::js::stringify(&value)),
        Body::Text(text) => HttpBody::from(text),
        Body::File(path) => match read_file(path).await {
            Some(bytes) => HttpBody::from(bytes),
            None => return plain(StatusCode::INTERNAL_SERVER_ERROR),
        },
        // Bun streams it; here it is read whole, then sent.
        Body::Git(args) => match tokio::process::Command::new("git").args(args).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output().await {
            Ok(out) if out.status.success() => HttpBody::from(out.stdout),
            _ => return plain(StatusCode::INTERNAL_SERVER_ERROR),
        },
    };
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::from_u16(answer.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    for (name, value) in answer.headers {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(&value)) {
            response.headers_mut().append(name, value);
        }
    }
    response.headers_mut().entry(header::CONTENT_TYPE).or_insert(HeaderValue::from_static("application/octet-stream"));
    response
}

async fn read_file(path: PathBuf) -> Option<Vec<u8>> {
    tokio::fs::read(path).await.ok()
}

/// Removes the folders that earlier test runs left in the temporary folder. The server of a test
/// outlives it on its own threads, so nothing can remove its folder at the end: left there, the runs of one day filled
/// the disk of the CI node (28/12, 1662 folders, 11 GB). No test runs for an hour.
#[cfg(test)]
fn remove_old_runs() {
    let old = |entry: &std::fs::DirEntry| {
        entry.file_name().to_string_lossy().starts_with("wire-")
            && entry.metadata().and_then(|m| m.modified()).is_ok_and(|at| at.elapsed().is_ok_and(|age| age.as_secs() > 3600))
    };
    for entry in std::fs::read_dir(std::env::temp_dir()).into_iter().flatten().flatten().filter(old) {
        let _ = std::fs::remove_dir_all(entry.path());
    }
}

/// A server on a freshly migrated database in a folder of its own.
#[cfg(test)]
pub(crate) fn test_app(name: &str) -> Arc<App> {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(remove_old_runs);
    let dir = std::env::temp_dir().join(format!("wire-nodes-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp dir");
    test_app_in(dir)
}

/// The headers the MCP bridge of `session` sends. The signing key is made in a
/// folder of this process, never in the home of who runs the tests, and once: a
/// key that moved proves nobody.
#[cfg(test)]
pub(crate) fn session_token_headers(session: &str) -> Vec<(&'static str, String)> {
    use topics_server_metering::machine::session_token::{mint_session_token, session_headers};
    static KEY: std::sync::Once = std::sync::Once::new();
    KEY.call_once(|| std::env::set_var("TOPICS_HOME", std::env::temp_dir().join(format!("sender-key-{}", std::process::id()))));
    let token = mint_session_token(&topics_server_core::dirs::topics_home(), session).expect("token");
    session_headers(&token, session).to_vec()
}

/// A server on the database `dir` holds: over the one of another server, its restart.
#[cfg(test)]
pub(crate) fn test_app_in(dir: std::path::PathBuf) -> Arc<App> {
    use topics_server_core::{Bun, Db, Events, SOLE_WRITER};
    use topics_server_db::{Database, MigrationSource, OpenOptions};
    let options = OpenOptions { data_dir: dir.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
    let database = Database::open(&options, &SystemEnv).expect("schema");
    let path = database.opened().path.clone();
    database.close(&SystemEnv).expect("close");
    let bun = Bun::new(1, "test");
    let ctx = Ctx {
        db: Db::new(Some(path), [SOLE_WRITER.to_string()]),
        home: dir.clone(),
        data_dir: dir.clone(),
        caller: Caller::unknown(),
        bun: bun.clone(),
        events: Events::new(bun),
    };
    App::build(ctx, dir, 0)
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use topics_server_nodes::ports::{Host, NewCard};

    /// A run leaves nothing of the runs that ended more than an hour before it.
    #[test]
    fn the_folders_of_old_runs_are_removed_and_the_recent_ones_stay() {
        let base = std::env::temp_dir();
        let [old, recent] = ["old", "recent"].map(|n| base.join(format!("wire-sweep-{n}-{}", std::process::id())));
        for dir in [&old, &recent] {
            std::fs::create_dir_all(dir).expect("dir");
            std::fs::write(dir.join("topics.db"), "x").expect("file");
        }
        let long_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(7200);
        let mut as_folder = std::fs::OpenOptions::new();
        // Windows opens a folder only with this flag, and sets its time only through a handle that may write.
        #[cfg(windows)]
        std::os::windows::fs::OpenOptionsExt::custom_flags(as_folder.write(true), 0x0200_0000);
        #[cfg(not(windows))]
        as_folder.read(true);
        as_folder.open(&old).expect("open").set_modified(long_ago).expect("time");
        super::remove_old_runs();
        assert!(!old.exists() && recent.exists());
        std::fs::remove_dir_all(&recent).expect("cleanup");
    }

    /// What a mirrored run writes: the card and its note on the writer already
    /// held, then the notification.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_mirrored_card_its_note_and_a_notification_are_written() {
        let app = super::test_app("card");
        let host = std::sync::Arc::new(super::host::NodeHost::new(&app));
        let inside = host.clone();
        let made = app.ctx.db.write(move |db| {
            let tx = db.unchecked_transaction()?;
            let card = NewCard { project_id: "p".into(), text: "Mirrored".into(), idempotency_key: "node-run:1".into(), ..Default::default() };
            let task = inside.create_card(&tx, &card).expect("card");
            inside.add_service_comment(&tx, task["id"].as_str().expect("id"), "p", "note").expect("note");
            tx.commit()?;
            Ok(task)
        });
        let task = made.await.expect("write");
        assert_eq!((task["status"].as_str(), task["machineId"].as_str()), (Some("todo"), None));
        let notify = host.clone();
        tokio::task::spawn_blocking(move || notify.notify(json!({ "kind": "task-parked", "title": "t", "dedupeKey": "k" })))
            .await
            .expect("thread")
            .expect("notified");
        let rows: i64 = app.ctx.db.read(|c| c.query_row("SELECT COUNT(*) FROM notification_log WHERE dedupe_key = 'k'", [], |r| r.get(0))).await.expect("read");
        assert_eq!(rows, 1);
    }

    /// MACHINE-87: what a mirrored run says it is doing comes from the node's own
    /// peek of the card, chat and all.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_run_says_what_its_chat_is_doing() {
        let app = super::test_app("doing");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 'x', 'x');
                     INSERT INTO messages (id, session_key, role, content, timestamp) VALUES ('m', 'topic:t', 'assistant', 'Looking.\nRunning the tests.', '2026-01-01T00:00:01.000Z');
                     INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, in_progress_at, created_at, updated_at)
                       VALUES ('card', 'p', 'Mirrored', 'in_progress', 't', '2026-01-01T00:00:00.000Z', 'x', 'x'),
                              ('idle', 'p', 'No chat yet', 'in_progress', NULL, NULL, 'x', 'x');",
                )
            })
            .await
            .expect("seed");
        let host = std::sync::Arc::new(super::host::NodeHost::new(&app));
        let asked = tokio::task::spawn_blocking(move || (host.run_doing("card"), host.run_doing("idle"))).await.expect("thread");
        assert_eq!(asked.0, Ok(Some(json!({ "tool": null, "lines": ["Looking.", "Running the tests."], "since": "2026-01-01T00:00:00.000Z" }))));
        assert_eq!(asked.1, Ok(None));
    }
}
