//! `server/routes/ui-state.ts`.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use axum::extract::Query;
use axum::extract::{Extension, Request};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_attention::api::AttentionStore;
use topics_server_attention::attention::wire::pane_tombstoned;
use topics_server_core::rusqlite::{self, Connection};
use topics_server_core::{dirs, js, pane_marks, Ctx};
use topics_server_files::paths;
use topics_server_prefs::js::{decode_uri_component, query_param};
use topics_server_prefs::ui_state_write::{self as writes, Put, PANE_STORE_KEY};
use topics_server_prefs::ui_state;
use topics_server_system_around::api::{compute_cascade, known_project_dirs, real_path_for_new_entry};
use topics_server_system_around::product::ports::ProjectDirSources;
use topics_server_system_around::product::projects::{project_path_tokens_in, topic_project_paths_of};
use topics_server_terminals::api::TerminalsHandle;

use super::http;
use crate::App;

const PROJECT_PATH_ERROR: &str = "path must be inside a known project";

pub fn router() -> Router<Ctx> {
    Router::new()
        .route("/api/ui-state", get(all).put(bulk).fallback(http::unmatched))
        // POST is the same write: `navigator.sendBeacon` cannot PUT.
        .route("/api/ui-state/{key}", get(one).put(put).post(put).fallback(http::unmatched))
}

async fn all(ctx: Ctx, Query(query): Query<Vec<(String, String)>>) -> Response {
    let home = ctx.home.clone();
    // `?prefix=` narrows the read to one family of keys.
    let prefix = query.into_iter().find(|(key, _)| key == "prefix").map(|(_, value)| value).unwrap_or_default();
    match ctx.db.read(move |db| Ok(ui_state::all_served(db, &prefix, &home, js::now_ms()))).await {
        Ok(Ok(value)) => http::ok(value),
        Ok(Err(_)) => http::error(500, &format!("[ui-state/GET-all] {}", ui_state::MISSING_VERSION)),
        Err(why) => http::db_failed(why),
    }
}

fn key_of(path: &str) -> Option<String> {
    decode_uri_component(path.rsplit('/').next()?)
}

async fn one(ctx: Ctx, request: Request) -> Response {
    let Some(key) = key_of(request.uri().path()) else { return http::failed("ui-state", "URI malformed") };
    let home = ctx.home.clone();
    match ctx.db.read(move |db| Ok(ui_state::one_served(db, &key, &home, js::now_ms()))).await {
        Ok(Ok(value)) => http::ok(value),
        Ok(Err(_)) => http::error(500, &format!("[ui-state/GET-single] {}", ui_state::MISSING_VERSION)),
        Err(why) => http::db_failed(why),
    }
}

/// `X-Client-Id`, else `?cid=` for a beacon that cannot set headers.
fn source_client(request: &Request) -> Option<String> {
    let header = request.headers().get("x-client-id").map(|v| v.as_bytes().iter().map(|b| char::from(*b)).collect::<String>());
    header.filter(|v| !v.is_empty()).or_else(|| query_param(request.uri().query(), "cid")).filter(|v| !v.is_empty())
}

/// Stripped of what stays on the device, project panes renamed to where their
/// folder is, browser tabs of archived chats dropped.
fn sanitize(db: &Connection, body: Value, key: &str, home: &Path, rename: bool) -> Value {
    let mut out = writes::strip_device_local(body, key);
    if rename {
        out = writes::drop_vanished_project_panes(out, key, home, js::now_ms());
    }
    topics_server_fleet::nodes::ui_state_cleanup::drop_archived_browser_panes_in_db(db, out)
}

/// The daemon token in `Authorization: Bearer` or `X-Daemon-Token` (`agentAuthOk`).
fn daemon_bearer(headers: &axum::http::HeaderMap) -> bool {
    let token = std::fs::read(dirs::topics_home().join("daemon-state.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|state| state["token"].as_str().map(str::to_string));
    let Some(token) = token.filter(|t| !t.is_empty()) else { return false };
    let bearer = http::header_text(headers, "authorization").and_then(|v| v.split_once(' ').filter(|(s, _)| s.eq_ignore_ascii_case("bearer")).map(|(_, t)| t.trim()));
    let same = |given: &str| given.len() == token.len() && given.bytes().zip(token.bytes()).fold(0u8, |d, (a, b)| d | (a ^ b)) == 0;
    bearer.is_some_and(same) || http::header_text(headers, "x-daemon-token").is_some_and(same)
}

/// Where `knownProjectDirs` takes its folders from.
struct Sources<'a> {
    db: &'a Connection,
    home: String,
}

impl Sources<'_> {
    fn column(&self, sql: &str) -> Result<Vec<Value>, ()> {
        let mut statement = self.db.prepare(sql).map_err(|_| ())?;
        let rows = statement.query_map([], |r| r.get::<_, Option<String>>(0)).map_err(|_| ())?;
        Ok(rows.filter_map(Result::ok).flatten().map(Value::from).collect())
    }
}

