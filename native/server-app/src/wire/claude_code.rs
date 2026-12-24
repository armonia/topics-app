//! `native/server-claude-code` in the server without Bun: the session tracker
//! with its routes and sweeps, the broker client and the Claude API provider.
//!
//! What it takes from other areas is looked up in the registry when used:
//! - `Mutex<AttentionStore>` (`topics_server_attention::api`): the attention area.
//! - [`TrackerImportSink`]: whoever wires the chat thread (`server-prompt`).
//! - [`TerminalHookSink`]: the terminals area.
//!
//! `claude-code` itself (`server/providers/claude-code.ts`) is not translated:
//! `server-claude-code/src/engine` is empty, so [`build_provider`] refuses it.
//!
//! Routes this area leaves to others: `/api/transcripts/import` (`server-mcp`),
//! `/api/topics/adopt-claude` and `/resumable-sessions` (`server-chat-api`),
//! `/api/external-sessions` (`server-chat`).

use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use axum::body::Bytes;
use axum::extract::Path as UrlPath;
use axum::http::{header, HeaderMap};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Map, Value};
use tokio::runtime::Handle;
use topics_server_agents_around::agents::background_bash_record::BashRecords;
use topics_server_agents_around::agents::delegation_policy::{delegation_hook_script, DELEGATION_NUDGE};
use topics_server_agents_around::agents::hook_order::{self, HookOrderVerdict};
use topics_server_agents_around::agents::jsonl_tail_window;
use topics_server_agents_around::agents::thinking_generation::{thinking_generation_of, ThinkingGeneration};
use topics_server_attention::api as attention;
use topics_server_chat::checks::{topics_hook_script as scripts, topics_hook_script::WORKTREE_HOOK_SCRIPT};
use topics_server_chat::external::claude_transcript_path::claude_project_dir_name;
use topics_server_chat::external::transcript_fork::{find_fork_continuation, FindForkOptions};
use topics_server_chat::ports::HookScriptHost;
use topics_server_claude_code::api::{Error, IngestResult, SessionState, SessionTracker};
use topics_server_claude_code::bridge::client::{AiBridgeClient, ClientConfig};
use topics_server_claude_code::bridge::daemon_argv::Launch;
use topics_server_claude_code::ports::bridge::BridgeHost;
use topics_server_claude_code::ports::provider::{ClaudeSettings, PromptShaping};
use topics_server_claude_code::ports::session::*;
use topics_server_claude_code::provider::anthropic_http::ReqwestHttp;
use topics_server_claude_code::provider::api_adapter::{api_config, ClaudeApiAdapter};
use topics_server_claude_code::provider::claude_api::{ApiDeps, ChatMessage, ClaudeApiProvider, SdkEnv};
use topics_server_claude_code::session::hook_token::{hook_token_path, legacy_hook_token_paths, resolve_hook_token};
use topics_server_claude_code::session::jsval;
use topics_server_claude_code::session::tracker::{frame_state, system_clock, Deps, Options, TokioScheduler, Tracker};
use topics_server_claude_code::turn::wake_source::read_monitor_end;
use topics_server_core::{dirs, Ctx, Reply};
use topics_server_mcp::transcript::parse_transcript_delta;
use topics_server_providers::api::{ChatMessage as ServerMessage, ChatRole, Provider};
use topics_server_providers::core::history::normalize_alternating;
use topics_server_providers::openai::prompt_cache::{apply_prompt_cache, PromptCacheMode};
use topics_server_providers::registry::config::ProviderConfig;
use topics_server_system_around::security::small::{bearer_matches, is_loopback_host};

use crate::App;

/// Where the import sweep writes. Put in the registry by the owner of the chat
/// thread; without it the sweep is not armed.
#[allow(dead_code)]
pub(crate) struct TrackerImportSink(pub Arc<dyn ImportSink>);

