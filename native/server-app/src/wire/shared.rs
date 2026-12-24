//! `native/server-shared` in the server without Bun.
//!
//! Registered here, for neighbours to `find` (never to `put` again):
//! - [`ShutdownHooks`]: what runs before the database closes;
//! - `services::lifecycle_hooks::LifecycleHooks`: the user's `hooks.json`, one reader and one warning set;
//! - `Mutex<ProfileStatsCache>`: the cached profile figures.
//!
//! App settings, project store and retirement hold no state: they are functions
//! over a connection (`ctx.db`), so there is nothing to register.
//!
//! [`SharedPorts`] implements the port traits of `server-shared` that another
//! crate answers through its public API. Not implemented, because their answers
//! are plain values where a stand-in would be a lie: `RequestSignerPort`,
//! `PersonPort` (chat-api), `OutboundGatePort`, `ClientPathGate` (chat-around),
//! `CliBin` (providers), `SettingsRules` (worktrees), `ProjectLimits`
//! (metering), `TaskTimerReads` (tasks), `PortProbe` (mcp, async there), and the
//! live-state traits of g6 (`PermissionBridge`, `QuotaReadings`,
//! `NoticeContext`, `ChatTools`, `SubagentWaitEvents`, `TerminalRoster`,
//! `WorktreeBranches`, `BoardQuestions`, `AnthropicBaseUrl`).

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use serde_json::Value;
use topics_server_core::rusqlite::{types::ValueRef, Connection};
use topics_server_core::{dirs, Ctx};
use topics_server_db::Database;
use topics_server_fleet::api::processes::SpawnOptions;
use topics_server_shared::ports::{self, BoundedResult, ProcessTree, TaskIdRef};
use topics_server_shared::server::shutdown_hooks::ShutdownHooks;
use topics_server_shared::server::slash_command_source::EngineCommand;
use topics_server_shared::services::lifecycle_hooks::{default_lifecycle_hooks};
use topics_server_shared::services::profile_stats::ProfileStatsCache;
use topics_server_shared::services::retirement::{self, ReconcileDeps};

use crate::App;

/// The public rules of other crates, in the shape `server-shared` asks for them.
pub struct SharedPorts;

impl ports::BoardIds for SharedPorts {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_tasks::pure::board_base::project_id_for_path(path)
    }
}

impl ProcessTree for SharedPorts {
    fn kill_process_tree(&self, pid: u32) {
        // `killProcessTree` with its defaults: two seconds of grace, the whole group.
        tokio::spawn(topics_server_fleet::processes::tree::kill_process_tree(pid, Duration::from_secs(2), true));
    }
}

impl ports::TaskSlug for SharedPorts {
    fn task_id_from_segment(&self, segment: &str) -> String {
        topics_server_tasks::pure::task_slug::task_id_from_segment(segment).to_string()
    }
}

impl ports::ToolDetailDeps for SharedPorts {
    fn batch_edit_unified_diff(&self, edits: &[Value]) -> Result<String, String> {
        if edits.iter().any(Value::is_null) {
            return Err("Cannot read properties of null (reading 'old_string')".into());
        }
        Ok(topics_server_worktrees::git::batch_edit_unified_diff(edits))
    }

    fn task_tool_call(&self, name: &str, args: Option<&Value>, result: Option<&str>) -> Option<Value> {
        let call = topics_server_tasks::pure::task_tool::task_tool_call(name, args.unwrap_or(&Value::Null), result)?;
        serde_json::to_value(call).ok()
    }
}

impl ports::CliCommandReader for SharedPorts {
    fn read_cli_command_list(&self, line: &Value) -> Option<Vec<EngineCommand>> {
        let commands = topics_server_claude_code::provider::events::read_cli_command_list(line)?;
        commands.iter().map(|c| serde_json::to_value(c).and_then(serde_json::from_value).ok()).collect()
    }
}

impl ports::MessageBlob for SharedPorts {
    fn decode_col(&self, value: ValueRef<'_>) -> Result<Option<String>, String> {
        topics_server_chat::turn::shared_message_blob::decode_col(value)
    }
}

impl ports::ThinkingGenerations for SharedPorts {
    fn thinking_generation_of(&self, model: &str) -> String {
        topics_server_agents_around::agents::thinking_generation::thinking_generation_of(model).as_str().to_string()
    }
}

impl ports::QuestionBlocks for SharedPorts {
    fn parse_question_block(&self, text: &str) -> Option<(String, Vec<String>)> {
        topics_server_tasks::pure::board_questions::parse_question_block(text).map(|q| (q.question, q.options))
    }
}