impl ProjectDirSources for Sources<'_> {
    fn project_store_paths(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT path FROM projects")
    }
    fn topic_project_paths(&self) -> Result<Vec<Value>, ()> {
        topic_project_paths_of(self.db).map(|v| v.into_iter().map(Value::from).collect()).map_err(|_| ())
    }
    fn worktree_paths(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT abs_path FROM worktrees")
    }
    fn terminal_cwds(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT DISTINCT cwd FROM terminal_sessions")
    }
    fn ui_state_values(&self) -> Result<Vec<Value>, ()> {
        self.column("SELECT value FROM ui_state WHERE key NOT LIKE '%browser%'")
    }
    fn workspace_projects(&self) -> Result<Vec<String>, ()> {
        const MARKERS: [&str; 15] = [".git", "package.json", "CLAUDE.md", "Cargo.toml", "go.mod", "pyproject.toml", "Makefile", "README.md", "tsconfig.json", "requirements.txt", "Dockerfile", "index.html", "server.ts", "server.py", "server.js"];
        let workspace = dirs::app_data_dir().join("workspace");
        let entries = std::fs::read_dir(workspace).map_err(|_| ())?;
        Ok(entries
            .flatten()
            .filter(|e| {
                let name = e.file_name();
                let name = name.to_string_lossy();
                e.file_type().is_ok_and(|t| t.is_dir()) && !name.starts_with('.') && !["node_modules", "memory", "backups", "test-results"].contains(&name.as_ref()) && MARKERS.iter().any(|m| e.path().join(m).exists())
            })
            .map(|e| e.path().to_string_lossy().into_owned())
            .collect())
    }
    fn home_dir(&self) -> String {
        self.home.clone()
    }
    fn is_broad_cwd(&self, dir: &str, home: &str) -> bool {
        topics_server_agents_around::machine::broad_cwd::is_broad_cwd(dir, home) || is_above_keys(dir, home)
    }
}

/// A folder of keys is no root of the file routes, so naming it opens nothing.
fn is_above_keys(dir: &str, home: &str) -> bool {
    std::fs::canonicalize(dir).is_ok_and(|dir| paths::is_above_keys(&dir, Path::new(home), &dirs::topics_home()))
}

fn climbs(path: &str) -> bool {
    Path::new(path).components().any(|part| part == Component::ParentDir)
}

/// The first `project:` folder a paired device may not turn into a root of the
/// file routes. Only folders that exist are judged, and a path with `..` is refused:
/// it leads elsewhere once a folder or a link appears before it.
fn refused_token(db: &Connection, serialized: &str, home: &Path) -> Option<String> {
    let home = home.to_string_lossy().into_owned();
    let tokens = project_path_tokens_in(&Value::from(serialized));
    let mut known: Option<Vec<PathBuf>> = None;
    tokens.into_iter().filter(|t| climbs(t) || Path::new(t).exists()).find(|token| {
        if climbs(token) || is_above_keys(token, &home) {
            return climbs(token);
        }
        let cache = std::cell::RefCell::new(&mut known);
        let in_project = |path: &str| {
            let expanded = match path.strip_prefix('~') {
                Some(rest) => format!("{home}{rest}"),
                None => path.to_string(),
            };
            let resolved = topics_server_core::paths::resolve(&expanded);
            if paths::is_secret(&resolved.to_string_lossy()) {
                return None;
            }
            let real = real_path_for_new_entry(Path::new("/"), &resolved.to_string_lossy())?;
            if paths::is_secret(&real.to_string_lossy()) {
                return None;
            }
            let dirs = cache.borrow_mut().get_or_insert_with(|| known_project_dirs(&Sources { db, home: home.clone() }, &mut Vec::new())).clone();
            dirs.iter().any(|base| topics_server_core::paths::is_inside(&real, base)).then(|| path.to_string())
        };
        !topics_server_agents_around::machine::broad_cwd::is_client_project_path_accepted(token, &in_project, &home)
    })
}