/// What a Claude Code hook tells the terminals (`routes/terminal.ts`).
pub(crate) trait TerminalHooks: Send + Sync {
    /// `noteClaudeHookSession`
    fn note_hook_session(&self, claude_session_id: &str);
    /// `noteSubAgentStopHook`
    fn note_sub_agent_stop(&self, claude_session_id: &str);
    /// `autoNameClaudeSession`
    fn auto_name(&self, claude_session_id: &str, transcript_path: Option<&str>);
}

#[allow(dead_code)]
pub(crate) struct TerminalHookSink(pub Arc<dyn TerminalHooks>);

/// The Bash calls the hooks reported, for whoever freezes background shells.
pub(crate) struct HookBashRecords(pub Mutex<BashRecords>);

/// The Claude API providers built here, so their credentials can be replaced in place.
#[derive(Default)]
struct ApiProviders(Mutex<Vec<(Weak<dyn Provider>, Weak<ClaudeApiProvider>)>>);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

/// Says once that a neighbour is missing.
fn not_wired(what: &'static str) {
    static SAID: Mutex<Vec<&str>> = Mutex::new(Vec::new());
    let mut said = lock(&SAID);
    if !said.contains(&what) {
        said.push(what);
        eprintln!("[claude-code] not wired: {what}");
    }
}

// ---------------------------------------------------------------- attention

type Store = Mutex<attention::AttentionStore>;
type Emptied = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Clone)]
struct Attention {
    app: Weak<App>,
    /// The tracker's observer, handed to the store in `start`.
    emptied: Arc<Mutex<Option<Emptied>>>,
}

impl Attention {
    fn store(&self) -> Option<Arc<Store>> {
        let found = self.app.upgrade()?.services.find::<Store>();
        if found.is_none() {
            not_wired("topics_server_attention::api::AttentionStore");
        }
        found
    }

    fn observe(&self) {
        let (Some(store), Some(observer)) = (self.store(), lock(&self.emptied).clone()) else { return };
        lock(&store).observe_tasks_emptied(Some(Box::new(move |subject| observer(subject))));
    }
}

struct MonitorWords;

impl topics_server_attention::ports::MonitorEnds for MonitorWords {
    fn is_monitor_end(&self, summary: &str) -> bool {
        read_monitor_end(summary).is_some()
    }
}

fn state_value(state: &SessionState) -> Value {
    serde_json::to_value(state).unwrap_or(Value::Null)
}

struct Ends {
    attention: Attention,
    ends: attention::TranscriptEnds,
}

impl TranscriptEnds for Ends {
    fn read(&mut self, subject: &str, line: &str, at: i64, late: bool) {
        if let Some(store) = self.attention.store() {
            self.ends.read(&mut lock(&store), &MonitorWords, subject, line, at, late);
        }
    }
    fn expire(&mut self, subject: &str, state: &SessionState, now: i64) {
        if let Some(store) = self.attention.store() {
            self.ends.expire(&mut lock(&store), subject, &state_value(state), now);
        }
    }
    fn emptied(&mut self, subject: &str, at: i64) {
        self.ends.emptied(subject, at)
    }
    fn woke(&mut self, subject: &str) {
        self.ends.woke(subject)
    }
    fn drained(&mut self, subject: &str, now: i64) -> bool {
        self.ends.drained(subject, now)
    }
    fn parked(&mut self, subject: &str) {
        self.ends.parked(subject)
    }
}

