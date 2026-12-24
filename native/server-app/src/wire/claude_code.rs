//! `native/server-claude-code` in the server without Bun: the session tracker
//! with its routes and sweeps, the broker client and the Claude API provider.
//!
//! What it takes from other areas is looked up in the registry when used:
//! - `Mutex<AttentionStore>` (`topics_server_attention::api`): the attention area.
//! - [`TrackerImportSink`]: whoever wires the chat thread (`server-prompt`).
//! - [`TerminalHookSink`]: the terminals area.
//!
//! - `Access` (native agent), `Plugs` and `SnapshotManager` (providers), and,
//!   when somebody puts them there, `ProviderHolds`, `AskUserBridge`,
//!   `HumanHoldEvents` (`server-shared`) and [`EngineObserverSink`] (the chat).
//!
//! Routes this area leaves to others: `/api/transcripts/import` (`server-mcp`),
//! `/api/topics/adopt-claude` and `/resumable-sessions` (`server-chat-api`),
//! `/api/external-sessions` (`server-chat`).

use std::collections::BTreeMap;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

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
use topics_server_providers::claude_api_adapter::{api_config, ClaudeApiAdapter};
use topics_server_providers::claude_code_adapter::ClaudeCodeAdapter;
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

use topics_server_agents_around::agents::delegation_policy::delegation_policy;
use topics_server_agents_around::machine::agent_env::agent_base_env;
use topics_server_agents_around::machine::cli_bin::which;
use topics_server_chat::checks::global_orchestrator_session::is_global_orchestrator_session;
use topics_server_chat::checks::topics_agent_prompt::{resolve_claude_effort, resolve_mcp_output_tokens, topics_agent_system_prompt, PromptFor};
use topics_server_chat::checks::topics_hooks;
use topics_server_chat::external::chat_fork::{fork_start_for, last_main_assistant, main_assistant_for_text};
use topics_server_chat::external::claude_transcript_path::{claude_transcript_path, find_claude_transcript};
use topics_server_chat::external::transcript_keeper::restore_swept_transcript;
use topics_server_chat::external::{chat_fork_store, chat_tools};
use topics_server_chat::ports::PromptHost;
use topics_server_claude_code::api::{ClaudeCode, ProviderConfig as EngineConfig, Task};
use topics_server_claude_code::engine::{BridgeCursor, ClaudeCodeProvider, EngineOptions};
use topics_server_claude_code::ports::engine::{BinaryProbe, Deadlines, EngineDeps, EngineHost, EngineObservers, WokenAnswer};
use topics_server_claude_code::ports::provider::{AgentEnv, ClaudeHooks, Credentials, ProviderHold};
use topics_server_claude_code::ports::turn::{Dispatch, ForkFrom, HumanHold, InheritedMcp, InputHost, McpExclusion, McpHost, StopReasons, Transcripts as TurnTranscripts, TurnDeadline};
use topics_server_claude_code::provider::events;
use topics_server_claude_code::turn::persistent_process::{ClosedWhy, OwedChange};
use topics_server_claude_code::turn::woken::WakeTicket;
use topics_server_core::rusqlite::{self, Connection};
use topics_server_fleet::processes::executable::probe_binary_path;
use topics_server_mcp::gateway::gateway_server_spec;
use topics_server_mcp::topics_mcp_bridge_launch;
use topics_server_metering::machine::session_token::issue_session_token_file;
use topics_server_metering::money::pricing::model_price;
use topics_server_native_agent::access::usage_window::{Usage, Window};
use topics_server_native_agent::access::Access;
use topics_server_native_agent::host::access::Inheritance;
use topics_server_native_agent::ports::McpInheritance;
use topics_server_prompt::agents::card_id_for_session;
use topics_server_providers::api::{StopCause, TurnEnd, TurnEndInfo};
use topics_server_providers::core::procs::{clear_session_cli_pid, set_session_cli_pid};
use topics_server_providers::core::stop_reason::classify_result_event;
use topics_server_providers::host::bins::Bins;
use topics_server_providers::host::codex::Server;
use topics_server_providers::host::{HostContext, Plugs};
use topics_server_providers::openai::ask_user::detect_user_input_request;
use topics_server_providers::openai::handoff::handoff_from_store;
use topics_server_providers::openai::partial_tool_input::{extract_primary_tool_arg, PARTIAL_ARGS_EMIT_MS};
use topics_server_providers::openai::ports::ApproveTaskIds;
use topics_server_providers::registry::small::{fast_mode_command, read_fast_mode, FastModeStatus};
use topics_server_providers::registry::snapshot::SnapshotManager;
use topics_server_shared::ports::{ChatTools, CliCommandReader};
use topics_server_shared::server::ask_user_bridge::{AskUserBridge, ASK_TRANSPORT_CEILING_MS};
use topics_server_shared::server::autonomy_mode::{permission_mode_for_autonomy, PERMISSION_PROMPT_TOOL};
use topics_server_shared::server::human_hold_events::HumanHoldEvents;
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::server::slash_command_source::{record_cli_slash_commands, EngineCommand};
use topics_server_shared::server::subagent_tool_policy::native_subagent_tool_policy;
use topics_server_shared::services::app_settings;
use topics_server_shared::shared::background_work::{run_script_bind_note, BIND_LOOPBACK_NOTE};
use topics_server_shared::shared::claude_model_id::CLAUDE_NEWEST;
use topics_server_shared::shared::effort::EFFORT_TIERS;
use topics_server_tasks::side::cards::chat_approval::clean_approve_task_ids;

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