impl ports::BoardText for SharedPorts {
    fn human_author(&self) -> &str {
        topics_server_tasks::pure::board_parking::HUMAN_AUTHOR
    }
    fn task_statuses(&self) -> Vec<String> {
        topics_server_tasks::pure::board::TASK_STATUSES.map(String::from).to_vec()
    }
    fn parse_status_event(&self, content: &str) -> Option<(String, String)> {
        topics_server_tasks::pure::board_base::parse_status_event(content).map(|e| (e.from, e.to))
    }
    fn is_thread_speech(&self, kind: Option<&str>) -> bool {
        topics_server_tasks::pure::board_questions::is_thread_speech(kind)
    }
    fn question_asks_human(&self, options: &[String]) -> bool {
        topics_server_tasks::pure::board_questions::question_asks_human(Some(options))
    }
    fn normalize_action_label(&self, text: &str) -> String {
        topics_server_tasks::pure::board_parking::normalize_action_label(text)
    }
    fn land_action_label(&self) -> &str {
        topics_server_tasks::pure::board_parking::LAND_ACTION_LABEL
    }
    fn plan_revise_label(&self) -> &str {
        topics_server_tasks::pure::board_parking::PLAN_REVISE_LABEL
    }
}

impl ports::TaskIds for SharedPorts {
    fn resolve_task_id_ref(&self, db: &Connection, reference: &str) -> Result<TaskIdRef, String> {
        use topics_server_tasks::side::cards::task_id_prefix::{resolve_task_id_ref, TaskIdRef as Found};
        match resolve_task_id_ref(db, reference, None).map_err(|e| e.to_string())? {
            Found::Id(id) => Ok(TaskIdRef::Id(id)),
            Found::Conflict(conflict) => serde_json::to_value(conflict).map(TaskIdRef::Conflict).map_err(|e| e.to_string()),
        }
    }
}

impl ports::BoundedRun for SharedPorts {
    /// Blocks its thread until the child ends: the multi-thread runtime only.
    fn run_bounded(&self, argv: &[&str], stdin: Option<&str>, timeout_ms: u64, grace_ms: Option<u64>) -> Result<BoundedResult, String> {
        use topics_server_fleet::processes::spawn::run_bounded;
        let argv: Vec<String> = argv.iter().map(|a| a.to_string()).collect();
        let options = SpawnOptions {
            timeout: Duration::from_millis(timeout_ms),
            grace: grace_ms.map(Duration::from_millis),
            stdin_data: stdin.map(|s| s.as_bytes().to_vec()),
            ..Default::default()
        };
        let done = tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(run_bounded(&argv, options)));
        Ok(BoundedResult { exit_code: done.exit_code, stdout: done.stdout })
    }
}

/// The registries of a retirement at boot. What closes a chat or a terminal
/// belongs to other crates: until it is wired the row stays divergent, is said
/// in the log, and the next boot tries again.
struct Registries<'a> {
    db: &'a Connection,
}

impl ReconcileDeps for Registries<'_> {
    fn archive_topic(&self, _topic_id: &str, _reason: &str) -> Result<(), String> {
        Err("not wired: chat::archive_topic_fully".into())
    }

    fn should_retire_topic(&self, topic_id: &str) -> bool {
        !topics_server_chat::checks::global_orchestrator_session::is_global_orchestrator_topic(self.db, topic_id)
    }

    /// `tabCloseArchives` (`server/lib/tab-close-policy.ts`).
    fn tab_close_archives(&self) -> bool {
        let value: Option<String> = self.db.query_row("SELECT value FROM ui_state WHERE key = 'settings'", [], |r| r.get(0)).ok().flatten();
        value.and_then(|v| serde_json::from_str::<Value>(&v).ok()).is_some_and(|v| v["closeArchives"] == true)
    }

    fn restore_topic(&self, _topic_id: &str) -> Result<(), String> {
        Err("not wired: chat_around::restore_protected_topic".into())
    }

    fn retire_terminal(&self, _session_id: &str) -> Result<(), String> {
        Err("not wired: agents_around::retire_terminal_session".into())
    }
}

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(ShutdownHooks::default()));
    let home = dirs::topics_home().to_string_lossy().into_owned();
    app.services.put(Arc::new(default_lifecycle_hooks(move || home.clone(), Arc::new(SharedPorts))));
    app.services.put(Arc::new(Mutex::new(ProfileStatsCache::default())));
    app.services.put(Arc::new(SharedPorts));
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

/// The reconciliations of Bun's boot that only touch the database, run before
/// the first request is taken (`boot/heartbeat.ts`, `boot/terminals-ws.ts`).
pub fn start(app: &Arc<App>) {
    let Some(handle) = app.services.find::<Mutex<Option<Database>>>() else { return };
    let handle = handle.lock().unwrap_or_else(|p| p.into_inner());
    let Some(db) = handle.as_ref().map(Database::connection) else { return };
    match retirement::reconcile(db, &Registries { db }) {
        Ok(r) if r.examined > 0 => println!(
            "[retirement] riconcilio: {} divergenze → {} chat chiuse, {} sessioni ritirate, {} timbrate",
            r.examined, r.topics_archived, r.terminals_retired, r.topics_stamped
        ),
        Ok(_) => {}
        Err(error) => eprintln!("[retirement] riconcilio al boot fallito: {error}"),
    }
    match db.execute("DELETE FROM unread WHERE topic_id NOT IN (SELECT id FROM topics)", []) {
        Ok(0) => {}
        Ok(_) => println!("[Startup] Cleaned orphaned unread entries"),
        Err(error) => eprintln!("[Startup] orphaned unread entries not cleaned: {error}"),
    }
}