impl topics_server_claude_code::ports::session::Attention for Attention {
    fn counting_tasks(&self, subject: &str) -> u64 {
        self.store().map_or(0, |s| lock(&s).counting_tasks(subject) as u64)
    }
    fn observe_tasks_emptied(&self, observer: Box<dyn Fn(&str) + Send + Sync>) {
        *lock(&self.emptied) = Some(Arc::from(observer));
    }
    fn process_ended_crash(&self, subject: &str) -> Result<(), Error> {
        let store = self.store().ok_or_else(|| Error("not wired: topics_server_attention::api::AttentionStore".into()))?;
        lock(&store).process_ended(subject, &attention::ProcessEnd { cause: "crash".into(), ..Default::default() });
        Ok(())
    }
    fn remove_monitor_tasks(&self, subject: &str) -> bool {
        self.store().is_some_and(|s| lock(&s).apply_task_changes(subject, &[attention::TaskChange::RemoveKind { kind: "monitor".into() }]))
    }
    fn hook_tasks(&self, subject: &str, payload: &Value, at: i64) {
        if let Some(store) = self.store() {
            attention::hook_tasks(&mut lock(&store), Some(subject), payload, at);
        }
    }
    fn sync_attention(&self, subject: &str, prev: &SessionState, next: &SessionState, event: Option<&str>, terminal: bool, at: i64) {
        if let Some(store) = self.store() {
            attention::sync_attention(&mut lock(&store), Some(subject), &state_value(prev), &state_value(next), event, terminal, at);
        }
    }
    fn transcript_turn_started(&self, subject: &str, prev: &SessionState) {
        if let Some(store) = self.store() {
            attention::transcript_turn_started(&mut lock(&store), subject, &state_value(prev));
        }
    }
    fn transcript_ends(&self) -> Box<dyn TranscriptEnds> {
        Box::new(Ends { attention: self.clone(), ends: Default::default() })
    }
}

// ---------------------------------------------------------------- hook order

struct Ordering;

fn use_id(raw: Option<&Value>) -> Option<String> {
    raw.filter(|v| jsval::truthy(v)).map(|v| jsval::string(Some(v)))
}

struct Order(hook_order::HookOrder);

impl HookOrder for Order {
    fn admit(&mut self, sid: &str, event: &str, tool_use_id: Option<&Value>, at: i64) -> Verdict {
        match self.0.admit(sid, event, use_id(tool_use_id).as_deref(), at as f64) {
            HookOrderVerdict::InOrder => Verdict::InOrder,
            HookOrderVerdict::Stale => Verdict::Stale,
            HookOrderVerdict::FinishedCall => Verdict::FinishedCall,
        }
    }
    fn opened(&mut self, sid: &str, at: i64) -> bool {
        self.0.opened(sid, at as f64)
    }
}

impl HookOrdering for Ordering {
    fn event_time(&self, fired_at: Option<&Value>, arrived_at: i64) -> i64 {
        hook_order::hook_event_time(fired_at.unwrap_or(&Value::Null), arrived_at as f64) as i64
    }
    fn dedup_key(&self, sid: &str, event: &str, tool_use_id: Option<&Value>) -> String {
        hook_order::hook_dedup_key(sid, event, use_id(tool_use_id).as_deref())
    }
    fn order(&self) -> Box<dyn HookOrder> {
        Box::new(Order(Default::default()))
    }
}

// ---------------------------------------------------------------- transcripts

struct TranscriptFiles;

