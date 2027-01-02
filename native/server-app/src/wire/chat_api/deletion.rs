//! `server/routes/delete-chat.ts`: what «delete forever» would remove, and the
//! removal. The rules are in `topics_server_chat_api::deletion`.
//!
//! A PERSON'S GESTURE. Refused to anything that says it is not a person: the
//! server's own requests, an agent credential, a session token, a self-declared
//! agent, and a request with no browser `Origin`. The POST is also signed once a
//! person key is registered.

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Path as Segment, Request};
use axum::http::request::Parts;
use axum::http::HeaderMap;
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_attention::api::{topic_subject, AttentionStore};
use topics_server_chat::external::archive_topic;
use topics_server_chat::external::transcript_keeper::keeper_dir_for;
use topics_server_chat_api::deletion::{self, Card, CardStore, Chat, Decode, DeletionHost, FileRoots, Folders, TranscriptHomes, TrashDoor};
use topics_server_core::rusqlite::types::{Value as Sql, ValueRef};
use topics_server_core::rusqlite::{self, Connection, OpenFlags};
use topics_server_core::{dirs, js, paths, Ctx, Reply};
use topics_server_metering::machine::session_token;
use topics_server_prompt::agents::{claude_projects_home, discover_stores, read_agents, read_memory_stores_config, store_label};
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_shared::server::native_parity::claude_memory_dir;
use topics_server_worktrees::api as wt;
use topics_server_worktrees::cleanup::disk::process_env;

use super::topics::host::Host;
use super::topics::{provider_for, url_pairs};
use super::turn::{self, ServerBuilt};
use crate::wire::chat_around::person::Person;
use crate::wire::turn_ceiling;
use crate::App;

const TOKEN_TTL: Duration = Duration::from_secs(10 * 60);
const STOP_WAIT: Duration = Duration::from_secs(15);
/// Why an open question is cancelled, shown in the chat.
const DELETED_REASON: &str = "la chat e' stata eliminata"; // allow-italian: user-facing reason shown in the chat

struct Grant {
    topic_id: String,
    expires_at: Instant,
    /// What the person was shown, set by the files request.
    files: Option<HashSet<PathBuf>>,
}

/// The open confirmations, the deletions under way, and where things are.
struct Deletions {
    tokens: Mutex<HashMap<String, Grant>>,
    running: Mutex<HashSet<String>>,
    places: Places,
}

struct Places {
    folders: Folders,
    engine_home: PathBuf,
    claude_projects: PathBuf,
    bin: Bin,
}

/// Where the files of a deleted chat go.
enum Bin {
    System(TrashDoor),
    /// The folder of Topics' own Trash, where this machine has none.
    Own(PathBuf),
}

/// From the environment, as Bun reads it.
fn places(app: &App) -> Places {
    let set = |name: &str| std::env::var(name).ok().filter(|v| !v.trim().is_empty());
    let (state, home, topics_home) = (dirs::state_dir(&app.root), app.ctx.home.clone(), dirs::topics_home());
    let config_dir = set("CLAUDE_CONFIG_DIR");
    let mut media = vec![dirs::app_data_dir().join("media"), topics_home.join("media")];
    media.dedup();
    let mut claude = vec![home.join(".claude")];
    if let Some(custom) = config_dir.as_deref().map(str::trim) {
        let custom = custom.strip_prefix('~').filter(|r| r.is_empty() || r.starts_with('/')).map_or_else(|| custom.to_string(), |r| format!("{}{r}", home.display()));
        claude.push(custom.into());
    }
    claude.dedup();
    let keeper = app.ctx.db.read_blocking(|db| Ok(keeper_dir_for(db))).ok().flatten();
    let engine_home = crate::wire::context::paths(app).engine_home;
    Places {
        claude_projects: claude_projects_home(&home.to_string_lossy(), config_dir.as_deref()),
        bin: if topics_server_files::has_trash(&process_env) {
            Bin::System(Arc::new(|path: &Path| topics_server_files::move_to_trash(path)))
        } else {
            Bin::Own(wt::own_trash_dir(&process_env))
        },
        folders: Folders {
            files: FileRoots { uploads: paths::resolve(state.join("uploads")), context: paths::resolve(state.join("context-files")), media, home: home.clone(), startup: home.join("Library/LaunchAgents"), channels: engine_home.clone() },
            topic_memory: state.join("memory"),
            legacy_sessions: set("SESSIONS_DIR").map_or_else(|| dirs::app_data_dir().join("agents/main/sessions"), PathBuf::from),
            legacy_messages: state.join("messages"),
            topics_home,
            transcripts: TranscriptHomes { claude, codex: set("CODEX_HOME").map_or_else(|| home.join(".codex"), PathBuf::from), jcode: home.join(".jcode"), keeper },
        },
        engine_home,
    }
}