struct TrackerHost(Ctx, Weak<App>);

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
    // `pty_idle_ms` keeps its default: the pty table belongs to the terminals.
    fn is_session_locally_driven(&self, session_key: &str) -> bool {
        let engine = self.1.upgrade().and_then(|app| app.services.find::<ClaudeCodeEngine>()).and_then(|e| e.get());
        engine.is_some_and(|e| e.is_turn_process_alive(session_key))
    }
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
    app.services.put(Arc::new(ClaudeCodeEngine::default()));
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
        host: Arc::new(TrackerHost(app.ctx.clone(), Arc::downgrade(app))),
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

// ---------------------------------------------------------------- claude-code engine

/// Who hears what the engine says on its own (`ClaudeCodeProvider.observe*`).
/// Put in the registry by the owner of the chat turns; without it a turn the CLI
/// opens by itself is declined.
#[allow(dead_code)]
pub(crate) struct EngineObserverSink(pub Arc<dyn EngineObservers>);

/// The engine built last, for the neighbours that ask about live sessions.
#[derive(Default)]
pub(crate) struct ClaudeCodeEngine(Mutex<Option<ClaudeCodeProvider>>);

impl ClaudeCodeEngine {
    pub(crate) fn get(&self) -> Option<ClaudeCodeProvider> {
        lock(&self.0).clone()
    }
}

fn service<T: std::any::Any + Send + Sync>(app: &Weak<App>, what: &'static str) -> Option<Arc<T>> {
    let found = app.upgrade()?.services.find::<T>();
    if found.is_none() {
        not_wired(what);
    }
    found
}

struct Observers {
    app: Weak<App>,
    runtime: Handle,
}

impl Observers {
    fn neighbour(&self) -> Option<Arc<EngineObserverSink>> {
        service::<EngineObserverSink>(&self.app, "the engine observers of the chat (woken turns, turn ledger, background notices)")
    }
}

impl EngineObservers for Observers {
    fn woken_turn(&self, session_key: &str, events: Vec<Value>, ticket: WakeTicket) -> Result<WokenAnswer, Error> {
        match self.neighbour() {
            Some(n) => n.0.woken_turn(session_key, events, ticket),
            None => Ok(WokenAnswer::Declined),
        }
    }
    fn turn_released(&self, session_key: &str) {
        // The import cursor jumps past what the turn wrote. Off the engine's lock.
        if let Some(wired) = self.app.upgrade().and_then(|app| app.services.find::<Wired>()) {
            let (tracker, key) = (wired.tracker.clone(), session_key.to_owned());
            self.runtime.spawn_blocking(move || tracker.sync_import_offset_to_end(&key));
        }
        if let Some(n) = self.neighbour() {
            n.0.turn_released(session_key);
        }
    }
    fn cli_turn(&self, session_key: &str, open: bool) {
        if let Some(n) = self.neighbour() {
            n.0.cli_turn(session_key, open);
        }
    }
    fn background_closed(&self, session_key: &str, tasks: &[String], why: ClosedWhy, cron: bool) {
        if let Some(n) = self.neighbour() {
            n.0.background_closed(session_key, tasks, why, cron);
        }
    }
    fn process_ended(&self, session_key: &str, cause: &'static str, by_person: bool) {
        if let Some(n) = self.neighbour() {
            n.0.process_ended(session_key, cause, by_person);
        }
    }
    fn background_changed(&self, session_key: &str) {
        // Every window refetches the chat's background now.
        if let Some(app) = self.app.upgrade() {
            let key = session_key.to_owned();
            self.runtime.spawn_blocking(move || {
                if let Some(topic_id) = TrackerHost(app.ctx.clone(), Weak::new()).id("SELECT id FROM topics WHERE session_key = ?", &key) {
                    app.ctx.events.publish(json!({ "type": "background:changed", "topicId": topic_id, "sessionKey": key }));
                }
            });
        }
        if let Some(n) = self.neighbour() {
            n.0.background_changed(session_key);
        }
    }
    fn config_owed(&self, session_key: &str, changes: &[OwedChange]) {
        if let Some(n) = self.neighbour() {
            n.0.config_owed(session_key, changes);
        }
    }
}