impl Transcripts for TranscriptFiles {
    fn read_tail_window(&self, path: &str, from: u64, size: u64) -> Result<TailWindow, Error> {
        let io = |e: std::io::Error| Error(e.to_string());
        let mut file = File::open(path).map_err(io)?;
        let w = jsonl_tail_window::read_tail_window(&mut file, from, size, None, None).map_err(io)?;
        if let Some(skipped) = w.skipped_bytes {
            eprintln!("[tail-window] skipped a line of {skipped} bytes in {path}");
        }
        Ok(TailWindow { lines: w.lines, consumed_bytes: w.consumed_bytes, held_bytes: w.held_bytes })
    }
    fn note_big_tail_read(&self, path: &str, held_bytes: u64) {
        if let Some(note) = jsonl_tail_window::big_tail_read_note(path, held_bytes) {
            println!("{note}");
        }
    }
    fn find_fork_continuation(
        &self,
        current_path: &str,
        consumed_bytes: u64,
        is_path_taken: &dyn Fn(&str) -> bool,
        skip: &dyn Fn(&str, f64) -> bool,
    ) -> Result<ForkResult, Error> {
        let found = find_fork_continuation(&FindForkOptions {
            current_path: Path::new(current_path),
            consumed_bytes,
            is_path_taken: Some(is_path_taken),
            skip: Some(skip),
            max_candidates: None,
            max_scan_bytes: None,
            divergence_run: None,
        })
        .map_err(Error)?;
        Ok(ForkResult {
            found: found.found.map(|f| ForkFound { session_id: f.session_id, path: f.path, offset: f.offset as u64, matched: f.matched as u64 }),
            rejected: found.rejected.into_iter().map(|r| (r.path, r.mtime_ms)).collect(),
        })
    }
    fn parse_transcript_delta(&self, text: &str, parent_id: Option<&str>) -> Delta {
        let delta = parse_transcript_delta(text, parent_id);
        let word = |v: &Value| v.as_str().unwrap_or_default().to_owned();
        let resolutions = delta.resolutions.iter().map(|r| ToolResolution { tool_use_id: word(&r["toolUseId"]), result: word(&r["result"]), is_error: r["isError"] == true });
        Delta { resolutions: resolutions.collect(), messages: delta.messages }
    }
    fn claude_project_dir_name(&self, cwd: &str) -> String {
        claude_project_dir_name(cwd)
    }
}

// ---------------------------------------------------------------- import, host

struct Sink(Weak<App>);

impl Sink {
    fn neighbour(&self) -> Result<Arc<TrackerImportSink>, Error> {
        self.0.upgrade().and_then(|app| app.services.find::<TrackerImportSink>()).ok_or_else(|| Error("not wired: server-prompt::thread::Thread::append_imported_messages".into()))
    }
}

impl ImportSink for Sink {
    fn last_message_id(&self, session_key: &str) -> Result<Option<String>, Error> {
        self.neighbour()?.0.last_message_id(session_key)
    }
    fn append_messages(&self, session_key: &str, messages: &[Value]) -> Result<(), Error> {
        self.neighbour()?.0.append_messages(session_key, messages)
    }
    fn resolve_tool_result(&self, session_key: &str, resolution: &ToolResolution) -> Result<(), Error> {
        self.neighbour()?.0.resolve_tool_result(session_key, resolution)
    }
    fn topic_id_for_session_key(&self, session_key: &str) -> Result<Option<String>, Error> {
        self.neighbour()?.0.topic_id_for_session_key(session_key)
    }
    fn announce_thread_changed(&self, session_key: &str) -> Result<(), Error> {
        self.neighbour()?.0.announce_thread_changed(session_key)
    }
}

struct TrackerHost(Ctx);

impl TrackerHost {
    fn id(&self, sql: &'static str, key: &str) -> Option<String> {
        let key = key.to_owned();
        let found = self.0.db.read_blocking(move |c| match c.query_row(sql, [key], |r| r.get::<_, String>(0)) {
            Ok(id) => Ok(Some(id)),
            Err(topics_server_core::rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(error) => Err(error),
        });
        found.unwrap_or_else(|e| {
            eprintln!("[claude-session-tracker] subject lookup: {e}");
            None
        })
    }
}

impl Host for TrackerHost {
    // `pty_idle_ms` and `is_session_locally_driven` keep their defaults: the pty
    // table belongs to the terminals, and nothing here drives a chat locally.
    fn attention_subject(&self, session_key: Option<&str>, claude_session_id: &str) -> Option<String> {
        Some(match session_key.filter(|k| !k.is_empty()) {
            Some(key) => self.id("SELECT id FROM topics WHERE session_key = ?", key).map_or_else(|| format!("session:{key}"), |id| attention::topic_subject(&id)),
            None => self
                .id("SELECT id FROM terminal_sessions WHERE claude_session_id = ? LIMIT 1", claude_session_id)
                .map_or_else(|| format!("claude:{claude_session_id}"), |id| attention::terminal_subject(&id)),
        })
    }
}

// ---------------------------------------------------------------- broker

struct ServerBridge {
    state_dir: PathBuf,
}

impl BridgeHost for ServerBridge {
    fn augment_path(&self) -> String {
        not_wired("augmentPath (server/utils/path-env.ts) for the ai-bridge daemon");
        std::env::var("PATH").unwrap_or_default()
    }
    fn state_dir(&self) -> PathBuf {
        self.state_dir.clone()
    }
    fn env_data_dir(&self) -> Option<String> {
        ["DATA_DIR", "TOPICS_DATA_DIR"].iter().find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()))
    }
    fn register_fleet_socket(&self, _socket_path: &str) {
        not_wired("registerFleetSocket (server-usage)");
    }
}