/// What a closed tab takes with it, which only other areas can do. It is done
/// after the facts have committed, never from inside the write.
#[derive(Debug, PartialEq)]
enum Consequence {
    ArchiveTopic(String),
    /// The tombstone of the terminal's pane, then the retirement of its session.
    RetireTerminal(String),
}

fn retired_panes(db: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut statement = db.prepare("SELECT ref_id FROM retirements WHERE kind = 'pane'")?;
    let rows = statement.query_map([], |r| r.get(0))?;
    rows.collect()
}

fn record(db: &Connection, kind: &str, id: &str, at: &str) -> rusqlite::Result<bool> {
    Ok(!id.is_empty() && db.execute("INSERT OR IGNORE INTO retirements (kind, ref_id, retired_at, reason) VALUES (?, ?, ?, 'tab-close')", [kind, id, at])? > 0)
}

fn clear(db: &Connection, kind: &str, id: Option<&str>) -> rusqlite::Result<()> {
    if let Some(id) = id.filter(|i| !i.is_empty()) {
        db.execute("DELETE FROM retirements WHERE kind = ? AND ref_id = ?", [kind, id])?;
    }
    Ok(())
}

/// `tabCloseArchives`: the `closeArchives` preference of the app.
fn close_archives(db: &Connection) -> bool {
    writes::read_value(db, writes::SETTINGS_KEY).is_ok_and(|s| s["closeArchives"] == true)
}

/// `applyPaneCascade`: the facts of a closed or reopened tab.
fn apply_cascade(db: &Connection, previous: &Value, next: &Value) -> rusqlite::Result<Vec<Consequence>> {
    let mut out = Vec::new();
    let already: Vec<String> = retired_panes(db)?;
    let decision = compute_cascade(previous, next, &already);
    for reopened in decision["reopen"].as_array().into_iter().flatten() {
        clear(db, "pane", reopened["paneId"].as_str())?;
        clear(db, "topic", reopened["topicId"].as_str())?;
        clear(db, "terminal", reopened["terminalSessionId"].as_str())?;
    }
    for retired in decision["retire"].as_array().into_iter().flatten() {
        let at = retired["closedAt"].as_f64().map(|ms| js::iso_time(ms as i64)).unwrap_or_else(|| js::iso_time(js::now_ms()));
        if !record(db, "pane", retired["paneId"].as_str().unwrap_or(""), &at)? {
            continue;
        }
        if let Some(topic) = retired["topicId"].as_str().filter(|t| !t.is_empty()) {
            // A failed lookup is not the role.
            let orchestrator = db
                .query_row("SELECT COUNT(*) FROM global_orchestrator_sessions WHERE scope = 'global' AND topic_id = ?", [topic], |r| r.get::<_, i64>(0))
                .is_ok_and(|n| n > 0);
            if orchestrator {
                clear(db, "topic", Some(topic))?;
            } else if close_archives(db) && record(db, "topic", topic, &at)? {
                out.push(Consequence::ArchiveTopic(topic.to_string()));
            }
        }
        if let Some(terminal) = retired["terminalSessionId"].as_str().filter(|t| !t.is_empty()) {
            record(db, "terminal", terminal, &at)?;
            out.push(Consequence::RetireTerminal(terminal.to_string()));
        }
    }
    Ok(out)
}

/// After the write has committed: a failure here never fails the PUT.
async fn cascade(app: &Arc<App>, ctx: &Ctx, previous: Value, next: Value) {
    let consequences = match ctx.db.write(move |db| apply_cascade(db, &previous, &next)).await {
        Ok(found) => found,
        Err(why) => return eprintln!("[ui-state] the retirement cascade failed: {why}"),
    };
    for consequence in consequences {
        match consequence {
            Consequence::ArchiveTopic(topic) => archive_topic(app, topic).await,
            Consequence::RetireTerminal(terminal) => retire_terminal(app, terminal).await,
        }
    }
}