/// `armTurnDeadline`: a cap on silence, suspended while a person is asked.
struct Timers(Handle);

struct Armed {
    stop: Arc<tokio::sync::Notify>,
    last: Arc<Mutex<tokio::time::Instant>>,
}

impl TurnDeadline for Armed {
    fn clear(&self) {
        self.stop.notify_one();
    }
    fn note_activity(&self) {
        *lock(&self.last) = tokio::time::Instant::now();
    }
}

impl Deadlines for Timers {
    fn arm(&self, ms: u64, rearm_ms: u64, is_waiting_for_human: Box<dyn Fn() -> bool + Send + Sync>, on_expired: Box<dyn FnOnce() + Send>) -> Box<dyn TurnDeadline> {
        let stop = Arc::new(tokio::sync::Notify::new());
        let last = Arc::new(Mutex::new(tokio::time::Instant::now()));
        let (stopped, seen) = (stop.clone(), last.clone());
        self.0.spawn(async move {
            let cap = Duration::from_millis(ms);
            let mut wait = cap;
            loop {
                tokio::select! {
                    biased;
                    () = stopped.notified() => return,
                    () = tokio::time::sleep(wait) => {}
                }
                if is_waiting_for_human() {
                    wait = Duration::from_millis(rearm_ms);
                    continue;
                }
                let silence = lock(&seen).elapsed();
                if silence >= cap {
                    break;
                }
                wait = cap - silence;
            }
            on_expired();
        });
        Box::new(Armed { stop, last })
    }
}

/// The ports of the engine that other areas of the server answer.
struct Around {
    app: Weak<App>,
    ctx: Ctx,
    server: Server,
    runtime: Handle,
}

impl Around {
    fn read<T: Default>(&self, what: &str, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> T {
        self.ctx.db.read_blocking(query).unwrap_or_else(|e| {
            eprintln!("[claude-code] {what}: {e}");
            T::default()
        })
    }

    fn settings(&self) -> app_settings::AppSettings {
        self.ctx.db.read_blocking(|c| Ok(app_settings::get_app_settings(c))).unwrap_or_default()
    }

    fn access(&self) -> Option<Arc<Access>> {
        service::<Access>(&self.app, "server-native-agent::Access (usage window, model catalog, credentials)")
    }

    fn holds(&self) -> Option<Arc<ProviderHolds>> {
        service::<ProviderHolds>(&self.app, "server-shared ProviderHolds (lib/provider-hold)")
    }
}

struct ToolsOfChat<'a>(&'a Connection);

impl ChatTools for ToolsOfChat<'_> {
    fn read_chat_tools(&self, session_key: &str) -> Result<Option<Vec<String>>, String> {
        chat_tools::read_chat_tools(Some(self.0), session_key).map_err(|e| e.to_string())
    }
}

struct CliList;

impl CliCommandReader for CliList {
    fn read_cli_command_list(&self, line: &Value) -> Option<Vec<EngineCommand>> {
        let commands = events::read_cli_command_list(line)?;
        // The two types are the same JSON.
        commands.iter().map(|c| serde_json::to_value(c).and_then(serde_json::from_value).ok()).collect()
    }
}

struct Prompt<'a>(&'a Around);