/// A connection apart for what the server's one writer may not do (schema, the
/// rows of a deleted chat). While it lasts the writer waits: the other writes
/// queue behind it instead of finding the file locked.
fn on_own_connection<T: Send + 'static>(ctx: &Ctx, work: impl FnOnce(&mut Connection) -> rusqlite::Result<T> + Send) -> Result<T, String> {
    let done = ctx.db.write_blocking(|writer| {
        let Some(file) = writer.path() else { return Err(rusqlite::Error::InvalidQuery) };
        let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        db.busy_timeout(Duration::from_secs(10))?;
        work(&mut db)
    });
    done.map_err(|e| e.to_string())
}

/// At boot: a server that died half way through a deletion left its watch on.
fn clear_stale_watches(ctx: &Ctx) {
    if let Err(error) = on_own_connection(ctx, deletion::clear_watches) {
        eprintln!("[delete-chat] the watches of a dead deletion stay until the next one: {error}");
    }
}

pub(super) fn install(app: &Arc<App>) {
    clear_stale_watches(&app.ctx);
    app.services.put(Arc::new(Deletions { tokens: Mutex::default(), running: Mutex::default(), places: places(app) }));
}

pub(super) fn router(app: &Arc<App>) -> Router<Ctx> {
    let serve = |files: bool| {
        let app = app.clone();
        move |ctx: Ctx, Segment(id): Segment<String>, req: Request| {
            let app = app.clone();
            async move {
                let (head, body) = req.into_parts();
                let Ok(body) = axum::body::to_bytes(body, 1024 * 1024).await else { return failed(413, "body too large") };
                // Off the async workers: the scan of a large database takes many seconds.
                let done = tokio::task::spawn_blocking(move || {
                    let host = Host::new(&app, ctx);
                    answer(&host, &head, &body, &id, files)
                });
                done.await.unwrap_or_else(|error| failed(500, &error.to_string()))
            }
        }
    };
    Router::new()
        .route("/api/topics/{id}/deletion", get(serve(false)).post(serve(false)))
        .route("/api/topics/{id}/deletion/files", get(serve(true)))
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn coded(status: u16, error: &str, code: &str) -> Response {
    Reply::json_status(status, json!({ "error": error, "code": code }))
}

/// As `json` of Bun: `no-store`, which `Reply::error` does not say.
fn failed(status: u16, error: &str) -> Response {
    Reply::json_status(status, json!({ "error": error }))
}

fn expired() -> Response {
    coded(409, "the confirmation has expired: open it again", "confirmation_required")
}

/// Does the request say it is not a person?
fn not_a_person(host: &Host, head: &Parts) -> bool {
    let header = |name: &str| head.headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
    head.extensions.get::<ServerBuilt>().is_some()
        || host.agent_auth_ok(header)
        || session_token::claimed_session_key(header("x-topics-session-key").as_deref()).is_some()
        || ["x-topics-session-token", "x-topics-agent"].iter().any(|name| head.headers.contains_key(*name))
        || (head.method != "GET" && header("origin").is_none_or(|o| o.is_empty()))
}

fn answer(host: &Host, head: &Parts, body: &Bytes, id: &str, files: bool) -> Response {
    let deletions = host.app.services.get::<Deletions>();
    let post = head.method == "POST";
    let refused = not_a_person(host, head);
    // Before the token is spent: a refusal is retried signed.
    if post && !refused {
        let target = head.uri.path_and_query().map_or("", |p| p.as_str());
        if !Person::new(&host.app, &host.ctx).own_setting("POST", target, &head.headers, body) {
            return Reply::json_status(403, Person::only_body("deleting a chat forever"));
        }
    }
    if refused {
        return coded(403, "only a person can delete a chat, from the app", "person_only");
    }
    let Some(topic) = host.topic_by_id(id) else {
        return host.failure().map_or_else(|| failed(404, "Topic not found"), |(status, why)| failed(status, &why));
    };
    if host.is_global_orchestrator_topic(id) {
        return coded(403, "the global coordinator cannot be deleted", "orchestrator_topic_invariant");
    }
    let Some(db) = host.open_reader() else { return failed(500, "the database cannot be read") };
    let work = Work { host, topic: &topic, places: &deletions.places };
    let done = match (post, files) {
        (true, _) => remove(&work, &deletions, &db, body),
        (_, true) => list_files(&work, &deletions, &db, head.uri.query().unwrap_or_default()),
        _ => preview(&work, &deletions, &db),
    };
    done.unwrap_or_else(|why| failed(500, &why))
}

fn preview(work: &Work<'_>, deletions: &Deletions, db: &Connection) -> Result<Response, String> {
    let mut said = deletion::survey(work, db, &work.chat())?;
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    said.insert("name".into(), work.topic["name"].clone());
    said.insert("token".into(), token.clone().into());
    let mut tokens = lock(&deletions.tokens);
    tokens.retain(|_, grant| grant.expires_at >= Instant::now());
    tokens.insert(token, Grant { topic_id: work.text("id").to_string(), expires_at: Instant::now() + TOKEN_TTL, files: None });
    Ok(Reply::json_status(200, Value::Object(said)))
}

fn granted<'a>(tokens: &'a mut HashMap<String, Grant>, token: &str, topic_id: &str) -> Option<&'a mut Grant> {
    tokens.get_mut(token).filter(|g| g.topic_id == topic_id && g.expires_at >= Instant::now())
}