/// A failure leaves the retirement row, which the next boot reconciles.
async fn archive_topic(app: &Arc<App>, topic: String) {
    let (owner, id) = (app.clone(), topic.clone());
    match tokio::task::spawn_blocking(move || crate::wire::shared::release_topic(&owner, &id, "tab-close")).await {
        Ok(Ok(())) => {}
        Ok(Err(why)) => eprintln!("[retirement] the chat {topic} was not archived: {why}"),
        Err(why) => eprintln!("[retirement] the chat {topic} was not archived: {why}"),
    }
}

async fn retire_terminal(app: &App, terminal: String) {
    match app.services.find::<Mutex<AttentionStore>>() {
        Some(store) => {
            let pane = format!("terminal:{terminal}");
            let done = tokio::task::spawn_blocking(move || pane_tombstoned(&mut store.lock().unwrap_or_else(PoisonError::into_inner), &pane)).await;
            if let Err(why) = done {
                eprintln!("[retirement] the attention subject of {terminal} was not closed: {why}");
            }
        }
        None => eprintln!("[retirement] not wired: server-attention::api::AttentionStore ({terminal})"),
    }
    match app.services.find::<TerminalsHandle>() {
        // `false` is a session already gone: nothing to retire.
        Some(terminals) => {
            terminals.0.close(&terminal).await;
        }
        None => eprintln!("[retirement] not wired: server-terminals::api::TerminalsHandle ({terminal})"),
    }
}

fn too_big(message: String, size: usize, key: Option<&str>) -> Response {
    let mut body = json!({ "error": message, "limit": writes::MAX_UI_STATE_BYTES, "size": size });
    if let Some(key) = key {
        body["key"] = key.into();
    }
    http::json(413, body)
}

fn with_source(mut frame: Value, source: Option<String>) -> Value {
    if let Some(source) = source {
        frame["sourceClientId"] = source.into();
    }
    frame
}