impl PromptHost for Prompt<'_> {
    fn env(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }
    fn home_dir(&self) -> PathBuf {
        self.0.ctx.home.clone()
    }
    fn warn_deprecated_env(&self, old: &str, new: &str) {
        eprintln!("[env] {old} is deprecated, use {new}");
    }
    fn setting_claude_effort(&self) -> Option<String> {
        self.0.settings().claude_effort
    }
    // The Codex and Muse tiers are asked by their own prompts, never by Claude's.
    fn setting_codex_effort(&self) -> Option<String> {
        None
    }
    fn effort_tiers(&self) -> Vec<String> {
        EFFORT_TIERS.iter().map(|t| (*t).to_owned()).collect()
    }
    fn codex_efforts(&self) -> Vec<String> {
        Vec::new()
    }
    fn muse_efforts(&self) -> Vec<String> {
        Vec::new()
    }
    fn bind_loopback_note(&self) -> String {
        BIND_LOOPBACK_NOTE.into()
    }
    fn run_script_bind_note(&self, how: &str) -> String {
        run_script_bind_note(how)
    }
    fn delegation_policy(&self) -> String {
        delegation_policy().into()
    }
    fn has_command_shell(&self, platform: &str) -> bool {
        platform != "win32"
    }
}

impl EngineHost for Around {
    fn is_global_coordinator(&self, session_key: &str) -> bool {
        self.read("global coordinator", |c| Ok(is_global_orchestrator_session(c, session_key)))
    }
    fn card_id_for_session(&self, session_key: &str) -> Option<String> {
        self.read("session card", |c| Ok(card_id_for_session(c, session_key)))
    }
    fn apply_job_quota(&self, session_key: &str, env: &mut BTreeMap<String, String>) -> Option<u64> {
        let mut pairs: Vec<(String, String)> = env.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let quota = self.server.apply_job_quota(session_key, &mut pairs)?;
        env.extend(pairs);
        Some(quota.into())
    }
    fn permission_mode_for_autonomy(&self, autonomy: &str) -> String {
        permission_mode_for_autonomy(Some(autonomy)).into()
    }
    fn permission_prompt_tool(&self) -> String {
        PERMISSION_PROMPT_TOOL.into()
    }
    fn agent_workspace(&self, session_key: &str, default: Option<&str>) -> String {
        self.server
            .topic_workspace(session_key)
            .or_else(|| default.filter(|d| !d.is_empty()).map(str::to_owned))
            .or_else(|| std::env::var("HOME").ok().filter(|h| !h.is_empty()))
            .unwrap_or_else(|| "/tmp".into())
    }
    fn demote_agent_cli(&self, session_key: &str, workspace: &str, pid: i64) {
        self.server.demote_agent_cli(session_key, workspace, u32::try_from(pid).unwrap_or(0));
    }
    fn hook_script_path(&self) -> Option<String> {
        Some(scripts::hook_script_path(&dirs::topics_home()).to_string_lossy().into_owned())
    }
    fn session_worktree_hook_path(&self) -> Option<String> {
        let mode = self.settings().claude_worktree_hooks.unwrap_or_default();
        (mode.trim().to_lowercase() != "off").then(|| scripts::worktree_hook_path(&dirs::topics_home()).to_string_lossy().into_owned())
    }
    fn delegation_hook_path(&self) -> Option<String> {
        Some(scripts::delegation_hook_path(&dirs::topics_home()).to_string_lossy().into_owned())
    }
    fn subagent_policy(&self, session_key: &str) -> Option<bool> {
        match self.ctx.db.read_blocking(|c| Ok(native_subagent_tool_policy(Some(c), &ToolsOfChat(c), session_key))) {
            Ok(policy) => policy.map(|p| p.no_delegation),
            Err(e) => {
                // Unreadable limits fail closed, as an unreadable tool list does.
                eprintln!("[tool-policy] {session_key}: {e}");
                Some(true)
            }
        }
    }
    fn agent_system_prompt(&self, dispatched: bool, can_delegate: bool) -> String {
        let lang = app_settings::resolve_output_language(&self.settings());
        let platform = match std::env::consts::OS {
            "macos" => "darwin",
            "windows" => "win32",
            other => other,
        };
        topics_agent_system_prompt(&PromptFor { lang: &lang, platform, board_agent: dispatched, headless: true, delegate: can_delegate }, &Prompt(self))
    }
    fn claude_effort(&self, topic: Option<&str>) -> Option<String> {
        resolve_claude_effort(topic, &Prompt(self))
    }
    fn mcp_output_tokens(&self) -> Option<u64> {
        resolve_mcp_output_tokens(&Prompt(self)).and_then(|n| u64::try_from(n).ok())
    }
    fn record_cli_slash_commands(&self, session_key: &str, event: &Value) {
        record_cli_slash_commands(&CliList, session_key, event);
    }
    fn observe_plan_usage(&self, reading: Value) {
        if reading.is_null() {
            return;
        }
        let window = |key: &str| Some(Window { utilization: reading[key]["utilization"].as_f64()?, resets_at_ms: reading[key]["resetsAtMs"].as_f64() });
        if let Some(access) = self.access() {
            access.usage.observe_plan_usage(Some(&Usage { five_hour: window("fiveHour"), seven_day: window("sevenDay") }), topics_server_core::js::now_ms());
        }
    }
    fn read_fast_mode(&self, event: &Value) -> Option<Value> {
        read_fast_mode(event).and_then(|s| serde_json::to_value(s).ok())
    }
    fn same_fast_mode(&self, seen: &Value, previous: Option<&Value>) -> bool {
        previous == Some(seen)
    }
    fn fast_mode_command(&self, status: Option<&Value>, want: bool) -> Option<String> {
        let status: Option<FastModeStatus> = status.and_then(|s| serde_json::from_value(s.clone()).ok());
        fast_mode_command(status.as_ref(), want).map(str::to_owned)
    }
    fn fast_mode_multiplier(&self, model: &str) -> Value {
        let ratio = model_price(model).and_then(|p| p.fast.filter(|_| p.output > 0.0).map(|f| f.output / p.output));
        ratio.map_or(Value::Null, |r| if r.fract() == 0.0 { json!(r as i64) } else { json!(r) })
    }
    fn patch_fast_mode(&self, info: Value) {
        if let Some(snapshot) = service::<SnapshotManager>(&self.app, "server-providers SnapshotManager") {
            snapshot.patch("claude-code", Map::from_iter([("fastMode".to_owned(), info)]));
        }
    }
    fn probe_binary<'a>(&'a self, path: &'a str) -> Task<'a, BinaryProbe> {
        Box::pin(async move {
            let found = probe_binary_path(path).await;
            BinaryProbe { available: found.available, path: found.path, version: found.version }
        })
    }
    fn handoff_from_store(&self, session_key: &str) -> Option<String> {
        handoff_from_store(self.server.ctx.plugs.as_ref(), session_key, None, None)
    }
    fn is_human_hold(&self, session_key: &str) -> bool {
        self.server.ctx.plugs.is_human_hold(session_key)
    }
    fn release_human_hold(&self, _session_key: &str, _why: &str) {
        not_wired("lib/human-hold releaseHumanHold (no PermissionBridge in this process)");
    }
    fn end_ask(&self, session_key: &str) {
        if let Some(asks) = service::<AskUserBridge>(&self.app, "server-shared AskUserBridge") {
            asks.end_ask(session_key);
        }
    }
    fn classify_result_event(&self, event: &Value) -> Value {
        serde_json::to_value(classify_result_event(event)).unwrap_or(Value::Null)
    }
    fn set_session_cli_pid(&self, session_key: &str, pid: i64) {
        set_session_cli_pid(session_key, u32::try_from(pid).ok());
    }
    fn clear_session_cli_pid(&self, session_key: &str) {
        clear_session_cli_pid(session_key);
    }
    fn consume_fork(&self, session_key: &str) {
        let (db, key) = (self.ctx.db.clone(), session_key.to_owned());
        self.runtime.spawn(async move {
            if let Err(error) = db.write(move |c| chat_fork_store::consume_fork(c, &key)).await {
                eprintln!("[claude-code] the fork of this chat could not be consumed: {error}");
            }
        });
    }
    fn restore_swept_transcript(&self, workspace: &str, session_id: &str, who: &str) {
        self.read("transcript keeper", |c| {
            restore_swept_transcript(&self.ctx.home, Some(c), Some(workspace), Some(session_id), who);
            Ok(())
        })
    }
    fn fork_start(&self, session_key: &str, claude_session_id: &str, branch_transcript_exists: bool) -> Option<ForkFrom> {
        let origin = self.read("fork origin", |c| chat_fork_store::read_fork_origin(c, session_key))?;
        fork_start_for(Some(&origin), claude_session_id, branch_transcript_exists).map(|f| ForkFrom { session_id: f.session_id, at_uuid: f.at_uuid })
    }
    fn main_assistant(&self, jsonl: &str, at_text: Option<&str>) -> Option<(String, String)> {
        let found = match at_text {
            Some(text) => main_assistant_for_text(jsonl, text),
            None => last_main_assistant(jsonl),
        };
        found.map_err(|e| eprintln!("[claude-code] fork point: {e}")).ok().flatten().map(|p| (p.uuid, p.text))
    }
    fn newest_sonnet_id(&self) -> String {
        CLAUDE_NEWEST.sonnet.into()
    }
    fn live_model_ids(&self) -> Task<'_, Vec<String>> {
        Box::pin(async move {
            match self.access() {
                Some(access) => access.catalog.live_model_ids().await,
                None => Vec::new(),
            }
        })
    }
    fn declared_windows(&self, cli_models: &[String]) -> BTreeMap<String, u64> {
        let Some(access) = self.access() else { return BTreeMap::new() };
        let rows = access.catalog.cached_live_models();
        access.catalog.declared_windows(cli_models, &rows).into_iter().map(|(m, w)| (m, w as u64)).collect()
    }
}