fn list_files(work: &Work<'_>, deletions: &Deletions, db: &Connection, query: &str) -> Result<Response, String> {
    let token = url_pairs(query).into_iter().find(|(name, _)| name == "token").map(|(_, value)| value).unwrap_or_default();
    if granted(&mut lock(&deletions.tokens), &token, work.text("id")).is_none() {
        return Ok(expired());
    }
    let folders = &deletions.places.folders;
    let found = deletion::survey_files(work, db, folders, &work.chat())?;
    // Read again: the scan is long and the confirmation may have been used or dropped meanwhile.
    if let Some(grant) = lock(&deletions.tokens).get_mut(&token) {
        grant.files = Some(found.own.iter().cloned().collect());
        grant.expires_at = Instant::now() + TOKEN_TTL;
    }
    let shown = |p: &PathBuf| json!({ "name": deletion::shown_name(folders, p), "folder": deletion::shown_folder(folders, p) });
    let because = |p: &PathBuf, reason: &str| {
        let mut file = shown(p);
        file["reason"] = reason.into();
        file
    };
    let own: Vec<Value> = found.own.iter().map(shown).collect();
    let mut shared: Vec<Value> = found.shared.iter().map(shown).collect();
    shared.extend(found.startup.iter().map(|p| because(p, "startup")));
    shared.extend(found.broken_links.iter().map(|p| because(p, "brokenLink")));
    Ok(Reply::json_status(200, json!({ "files": own, "sharedFiles": shared })))
}

/// The chat is being deleted until this is dropped.
struct Running<'a>(&'a Deletions, String);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        lock(&self.0.running).remove(&self.1);
    }
}