async fn put(ctx: Ctx, Extension(app): Extension<Arc<App>>, request: Request) -> Response {
    let Some(key) = key_of(request.uri().path()) else { return http::failed("ui-state", "URI malformed") };
    let source = source_client(&request);
    let base = query_param(request.uri().query(), "base").filter(|b| !b.is_empty() && b.bytes().all(|c| c.is_ascii_digit())).map(|b| b.parse::<i64>().unwrap_or(i64::MAX));
    let (parts, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    let Some(body) = http::parse(&bytes) else { return http::error(400, "Invalid JSON") };
    if body.is_null() {
        return http::error(400, "null is not a storable value (an absent key already reads as null)");
    }
    let guarded = ctx.caller.device.is_some() && !daemon_bearer(&parts.headers);
    let home = ctx.home.clone();
    let stored_key = key.clone();
    let prepared = ctx
        .db
        .read(move |db| {
            let sanitized = sanitize(db, body, &stored_key, &home, true);
            let value = http::stringify(&sanitized);
            let refused = if guarded { refused_token(db, &value, &home) } else { None };
            Ok((sanitized, value, refused))
        })
        .await;
    let (mut sanitized, value, refused) = match prepared {
        Ok(done) => done,
        Err(why) => return http::db_failed(why),
    };
    if let Some(path) = refused {
        return http::json(400, json!({ "error": PROJECT_PATH_ERROR, "path": path }));
    }
    let size = writes::js_length(&value);
    if size > writes::MAX_UI_STATE_BYTES {
        return too_big(format!("Payload exceeds {} bytes", writes::MAX_UI_STATE_BYTES), size, None);
    }
    let written = {
        let key = key.clone();
        ctx.db.write(move |db| writes::put(db, &key, &value, base)).await
    };
    match written {
        Ok(Put::Stale { server_seq }) => http::json(409, json!({ "error": "stale_base", "server_seq": server_seq })),
        Ok(Put::Written { server_seq, previous }) => {
            if key == PANE_STORE_KEY {
                // The windows get the closes as they were stored.
                pane_marks::date_closes(&mut sanitized, server_seq);
                cascade(&app, &ctx, previous, sanitized.clone()).await;
            }
            ctx.events.publish(with_source(json!({ "type": "ui-state:updated", "key": key, "value": sanitized, "payload_version": 2, "server_seq": server_seq }), source));
            http::ok(json!({ "ok": true, "payload_version": 2, "server_seq": server_seq }))
        }
        Err(why) => http::db_failed(why),
    }
}

/// Status and body of a bulk write that stores nothing.
enum Refused {
    Path(String, String),
    Key(String, usize),
    Total(usize),
}

async fn bulk(ctx: Ctx, Extension(app): Extension<Arc<App>>, request: Request) -> Response {
    let source = source_client(&request);
    let (parts, bytes) = match http::read(request, http::BODY_CAP).await {
        Ok(read) => read,
        Err(response) => return response,
    };
    let Some(body) = http::parse(&bytes) else { return http::error(400, "Invalid JSON") };
    let Value::Object(body) = body else { return http::error(400, "Body must be a JSON object mapping key → object") };
    // In the order `Object.entries` gives them.
    let entries: Vec<(String, Value)> = topics_server_prefs::js::entries(&body).into_iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    for (key, value) in &entries {
        if key.is_empty() {
            return http::error(400, "Bulk keys must be non-empty strings");
        }
        if !value.is_object() {
            return http::error(400, &format!("Bulk value for key \"{key}\" must be a JSON object"));
        }
    }
    let guarded = ctx.caller.device.is_some() && !daemon_bearer(&parts.headers);
    let home = ctx.home.clone();
    let prepared = ctx
        .db
        .read(move |db| {
            let (mut cleaned, mut total, mut judged) = (Vec::new(), 0, HashSet::new());
            for (key, value) in entries {
                let sanitized = sanitize(db, value, &key, &home, false);
                let serialized = http::stringify(&sanitized);
                let size = writes::js_length(&serialized);
                if size > writes::MAX_UI_STATE_BYTES {
                    return Ok(Err(Refused::Key(key, size)));
                }
                if guarded && judged.insert(serialized.clone()) {
                    if let Some(path) = refused_token(db, &serialized, &home) {
                        return Ok(Err(Refused::Path(path, key)));
                    }
                }
                total += size;
                if total > writes::MAX_UI_STATE_BYTES {
                    return Ok(Err(Refused::Total(total)));
                }
                cleaned.push((key, sanitized, serialized));
            }
            Ok(Ok(cleaned))
        })
        .await;
    let cap = writes::MAX_UI_STATE_BYTES;
    let cleaned = match prepared {
        Ok(Ok(cleaned)) => cleaned,
        Ok(Err(Refused::Path(path, key))) => return http::json(400, json!({ "error": PROJECT_PATH_ERROR, "path": path, "key": key })),
        Ok(Err(Refused::Key(key, size))) => return too_big(format!("Payload for key \"{key}\" exceeds {cap} bytes"), size, Some(&key)),
        Ok(Err(Refused::Total(total))) => return too_big(format!("Total bulk payload exceeds {cap} bytes"), total, None),
        Err(why) => return http::db_failed(why),
    };
    let rows: Vec<(String, String)> = cleaned.iter().map(|(k, _, s)| (k.clone(), s.clone())).collect();
    let (sequences, previous) = match ctx.db.write(move |db| writes::put_many(db, &rows)).await {
        Ok(done) => done,
        Err(why) => return http::db_failed(why),
    };
    if let Some((_, next, _)) = cleaned.iter().find(|(k, _, _)| k == PANE_STORE_KEY) {
        cascade(&app, &ctx, previous, next.clone()).await;
    }
    let (mut entries, mut server_seqs) = (Map::new(), Map::new());
    for ((key, mut sanitized, _), server_seq) in cleaned.into_iter().zip(sequences) {
        if key == PANE_STORE_KEY {
            pane_marks::date_closes(&mut sanitized, server_seq);
        }
        server_seqs.insert(key.clone(), server_seq.into());
        entries.insert(key, json!({ "data": sanitized, "payload_version": 2, "server_seq": server_seq }));
    }
    // A delta with the keys this request changed, not the whole table.
    ctx.events.publish(with_source(json!({ "type": "ui-state:patch", "entries": entries }), source));
    http::ok(json!({ "ok": true, "server_seqs": server_seqs }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `?prefix=` is one family of keys, not the whole table.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_read_of_every_key_keeps_to_its_prefix() {
        use axum::handler::Handler;
        let app = crate::wire::nodes::test_app("ui-state-prefix");
        app.ctx
            .db
            .write(|db| db.execute_batch("INSERT INTO ui_state (key, value, updated_at) VALUES ('topic-browser:a', '1', 'x'), ('topic-browser:b', '2', 'x'), ('theme', '3', 'x');"))
            .await
            .expect("rows");
        let router = app.router().with_state(app.ctx.clone());
        let mut request = Request::builder().uri("/api/ui-state?prefix=topic-browser%3A").body(axum::body::Body::empty()).expect("request");
        request.extensions_mut().insert(topics_server_core::Caller::new(None, std::net::IpAddr::from([127, 0, 0, 1]), false));
        let response = Handler::call(axum::routing::any_service(router), request, ()).await;
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.expect("body");
        let body: Value = serde_json::from_slice(&bytes).expect("json");
        let keys: Vec<&String> = body["data"].as_object().expect("data").keys().collect();
        assert_eq!(keys, ["topic-browser:a", "topic-browser:b"]);
    }

    /// The tab closed on another device archives its chat now, not at the next boot. Without the preference it stays.
    /// @covers RETIRE-02
    #[tokio::test(flavor = "multi_thread")]
    async fn a_tab_closed_elsewhere_archives_its_chat_at_once() {
        use axum::handler::Handler;
        for archives in [true, false] {
            let app = crate::wire::nodes::test_app(&format!("ui-state-close-{archives}"));
            app.ctx
                .db
                .write(move |db| {
                    db.execute_batch(
                        "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t1', 'one', 'a', 'topic:t1', 'x', 'x'), ('t2', 'two', 'b', 'topic:t2', 'x', 'x');",
                    )?;
                    db.execute(
                        "INSERT INTO ui_state (key, value, payload_version, server_seq, updated_at) VALUES (?1, ?2, 2, 1, 'x')",
                        [writes::SETTINGS_KEY, &json!({ "closeArchives": archives }).to_string()],
                    )
                })
                .await
                .expect("rows");
            let now = js::now_ms();
            let open = json!({ "panes": { "a": { "id": "a", "type": "topic", "topicId": "t1" }, "b": { "id": "b", "type": "topic", "topicId": "t2" } }, "tombstones": {} });
            let closed = json!({ "panes": { "b": { "id": "b", "type": "topic", "topicId": "t2" } }, "tombstones": { "a": now } });
            for value in [open, closed] {
                let router = app.router().with_state(app.ctx.clone());
                let mut request = Request::builder()
                    .method("PUT")
                    .uri(format!("/api/ui-state/{PANE_STORE_KEY}"))
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(value.to_string()))
                    .expect("request");
                request.extensions_mut().insert(topics_server_core::Caller::new(None, std::net::IpAddr::from([127, 0, 0, 1]), false));
                let response = Handler::call(axum::routing::any_service(router), request, ()).await;
                assert!(response.status().is_success(), "{}", response.status());
            }
            let archived: Vec<(String, bool)> = app
                .ctx
                .db
                .read(|db| db.prepare("SELECT id, COALESCE(archived, 0) FROM topics WHERE id IN ('t1', 't2') ORDER BY id")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
                .await
                .expect("topics");
            assert_eq!(archived, [("t1".to_string(), archives), ("t2".to_string(), false)]);
        }
    }

    #[test]
    fn a_closed_tab_hands_its_chat_and_terminal_on_once() {
        let db = Connection::open_in_memory().expect("memory database");
        db.execute_batch(
            "CREATE TABLE retirements (kind TEXT, ref_id TEXT, retired_at TEXT, reason TEXT, PRIMARY KEY (kind, ref_id));
             CREATE TABLE global_orchestrator_sessions (scope TEXT, topic_id TEXT);
             CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER);",
        )
        .expect("schema");
        db.execute("INSERT INTO ui_state (key, value, payload_version) VALUES (?, '{\"closeArchives\":true}', 2)", [writes::SETTINGS_KEY]).expect("settings");
        let previous = json!({ "panes": { "a": { "topicId": "t1" }, "b": { "terminalSessionId": "s1" } } });
        let next = json!({ "panes": {}, "tombstones": { "a": 1000, "b": { "at": 2000 } } });
        let found = apply_cascade(&db, &previous, &next).expect("cascade");
        assert_eq!(found, [Consequence::ArchiveTopic("t1".into()), Consequence::RetireTerminal("s1".into())]);
        assert!(apply_cascade(&db, &previous, &next).expect("again").is_empty());
    }
}