impl InputHost for Around {
    fn partial_args_emit_ms(&self) -> i64 {
        PARTIAL_ARGS_EMIT_MS as i64
    }
    fn extract_primary_tool_arg(&self, buf: &str) -> Option<(String, String)> {
        extract_primary_tool_arg(buf, true).map(|(k, v)| (k.to_owned(), v))
    }
    fn detect_user_input_request(&self, name: &str, input: &Value) -> Option<Value> {
        detect_user_input_request(name, input, &ApproveIds).and_then(|s| serde_json::to_value(s).ok())
    }
    fn is_spawned_child_session(&self, session_key: &str) -> bool {
        self.server.is_spawned_child(session_key)
    }
}

struct ApproveIds;

impl ApproveTaskIds for ApproveIds {
    fn clean(&self, raw: &Value) -> Vec<String> {
        clean_approve_task_ids(raw)
    }
}

impl TurnTranscripts for Around {
    fn claude_transcript_path(&self, cwd: &str, session_id: &str) -> PathBuf {
        claude_transcript_path(&self.ctx.home, cwd, session_id)
    }
    fn find_claude_transcript(&self, cwd: &str, session_id: &str) -> Option<PathBuf> {
        find_claude_transcript(&self.ctx.home, cwd, session_id)
    }
}