fn remove(work: &Work<'_>, deletions: &Deletions, db: &Connection, body: &Bytes) -> Result<Response, String> {
    let body: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let (id, token) = (work.text("id"), body["token"].as_str().unwrap_or_default());
    // Before anything is stopped: its row and transcript would go while it works.
    let working = deletion::subagents(db, work.text("sessionKey")).map_err(|e| e.to_string())?.1;
    let listed = granted(&mut lock(&deletions.tokens), token, id).is_some_and(|g| g.files.is_some());
    if listed && working > 0 {
        return Ok(coded(409, "a sub-agent of this chat is still working", "subagents_running"));
    }
    // Without the files request nothing was listed, so nothing was confirmed.
    let confirmed = {
        let mut tokens = lock(&deletions.tokens);
        let listed = granted(&mut tokens, token, id).is_some_and(|g| g.files.is_some());
        if listed { tokens.remove(token).and_then(|g| g.files) } else { None }
    };
    let Some(confirmed) = confirmed else { return Ok(expired()) };
    if !lock(&deletions.running).insert(id.to_string()) {
        return Ok(coded(409, "this chat is already being deleted", "already_running"));
    }
    let _running = Running(deletions, id.to_string());
    let ticked: Vec<(String, String)> = body["cards"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| Some((c["storeId"].as_str()?.to_string(), c["file"].as_str()?.to_string())))
        .collect();
    if let Err(outcome) = deletion::delete_forever(work, db, &deletions.places.folders, &work.chat(), &ticked, &confirmed) {
        let mut said = json!({ "error": "the chat was not deleted", "code": "delete_incomplete" });
        if let (Some(said), Value::Object(outcome)) = (said.as_object_mut(), outcome) {
            said.extend(outcome);
        }
        return Ok(Reply::json_status(500, said));
    }
    work.host.broadcast(json!({ "type": "topic:deleted", "topicId": id, "sessionKey": work.text("sessionKey") }));
    Ok(Reply::json_status(200, json!({ "ok": true })))
}

/// The column whole, however large: a cut one would hide who names a file.
fn decode(value: ValueRef<'_>) -> Result<Option<String>, String> {
    match value {
        // Bytes of some other kind are read as they are.
        ValueRef::Blob(bytes) => Ok(topics_server_db::decode_col(&Sql::Blob(bytes.to_vec())).unwrap_or_else(|_| Some(String::from_utf8_lossy(bytes).into_owned()))),
        // Not `Value::from`, which panics on a text that is not UTF-8.
        ValueRef::Text(bytes) => Ok(Some(String::from_utf8_lossy(bytes).into_owned())),
        ValueRef::Null | ValueRef::Integer(_) | ValueRef::Real(_) => Ok(None),
    }
}

/// One chat, with the services that hold a piece of it.
struct Work<'a> {
    host: &'a Host,
    topic: &'a Value,
    places: &'a Places,
}

impl Work<'_> {
    fn text(&self, key: &str) -> &str {
        self.topic[key].as_str().unwrap_or_default()
    }

    fn chat(&self) -> Chat<'_> {
        let id = self.text("id");
        let context = self.topic["browserState"]["contextId"].as_str().unwrap_or(id);
        Chat { id, session_key: self.text("sessionKey"), browser_context: (context == id).then_some(id) }
    }
}

impl Work<'_> {
    fn streaming(&self) -> bool {
        let prompt = self.host.app.services.find::<PromptService>();
        prompt.is_some_and(|p| p.streams().is_streaming(self.text("sessionKey")).is_some())
    }
}