/// The daemon: our binary next to the server, else Bun's script under `node`.
/// Never the server binary itself: it does not take the daemon flag, and would
/// start a second server.
fn daemon_launch(root: &Path) -> Option<Launch> {
    let sibling = std::env::current_exe().ok()?.with_file_name(if cfg!(windows) { "topics-ai-bridge.exe" } else { "topics-ai-bridge" });
    if sibling.is_file() {
        return Some(Launch { cmd: sibling.to_string_lossy().into_owned(), args: Vec::new() });
    }
    let script = root.join("server").join("ai-bridge.mjs");
    script.is_file().then(|| Launch { cmd: "node".into(), args: vec![script.to_string_lossy().into_owned()] })
}

// ---------------------------------------------------------------- services

struct Wired {
    tracker: Tracker,
    attention: Attention,
    hook_token: std::sync::OnceLock<String>,
}

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(HookBashRecords(Mutex::default())));
    app.services.put(Arc::new(ApiProviders::default()));
    match daemon_launch(&app.root) {
        Some(launch) => {
            let host = ServerBridge { state_dir: dirs::state_dir(&app.root) };
            app.services.put(Arc::new(AiBridgeClient::new(ClientConfig::for_server(&host, launch))));
        }
        None => not_wired("the ai-bridge daemon (no topics-ai-bridge binary and no server/ai-bridge.mjs)"),
    }
    let Ok(runtime) = Handle::try_current() else {
        eprintln!("[claude-code] no tokio runtime: the session tracker is not built");
        return;
    };
    let attention = Attention { app: Arc::downgrade(app), emptied: Arc::default() };
    let deps = Deps {
        db: app.ctx.db.clone(),
        runtime: runtime.clone(),
        frames: Arc::new(app.ctx.events.clone()),
        scheduler: Arc::new(TokioScheduler(runtime)),
        now: system_clock(),
        attention: Arc::new(attention.clone()),
        hooks: Arc::new(Ordering),
        transcripts: Arc::new(TranscriptFiles),
        host: Arc::new(TrackerHost(app.ctx.clone())),
        import_sink: Some(Arc::new(Sink(Arc::downgrade(app)))),
    };
    let tracker = Tracker::new(deps, Options::new(app.ctx.home.to_string_lossy().into_owned()));
    // For the neighbours that park, feed or read sessions.
    app.services.put(Arc::new(tracker.clone()));
    app.services.put(Arc::new(Wired { tracker, attention, hook_token: Default::default() }));
}

pub fn start(app: &Arc<App>) {
    let Some(wired) = app.services.find::<Wired>() else { return };
    wired.attention.observe();
    let tracker = wired.tracker.clone();
    tokio::task::spawn_blocking(move || tracker.recover_from_jsonl(None));
    wired.tracker.start_reaper(None);
    wired.tracker.start_jsonl_tail(None);
    if app.services.find::<TrackerImportSink>().is_some() {
        wired.tracker.start_import_sweep(None);
    } else {
        not_wired("the import sweep of adopted sessions (no TrackerImportSink)");
    }
}

// ---------------------------------------------------------------- routes

struct ScriptFiles;