impl McpHost for Around {
    fn topics_home(&self) -> String {
        dirs::topics_home().to_string_lossy().into_owned()
    }
    fn issue_session_token_file(&self, home: &str, session_key: &str) -> Result<(), String> {
        issue_session_token_file(Path::new(home), session_key).map_err(|e| e.to_string())
    }
    fn bridge_launch(&self, flags: &[String]) -> (String, Vec<String>) {
        let env = |name: &str| std::env::var(name).ok();
        let root = &self.server.ctx.root;
        if let Some(bun) = which("bun", &env) {
            let (command, args) = topics_mcp_bridge_launch(flags, &root.join("server").join("lib"), &bun, |p| p.exists());
            if args.first().map(String::as_str) == Some("run") {
                return (command, args);
            }
        }
        // The CLI reports a server that does not start: better than a second Topics server.
        not_wired("the Topics MCP bridge (needs bun and the checkout: the server binary does not take --topics-mcp-bridge)");
        ("topics-mcp-bridge-not-wired".into(), flags.to_vec())
    }
    fn resolve_inherited_mcp(&self) -> InheritedMcp {
        let found = Inheritance.resolve();
        InheritedMcp {
            servers: found.servers,
            excluded: found.excluded.into_iter().map(|(name, detail)| McpExclusion { name, reason: String::new(), detail }).collect(),
        }
    }
    fn gateway_server_spec(&self, base_url: &str, topics_home: &str) -> Option<Value> {
        gateway_server_spec(base_url, &dirs::app_data_dir(), Path::new(topics_home))
    }
}

impl Dispatch for Around {
    fn is_dispatched(&self, session_key: &str) -> bool {
        if session_key.is_empty() {
            return false;
        }
        self.read("dispatch binding", |c| {
            c.query_row(
                "SELECT EXISTS(SELECT 1 FROM topics t JOIN tasks k ON k.assigned_topic_id = t.id WHERE t.session_key = ?1)
                     OR EXISTS(SELECT 1 FROM topics t JOIN task_attempts a ON a.topic_id = t.id JOIN tasks k ON k.id = a.task_id WHERE t.session_key = ?1)",
                [session_key],
                |r| r.get::<_, bool>(0),
            )
        })
    }
}

impl HumanHold for Around {
    fn released_at(&self, session_key: &str) -> Option<i64> {
        service::<HumanHoldEvents>(&self.app, "server-shared HumanHoldEvents")?.human_hold_released_at(session_key)
    }
}