impl DeletionHost for Work<'_> {
    fn decode(&self) -> Decode {
        decode
    }

    fn trash(&self) -> TrashDoor {
        match &self.places.bin {
            Bin::System(door) => door.clone(),
            // Asked for twice it is still one entry: it is found by the chat.
            Bin::Own(dir) => {
                let (dir, chat, title) = (dir.clone(), self.text("id").to_string(), self.text("name").to_string());
                Arc::new(move |path: &Path| wt::move_to_chat_entry(path, &dir, &chat, &title, js::now_ms()))
            }
        }
    }

    fn own_trash(&self) -> bool {
        matches!(self.places.bin, Bin::Own(_))
    }

    fn begin_watch(&self) -> Result<i64, String> {
        let now = js::now_ms();
        let (started, stale) = (js::iso_time(now), js::iso_time(now - 3_600_000));
        on_own_connection(&self.host.ctx, |db| deletion::begin_watch(db, &started, &stale))
    }

    fn end_watch(&self, id: i64) {
        if let Err(error) = on_own_connection(&self.host.ctx, |db| deletion::end_watch(db, id)) {
            eprintln!("[delete-chat] the watch {id} stays until the next deletion: {error}");
        }
    }
    fn turn_running(&self) -> bool {
        let ceiling = turn_ceiling::door(&self.host.app).and_then(|d| d.ceiling().cloned());
        self.streaming() || ceiling.is_some_and(|c| c.is_queued(self.text("sessionKey")))
    }

    fn stop_work(&self) -> Result<(), String> {
        let (app, key) = (&self.host.app, self.text("sessionKey"));
        if let Some(asks) = app.services.find::<AskUserBridge>() {
            asks.cancel_ask(key, Some(DELETED_REASON));
        }
        let runtime = Handle::current();
        if self.streaming() {
            // `send-now` stops this turn only: the child chats keep working, detached.
            let body = json!({ "sessionKey": key, "cause": "send-now" }).to_string();
            runtime.block_on(turn::abort(app.clone(), HeaderMap::new(), true, None, Bytes::from(body)));
        }
        topics_server_chat::ports::ArchiveHost::stop_processes(&self.host, self.text("id"));
        // Kills the engine's process: left alive it would write its transcript back.
        // An engine that is not configured any more has no process to kill.
        let owner = app.services.find::<Registry>().and_then(|r| r.session_owner(key));
        if let Some(engine) = owner.or_else(|| provider_for(app, Some(self.topic))) {
            runtime.block_on(engine.reset_session(key)).map_err(|e| e.0)?;
        }
        let since = Instant::now();
        while self.turn_running() && since.elapsed() < STOP_WAIT {
            std::thread::sleep(Duration::from_millis(100));
        }
        Ok(())
    }

    fn memory_stores(&self) -> Result<Vec<CardStore>, String> {
        let home = self.host.ctx.home.to_string_lossy().into_owned();
        let expand = |path: &str| match path.strip_prefix('~') {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{home}{rest}"),
            _ => path.to_string(),
        };
        let agents = read_agents(&self.places.engine_home, expand)?;
        let config = read_memory_stores_config(&self.places.engine_home)?;
        let stores = discover_stores(&agents, &self.places.claude_projects, &config);
        Ok(stores
            .into_iter()
            .map(|s| CardStore {
                label: store_label(&s.id, s.kind, s.owner_agent_id.as_deref()),
                id: s.id,
                path: s.path.into(),
                cards: s.cards.into_iter().map(|c| Card { file: c.file, name: c.name, description: c.description }).collect(),
            })
            .collect())
    }

    fn memory_home(&self) -> Option<PathBuf> {
        let prompt = self.host.app.services.find::<PromptService>()?;
        let context = prompt.context_ports();
        let cwd = context.resolve_topic_cwd(&context.topic_by_id(self.text("id"))?)?;
        Some(claude_memory_dir(&cwd, &self.host.ctx.home.to_string_lossy()).into())
    }

    fn session_token_file(&self) -> PathBuf {
        session_token::session_token_path(&self.places.folders.topics_home, self.text("sessionKey"))
    }

    fn close_chat(&self) -> Result<(), String> {
        let mut host = Host::new(&self.host.app, self.host.ctx.clone());
        host.retirement_reason = "delete";
        let closed = archive_topic::archive_topic_fully(&&host, self.text("id"), &js::iso_time(js::now_ms()))?;
        closed.purge_error.or_else(|| host.failure().map(|(_, why)| why)).map_or(Ok(()), Err)
    }

    fn forget(&self) {
        let (services, id) = (&self.host.app.services, self.text("id"));
        if let Some(attention) = services.find::<Mutex<AttentionStore>>() {
            lock(&attention).forget(&topic_subject(id));
        }
        if let Some(prompt) = services.find::<PromptService>() {
            prompt.snapshots.clear(Some(id));
        }
        let project = self.text("projectPath");
        if !project.is_empty() {
            topics_server_projects::drop_turn_checkpoints(project, self.text("sessionKey"));
        }
    }

    fn remove_rows(&self) -> Result<(), String> {
        on_own_connection(&self.host.ctx, |db| deletion::remove_rows(db, self.text("sessionKey"), self.text("id"), &js::iso_time(js::now_ms())))
    }
}