impl HookScriptHost for ScriptFiles {
    fn claude_worktree_hooks(&self) -> String {
        String::new()
    }
    fn write_file_atomic(&self, path: &Path, content: &str, mode: u32) -> Result<(), String> {
        let write = || -> std::io::Result<()> {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let staged = path.with_extension(format!("tmp-{}", std::process::id()));
            std::fs::write(&staged, content)?;
            #[cfg(unix)]
            std::fs::set_permissions(&staged, std::os::unix::fs::PermissionsExt::from_mode(mode))?;
            #[cfg(not(unix))]
            let _ = mode;
            std::fs::rename(&staged, path)
        };
        write().map_err(|e| e.to_string())
    }
}

/// `getOrCreateHookToken`: the token, and next to it the scripts the CLI runs.
fn boot_hook_files(app: &App) -> String {
    let home = dirs::topics_home();
    let claude_dir = app.ctx.home.join(".claude");
    let token = resolve_hook_token(&hook_token_path(&home), &legacy_hook_token_paths(&claude_dir));
    let files = [
        (scripts::hook_script_path(&home), scripts::POST_HOOK_SCRIPT.to_owned()),
        (scripts::delegation_hook_path(&home), delegation_hook_script(DELEGATION_NUDGE)),
        (scripts::worktree_hook_path(&home), WORKTREE_HOOK_SCRIPT.to_owned()),
    ];
    for (path, content) in files {
        if let Err(error) = scripts::write_hook_script(&path, &content, &ScriptFiles) {
            eprintln!("[claude-hooks] Failed to write the hook script {error}");
            break;
        }
    }
    token
}

fn refused(status: u16, message: &str) -> Response {
    eprintln!("[Warn {status}] {message}");
    Reply::error(status, message)
}

fn result_kind(result: &IngestResult) -> &'static str {
    match result {
        IngestResult::Ok { .. } => "ok",
        IngestResult::UnknownSession(_) => "unknown-session",
        IngestResult::RateLimited(_) => "rate-limited",
        IngestResult::Duplicate(_) => "duplicate",
        IngestResult::Stale(_) => "stale",
        IngestResult::UnknownEvent(_) => "unknown-event",
    }
}

fn ingest(app: &App, wired: &Wired, event: String, headers: &HeaderMap, body: &[u8]) -> Response {
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    if !is_loopback_host(header("host")) {
        return refused(403, "claude-hooks endpoint is localhost-only");
    }
    if !bearer_matches(header(header::AUTHORIZATION.as_str()), wired.hook_token.get().map(String::as_str)) {
        return refused(401, "Invalid hook token");
    }
    // A body that does not parse reads as `null`; an array is an object with no keys of interest.
    let mut payload = match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(map)) => map,
        Ok(Value::Array(_)) => Map::new(),
        _ => return refused(400, "Body must be a JSON object"),
    };
    let arrived_at = topics_server_core::js::now_ms();
    let stamp = header("x-topics-hook-fired-at").map_or(Value::Null, Value::from);
    let fired_at = Ordering.event_time(Some(&stamp), arrived_at);
    let session_id = ["session_id", "sessionId"].iter().find_map(|k| payload.get(*k).filter(|v| !v.is_null()).cloned()).unwrap_or_else(|| json!(""));
    payload.insert("hook_event_name".into(), json!(event));
    payload.insert("session_id".into(), session_id.clone());
    payload.insert("fired_at".into(), json!(fired_at));
    if !jsval::truthy(&session_id) {
        return refused(400, "Missing session_id in payload");
    }
    let sid = jsval::string(Some(&session_id));
    let payload = Value::Object(payload);
    let text = |key: &str| payload.get(key).and_then(Value::as_str);

    if let Some(records) = app.services.find::<HookBashRecords>() {
        let (tool, input, call, now) = (text("tool_name"), &payload["tool_input"], text("tool_use_id"), fired_at as f64);
        match event.as_str() {
            "PreToolUse" => lock(&records.0).note(&sid, tool, input, now, call),
            "PostToolUse" => lock(&records.0).end(&sid, tool, input, call, now),
            "SessionEnd" => lock(&records.0).forget(&sid),
            _ => {}
        }
    }
    let terminals = app.services.find::<TerminalHookSink>();
    if terminals.is_none() {
        not_wired("noteClaudeHookSession/noteSubAgentStopHook/autoNameClaudeSession (routes/terminal.ts)");
    }
    // Before the hook lands: a `/clear` moves the pane to the new session id.
    if let Some(t) = &terminals {
        t.0.note_hook_session(&sid);
    }
    let result = wired.tracker.ingest_hook(&payload, Some(arrived_at));
    if let Some(t) = &terminals {
        if event == "Stop" {
            t.0.note_sub_agent_stop(&sid);
        }
        if event == "UserPromptSubmit" || event == "Stop" {
            t.0.auto_name(&sid, text("transcript_path"));
        }
    }
    Reply::json(json!({ "ok": true, "result": result_kind(&result) }))
}