impl StopReasons for Around {
    fn cancelled(&self, cause: &str, detail: Option<&str>) -> Value {
        let cause = serde_json::from_value::<StopCause>(Value::from(cause)).ok();
        let info = TurnEndInfo { end: TurnEnd::Cancelled, cause, detail: detail.map(str::to_owned), turn_id: None };
        serde_json::to_value(info).unwrap_or(Value::Null)
    }
}

impl AgentEnv for Around {
    fn agent_base_env(&self) -> BTreeMap<String, String> {
        let env = |name: &str| std::env::var(name).ok();
        agent_base_env(&env).into_iter().filter_map(|(k, v)| Some((k, v.as_str()?.to_owned()))).collect()
    }
    fn ask_transport_ceiling_ms(&self) -> u64 {
        ASK_TRANSPORT_CEILING_MS as u64
    }
}

impl ProviderHold for Around {
    fn hold_for_api_down(&self, now_ms: i64) {
        if let Some(holds) = self.holds() {
            holds.hold_for_api_down(now_ms as f64);
        }
    }
    fn lift_api_down_hold(&self, now_ms: i64) {
        if let Some(holds) = self.holds() {
            holds.lift_api_down_hold(now_ms as f64);
        }
    }
}

impl Credentials for Around {
    fn read_files(&self) -> Result<Option<Value>, Error> {
        let access = self.access().ok_or_else(|| Error("not wired: server-native-agent::Access".into()))?;
        Ok(access.auth.read_credentials(false).map(|s| s.creds.to_json()))
    }
    fn read(&self) -> Task<'_, Result<Option<Value>, Error>> {
        Box::pin(async move {
            let access = self.access().ok_or_else(|| Error("not wired: server-native-agent::Access".into()))?;
            Ok(access.auth.read_credentials_off_loop().await.map(|s| s.creds.to_json()))
        })
    }
}

/// The live checkout guard of a dispatched session, fixed once per engine.
struct Hooks {
    checkout_guard: Value,
}

/// Bun's guard is JavaScript that Bun runs: the command is taken from Bun's own
/// module, so both servers refuse the same. Where that cannot be done, every
/// command that names git is refused: nothing Bun refuses gets through.
fn checkout_guard(root: &Path) -> Value {
    const REFUSE_GIT: &str = "if grep -q git; then echo 'Refused: the live checkout guard cannot run in this server (no bun or no checkout), so git commands are refused to board agents.' >&2; exit 2; fi";
    let module = root.join("server").join("lib").join("live-checkout-branch-guard.ts");
    let env = |name: &str| std::env::var(name).ok();
    let exported = which("bun", &env).filter(|_| module.is_file()).and_then(|bun| {
        let script = format!("process.stdout.write((await import({})).LIVE_CHECKOUT_GUARD_CMD)", Value::from(module.to_string_lossy().as_ref()));
        let out = std::process::Command::new(bun).args(["--no-env-file", "-e", &script]).stdin(std::process::Stdio::null()).output().ok()?;
        let command = String::from_utf8(out.stdout).ok()?;
        (out.status.success() && command.starts_with("bun -e ")).then_some(command)
    });
    let command = exported.unwrap_or_else(|| {
        not_wired("live-checkout-branch-guard without bun: board agents are refused every git command");
        REFUSE_GIT.to_owned()
    });
    json!({ "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": command }] }] })
}

impl ClaudeHooks for Hooks {
    fn topics_hooks(&self, script_path: &str) -> Value {
        topics_hooks::topics_hooks_settings(script_path)["hooks"].take()
    }
    fn worktree_hooks(&self, script_path: &str) -> Value {
        topics_hooks::topics_worktree_hooks_settings(script_path)["hooks"].take()
    }
    fn live_checkout_guard_hooks(&self) -> Value {
        self.checkout_guard.clone()
    }
}