/// The snapshot of `GET /api/claude-sessions`, keys in Bun's order.
fn summary(state: &SessionState) -> Value {
    let mut all = state_value(state);
    let keys = ["sessionKey", "claudeSessionId", "phase", "phaseUpdatedAt", "rev", "pendingApproval", "lastTool", "lastHookAt", "error", "updatedAt", "jsonlPath", "jsonlOffset"];
    let mut out = Map::new();
    for key in keys {
        if let Some(value) = all.as_object_mut().and_then(|m| m.remove(key)) {
            out.insert(key.to_owned(), value);
        }
    }
    Value::Object(out)
}

/// Off the async threads: the tracker reads files and writes under its lock.
async fn blocking(work: impl FnOnce() -> Response + Send + 'static) -> Response {
    tokio::task::spawn_blocking(work).await.unwrap_or_else(|e| Reply::error(500, &e.to_string()))
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let Some(wired) = app.services.find::<Wired>() else { return Router::new() };
    wired.hook_token.get_or_init(|| boot_hook_files(app));
    let (hooked, hooks) = (Arc::downgrade(app), wired.clone());
    let (all, one) = (wired.tracker.clone(), wired.tracker.clone());
    let mut router = Router::new()
        .route(
            "/api/claude-hooks/{event}",
            post(move |UrlPath(event): UrlPath<String>, headers: HeaderMap, body: Bytes| async move {
                let Some(app) = hooked.upgrade() else { return Reply::error(500, "the server is stopping") };
                blocking(move || ingest(&app, &hooks, event, &headers, &body)).await
            }),
        )
        .route(
            "/api/claude-sessions",
            get(move || blocking(move || Reply::json(json!({ "sessions": all.list_sessions().iter().map(summary).collect::<Vec<_>>() })))),
        )
        .route(
            "/api/claude-sessions/by-key/{session_key}",
            get(move |UrlPath(key): UrlPath<String>| {
                blocking(move || match one.get_session_by_key(&key) {
                    Some(session) => Reply::json(json!({ "session": frame_state(&session) })),
                    None => refused(404, "No Claude session for this sessionKey"),
                })
            }),
        );
    // `routes/e2e.ts`: one reaper pass with its clock in the future.
    if std::env::var("TOPICS_E2E").is_ok_and(|v| v == "1") {
        let reaper = wired.tracker.clone();
        router = router.route(
            "/api/test/claude-sessions/reap",
            post(move |body: Bytes| {
                let ahead = serde_json::from_slice::<Value>(&body).ok().and_then(|b| b["aheadMs"].as_f64()).filter(|a| *a >= 0.0).unwrap_or(0.0);
                blocking(move || Reply::json(json!({ "ok": true, "changed": reaper.reap_once(Some(topics_server_core::js::now_ms().saturating_add(ahead as i64))) })))
            }),
        );
    }
    router
}

// ---------------------------------------------------------------- providers

struct Settings(Ctx);

impl Settings {
    fn row(&self) -> Map<String, Value> {
        self.0.db.read_blocking(topics_server_prefs::settings::read).unwrap_or_else(|e| {
            eprintln!("[claude] app settings: {e}");
            Map::new()
        })
    }
}

impl ClaudeSettings for Settings {
    fn claude_model(&self) -> Option<String> {
        let set = self.row().get("claudeModel").and_then(Value::as_str).filter(|v| !v.is_empty()).map(str::to_owned);
        set.or_else(|| std::env::var("CLAUDE_MODEL").ok().filter(|v| !v.is_empty()))
    }
    fn claude_max_tokens(&self) -> Option<f64> {
        if let Some(set) = self.row().get("claudeMaxTokens").and_then(Value::as_f64) {
            return Some(set);
        }
        // `parseInt`: the leading integer, else NaN.
        let env = std::env::var("CLAUDE_MAX_TOKENS").ok().filter(|v| !v.is_empty())?;
        let text = env.trim_start();
        let digits = text.char_indices().take_while(|(i, c)| c.is_ascii_digit() || (*i == 0 && (*c == '-' || *c == '+'))).count();
        Some(text.get(..digits).and_then(|d| d.parse().ok()).unwrap_or(f64::NAN))
    }
}

struct Shaping;

impl PromptShaping for Shaping {
    fn apply_prompt_cache(&self, params: &mut Value, one_shot: bool) {
        apply_prompt_cache(params, if one_shot { PromptCacheMode::OneShot } else { PromptCacheMode::Conversation });
    }
    fn normalize_alternating(&self, messages: &[ChatMessage]) -> Vec<ChatMessage> {
        let out: Vec<ServerMessage> = messages
            .iter()
            .map(|m| ServerMessage { role: if m.role == "assistant" { ChatRole::Assistant } else { ChatRole::User }, content: m.content.clone() })
            .collect();
        normalize_alternating(&out)
            .into_iter()
            .map(|m| ChatMessage { role: if m.role == ChatRole::Assistant { "assistant" } else { "user" }.into(), content: m.content })
            .collect()
    }
    fn is_legacy_thinking(&self, model: &str) -> bool {
        thinking_generation_of(model) == ThinkingGeneration::Legacy
    }
}

/// `updateConfig` on a provider built here; `false` when it is not one.
#[allow(dead_code)]
pub(crate) fn update_provider(app: &Arc<App>, provider: &Arc<dyn Provider>, config: &ProviderConfig) -> bool {
    let Some(built) = app.services.find::<ApiProviders>() else { return false };
    let found = lock(&built.0).iter().find(|(seen, _)| std::ptr::addr_eq(seen.as_ptr(), Arc::as_ptr(provider))).and_then(|(_, api)| api.upgrade());
    let Some(api) = found else { return false };
    api.update_config(api_config(&config.0));
    true
}

/// What `wire/providers.rs` asks when it builds one of this area's providers.
#[allow(dead_code)]
pub(crate) fn build_provider(app: &Arc<App>, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
    match config.kind() {
        "claude" => {
            let deps = ApiDeps { http: Arc::new(ReqwestHttp::new()), settings: Arc::new(Settings(app.ctx.clone())), shaping: Arc::new(Shaping), env: SdkEnv::from_env() };
            let api = Arc::new(ClaudeApiProvider::new(api_config(&config.0), deps));
            let provider: Arc<dyn Provider> = Arc::new(ClaudeApiAdapter(api.clone()));
            if let Some(built) = app.services.find::<ApiProviders>() {
                let mut built = lock(&built.0);
                built.retain(|(_, api)| api.strong_count() > 0);
                built.push((Arc::downgrade(&provider), Arc::downgrade(&api)));
            }
            Ok(provider)
        }
        "claude-code" => Err("not wired: topics-server-claude-code::engine (server/providers/claude-code.ts is not translated)".into()),
        other => Err(format!("wire/claude_code.rs builds no provider of type {other}")),
    }
}