fn claude_code(app: &Arc<App>, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
    let runtime = Handle::try_current().map_err(|_| "claude-code needs a tokio runtime")?;
    let broker = app.services.find::<AiBridgeClient>().ok_or("not wired: the ai-bridge daemon (no binary and no server/ai-bridge.mjs)")?;
    let plugs = app.services.find::<Plugs>().ok_or("not wired: server-providers Plugs")?;
    let state_dir = dirs::state_dir(&app.root);
    let host = HostContext {
        db: app.ctx.db.clone(),
        root: app.root.clone(),
        state_dir,
        data_dir: app.ctx.data_dir.clone(),
        home: app.ctx.home.clone(),
        topics_home: dirs::topics_home(),
        plugs,
    };
    let weak = Arc::downgrade(app);
    let quota = weak.clone();
    let server = Server::new(host, Bins::new(app.ctx.db.clone()), Arc::new(move || quota.upgrade().and_then(|app| app.services.find())));
    let around = Arc::new(Around { app: weak.clone(), ctx: app.ctx.clone(), server, runtime: runtime.clone() });
    let deps = EngineDeps {
        broker,
        cursor: Arc::new(BridgeCursor),
        deadlines: Arc::new(Timers(runtime.clone())),
        host: around.clone(),
        observers: Arc::new(Observers { app: weak, runtime: runtime.clone() }),
        input: around.clone(),
        transcripts: around.clone(),
        mcp: around.clone(),
        dispatch: around.clone(),
        holds: around.clone(),
        stops: around.clone(),
        hooks: Arc::new(Hooks { checkout_guard: checkout_guard(&app.root) }),
        agent_env: around.clone(),
        api_hold: around.clone(),
        credentials: around,
        settings: Arc::new(Settings(app.ctx.clone())),
        app_root: app.root.clone(),
        db: Some(app.ctx.db.clone()),
    };
    let text = |key: &str| config.text(key).map(str::to_owned);
    let engine_config = EngineConfig { cli_path: text("cliPath"), model: text("model"), workspace: text("defaultWorkspace"), extra: config.0.clone() };
    let engine = ClaudeCodeProvider::new(deps, EngineOptions::new(engine_config), runtime);
    if let Some(latest) = app.services.find::<ClaudeCodeEngine>() {
        *lock(&latest.0) = Some(engine.clone());
    }
    Ok(Arc::new(ClaudeCodeAdapter::new(engine)))
}

/// What `wire/providers.rs` asks when it builds one of this area's providers.
pub(crate) fn build_provider(app: &Arc<App>, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
    match config.kind() {
        "claude" => {
            let deps = ApiDeps { http: Arc::new(ReqwestHttp::new()), settings: Arc::new(Settings(app.ctx.clone())), shaping: Arc::new(Shaping), env: SdkEnv::from_env() };
            Ok(Arc::new(ClaudeApiAdapter(Arc::new(ClaudeApiProvider::new(api_config(&config.0), deps)))))
        }
        "claude-code" => claude_code(app, config),
        other => Err(format!("wire/claude_code.rs builds no provider of type {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command_of(hooks: &Value) -> String {
        hooks["PreToolUse"][0]["hooks"][0]["command"].as_str().unwrap_or_default().to_owned()
    }

    /// The exit code of a hook command handed `tool_input.command` run in `cwd`.
    fn run(hook: &str, cwd: &Path, command: &str) -> Option<i32> {
        use std::io::Write;
        let mut child = std::process::Command::new("sh").args(["-c", hook]).stdin(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn().ok()?;
        let input = json!({ "tool_input": { "command": command }, "cwd": cwd }).to_string();
        child.stdin.take()?.write_all(input.as_bytes()).ok()?;
        child.wait().ok()?.code()
    }

    #[cfg(unix)]
    #[test]
    fn without_buns_guard_every_git_command_is_refused() {
        let hook = command_of(&checkout_guard(Path::new("/nonexistent")));
        let here = std::env::temp_dir();
        assert_eq!(run(&hook, &here, "git checkout -b x"), Some(2));
        assert_eq!(run(&hook, &here, "x=$(git stash)"), Some(2));
        assert_eq!(run(&hook, &here, "ls -la"), Some(0));
    }

    #[cfg(unix)]
    #[test]
    fn with_bun_and_the_checkout_the_guard_is_buns() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let hook = command_of(&checkout_guard(&root));
        // Without bun the fallback is the other test's.
        if !hook.starts_with("bun -e ") {
            return;
        }
        let repo = std::env::temp_dir().join(format!("live-guard-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&repo);
        let made = std::process::Command::new("git").args(["init", "-q"]).arg(&repo).status().is_ok_and(|s| s.success());
        assert!(made);
        assert_eq!(run(&hook, &repo, "git checkout -b x"), Some(2));
        assert_eq!(run(&hook, &repo, "git status"), Some(0));
        let _ = std::fs::remove_dir_all(&repo);
    }
}
