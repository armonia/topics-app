//! `native/server-shared` in the server without Bun.
//!
//! Registered here, for neighbours to `find` (never to `put` again):
//! - [`ShutdownHooks`]: what runs before the database closes;
//! - `services::lifecycle_hooks::LifecycleHooks`: the user's `hooks.json`, one reader and one warning set;
//! - `Mutex<ProfileStatsCache>`: the cached profile figures;
//! - `provider_hold::ProviderHolds`: the one memo of the plan limit, mirrored in
//!   the state folder. Bun also nudges its resume sweep when a hold lifts, and
//!   re-reads the usage endpoint every 90 seconds while one is in force: neither
//!   is wired here (no public door in `wire/chat`, and nobody runs
//!   `releaseHoldIfFreed` on a timer), so a hold ends at its own time.
//!
//! `server-shared` has one route here, `GET /api/open`.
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
//! live-state traits of g6 (`PermissionBridge`,
//! `NoticeContext`, `ChatTools`, `SubagentWaitEvents`, `TerminalRoster`,
//! `WorktreeBranches`, `BoardQuestions`).

use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use axum::extract::State;
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use serde_json::{json, Map, Value};
use topics_server_attention::api::topic_subject;
use topics_server_attention::attention::store::AttentionStore;
use topics_server_browser::{BrowserEngine, ChromiumEngine};
use topics_server_chat::checks::global_orchestrator_session::is_global_orchestrator_topic;
use topics_server_chat::external::archive_topic::archive_topic_fully;
use topics_server_chat::external::chat_tools::{limited_chat_keys, read_chat_tools};
use topics_server_chat::external::topic_browser_teardown::purge_topic_browser_state;
use topics_server_chat::ports::ArchiveHost;
use topics_server_chat_api::api::{remove_topic_from_ui_state_value, retract_topic_tombstone_from_ui_state_value};
use topics_server_chat_around::ports::TopicPorts;
use topics_server_chat_around::utils::{store, topics};
use topics_server_claude_code::api::SessionTracker;
use topics_server_claude_code::session::tracker::Tracker;
use topics_server_core::rusqlite::{self, params, types::ValueRef, Connection};
use topics_server_core::{dirs, js, Ctx, Reply};
use topics_server_machine::time::device_zone;
use topics_server_metering::money::history::{usage_history_file, ReadingsCache};
use topics_server_native_agent::access::base_url;
use topics_server_native_agent::access::Env as EngineEnv;
use topics_server_db::Database;
use topics_server_fleet::api::processes::SpawnOptions;
use topics_server_shared::ports::{self, BoundedResult, ProcessTree, TaskIdRef};
use topics_server_shared::server::ask_user_bridge::AskUserBridge;
use topics_server_shared::server::provider_hold::{ProviderHoldDeps, ProviderHolds};
use topics_server_shared::server::shutdown_hooks::ShutdownHooks;
use topics_server_shared::server::slash_command_source::EngineCommand;
use topics_server_shared::services::lifecycle_hooks::{default_lifecycle_hooks};
use topics_server_shared::services::profile_stats::ProfileStatsCache;
use topics_server_shared::services::retirement::{self, ReconcileDeps};
use topics_server_system_around::integrations::provider_hold::provider_hold_frame;

use topics_server_terminals::api::TerminalsHandle;

use crate::wire::review::ChatWiring;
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

/// The registries of a retirement at boot, over the connection of the one handle.
struct Registries<'a> {
    app: &'a Arc<App>,
    db: &'a Connection,
}

impl ReconcileDeps for Registries<'_> {
    fn archive_topic(&self, topic_id: &str, reason: &str) -> Result<(), String> {
        // The singleton keeps its transcript: it loses the fact, never the chat.
        if is_global_orchestrator_topic(self.db, topic_id) {
            return retirement::clear_retirement(self.db, "topic", topic_id).map(drop);
        }
        let host = Archive { app: self.app, db: self.db, reason };
        let done = archive_topic_fully(&host, topic_id, &js::iso_time(js::now_ms()))?;
        if let Some(error) = done.purge_error {
            eprintln!("[archive] purge di ui_state fallita per topicId={topic_id}: {error}");
        }
        Ok(())
    }

    fn should_retire_topic(&self, topic_id: &str) -> bool {
        !is_global_orchestrator_topic(self.db, topic_id)
    }

    /// `tabCloseArchives` (`server/lib/tab-close-policy.ts`).
    fn tab_close_archives(&self) -> bool {
        let value: Option<String> = self.db.query_row("SELECT value FROM ui_state WHERE key = 'settings'", [], |r| r.get(0)).ok().flatten();
        value.and_then(|v| serde_json::from_str::<Value>(&v).ok()).is_some_and(|v| v["closeArchives"] == true)
    }

    /// `restoreTopic` (`server/boot/routers-first.ts`): only the protected topic.
    fn restore_topic(&self, topic_id: &str) -> Result<(), String> {
        if !is_global_orchestrator_topic(self.db, topic_id) {
            return Ok(());
        }
        let host = Archive { app: self.app, db: self.db, reason: "system" };
        let Some(mut topic) = host.topic_by_id(topic_id) else { return Ok(()) };
        host.clear_retirement(topic_id);
        if topic["archived"].as_bool() != Some(true) && topic["archived"].as_i64().unwrap_or(0) == 0 {
            return Ok(());
        }
        topic["archived"] = false.into();
        topic["updatedAt"] = js::iso_time(js::now_ms()).into();
        host.save_topic(&topic)?;
        host.set_attention_closed(topic_id, false);
        host.broadcast(json!({ "type": "topic:archived", "topic": topic }));
        host.broadcast(json!({ "type": "topic:updated", "topic": topic }));
        Ok(())
    }

    /// Runs before the roster of the boot is restored, so there is no live PTY
    /// here and `retire_swept` does what Bun's `closed` retirement does.
    fn retire_terminal(&self, session_id: &str) -> Result<(), String> {
        let terminals = self.app.services.find::<TerminalsHandle>().ok_or("not wired: server-terminals::api::TerminalsHandle")?;
        terminals.0.retire_swept(session_id);
        Ok(())
    }
}

/// What reading a whole topic needs.
struct Topics;

impl TopicPorts for Topics {
    fn global_orchestrator_topic_ids(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        let mut statement = db.prepare_cached("SELECT topic_id FROM global_orchestrator_sessions")?;
        let ids = statement.query_map([], |r| r.get(0))?.collect();
        ids
    }
    fn limited_chat_keys(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        Ok(limited_chat_keys(Some(db))?.into_iter().collect())
    }
    fn chat_tools(&self, db: &Connection, session_key: &str) -> rusqlite::Result<Option<Vec<String>>> {
        read_chat_tools(Some(db), session_key)
    }
}

/// The dependencies of `archiveTopicFully` at boot, when no window is connected yet.
struct Archive<'a> {
    app: &'a Arc<App>,
    db: &'a Connection,
    reason: &'a str,
}

impl Archive<'_> {
    /// `mutateAllUiState`: the changed records in one transaction, then said.
    fn rewrite_ui_state(&self, mutate: &dyn Fn(&mut Value) -> bool) -> rusqlite::Result<()> {
        let transaction = self.db.unchecked_transaction()?;
        let rows: Vec<(String, Option<String>)> = transaction
            .prepare("SELECT key, value FROM ui_state")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut seq: i64 = transaction.query_row("SELECT COALESCE(MAX(server_seq), 0) FROM ui_state", [], |r| r.get(0))?;
        let mut frames = Vec::new();
        for (key, raw) in rows {
            let Some(mut value) = raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()) else { continue };
            if !mutate(&mut value) {
                continue;
            }
            seq += 1;
            transaction.execute(
                "UPDATE ui_state SET value = ?, payload_version = 2, server_seq = ?, updated_at = datetime('now') WHERE key = ?",
                params![js::stringify(&value), seq, key],
            )?;
            frames.push(json!({ "type": "ui-state:updated", "key": key, "value": value, "payload_version": 2, "server_seq": seq }));
        }
        transaction.commit()?;
        frames.into_iter().for_each(|frame| self.broadcast(frame));
        Ok(())
    }
}

impl ArchiveHost for Archive<'_> {
    fn topic_by_id(&self, id: &str) -> Option<Value> {
        topics::topic_by_id(self.db, &Topics, id).unwrap_or_else(|error| {
            eprintln!("[retirement] topic {id} not read: {error}");
            None
        })
    }
    fn save_topic(&self, topic: &Value) -> Result<(), String> {
        topics::save_single_topic(self.db, topic).map_err(|e| e.to_string())
    }
    fn unread_count(&self, topic_id: &str) -> f64 {
        store::unread_of(self.db, topic_id).unwrap_or(0) as f64
    }
    fn save_unread(&self, topic_id: &str, last_read_at: &str, unread_count: u32) -> Result<(), String> {
        let mut entries = Map::new();
        entries.insert(topic_id.to_string(), json!({ "lastReadAt": last_read_at, "unreadCount": unread_count }));
        store::save_unread_entries(self.db, &entries).map_err(|e| e.to_string())
    }
    fn broadcast(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }
    fn purge_from_ui_state(&self, topic_id: &str) -> Result<(), String> {
        let engine = self.app.services.find::<ChromiumEngine>();
        purge_topic_browser_state(self.db, &[topic_id.to_string()], &|frame| self.broadcast(frame), &|context| {
            let Some(engine) = engine.clone() else { return };
            let context = context.to_string();
            // No such context is the common case, and nothing to say.
            tokio::spawn(async move { drop(engine.destroy_context(&context).await) });
        });
        let now = js::now_ms();
        self.rewrite_ui_state(&|value| remove_topic_from_ui_state_value(value, topic_id, now)).map_err(|e| e.to_string())
    }
    fn restore_in_ui_state(&self, topic_id: &str) {
        if let Err(error) = self.rewrite_ui_state(&|value| retract_topic_tombstone_from_ui_state_value(value, topic_id)) {
            eprintln!("[retirement] ui_state of {topic_id} not restored: {error}");
        }
    }
    fn park_claude_session(&self, session_key: &str) {
        let Some(tracker) = self.app.services.find::<Tracker>() else {
            eprintln!("[retirement] not wired: server-claude-code::session::tracker::Tracker");
            return;
        };
        if let Some(state) = tracker.get_session_by_key(session_key) {
            tracker.note_dormant(&state.claude_session_id, None);
        }
    }
    fn stop_processes(&self, topic_id: &str) {
        match self.app.services.find::<ChatWiring>() {
            Some(chats) => chats.stop_topic_processes_and_preview(topic_id),
            None => eprintln!("[retirement] not wired: server-review::preview::ChatPreviewWiring"),
        }
    }
    fn record_retirement(&self, topic_id: &str, at: &str) {
        if let Err(error) = retirement::record_retirement(self.db, "topic", topic_id, Some(at), Some(self.reason)) {
            eprintln!("[retirement] topic {topic_id} not recorded: {error}");
        }
    }
    fn clear_retirement(&self, topic_id: &str) {
        if let Err(error) = retirement::clear_retirement(self.db, "topic", topic_id) {
            eprintln!("[retirement] topic {topic_id} not cleared: {error}");
        }
    }
    fn cancel_pending_ask(&self, session_key: &str, reason: &str) {
        if let Some(asks) = self.app.services.find::<AskUserBridge>() {
            asks.cancel_ask(session_key, Some(reason));
        }
    }
    fn set_attention_closed(&self, topic_id: &str, archived: bool) {
        match self.app.services.find::<Mutex<AttentionStore>>() {
            Some(store) => {
                store.lock().unwrap_or_else(|p| p.into_inner()).set_closed(&topic_subject(topic_id), Some(archived), None, None);
            }
            None => eprintln!("[retirement] not wired: server-attention::attention::store::AttentionStore"),
        }
    }
}

/// The last quota sample of the account, as the metering wiring caches it. The
/// label of the running account is not published by any sampler, which is what
/// Bun answers before its first round: the fullest window.
struct Quota(Weak<App>);

impl ports::QuotaReadings for Quota {
    fn current_five_hour(&self, now_ms: f64, rotating: bool) -> Option<ports::FiveHourReading> {
        let app = self.0.upgrade()?;
        let cache = app.services.find::<ReadingsCache>()?;
        let file = usage_history_file(std::env::var("TOPICS_USAGE_HISTORY_DIR").ok().as_deref(), &app.ctx.home);
        let five = cache.current_five_hour(now_ms, &file, None, rotating)?;
        Some(ports::FiveHourReading { utilization: five.utilization, resets_at_ms: Some(five.resets_at_ms), observed_at_ms: five.observed_at_ms })
    }
}

struct BaseUrl;

impl ports::AnthropicBaseUrl for BaseUrl {
    fn anthropic_base_url(&self) -> String {
        base_url::base_url(&EngineEnv::process())
    }
}

fn holds(app: &Arc<App>) -> ProviderHolds {
    let db = app.ctx.db.clone();
    let zone = move || {
        let env = topics_server_machine::Env::from_process();
        let zone = db
            .read_blocking(|db| Ok(device_zone(Some(db), &env)))
            .unwrap_or_else(|_| device_zone(None, &env));
        zone.iana_name().unwrap_or("UTC").to_string()
    };
    let deps = ProviderHoldDeps { zone: Arc::new(zone), quota: Arc::new(Quota(Arc::downgrade(app))), base_url: Arc::new(BaseUrl) };
    ProviderHolds::new(Arc::new(ports::SystemClock), deps)
}

/// Every change of the hold and every usage reading goes to the windows
/// (`boot/reattach.ts`), and what a previous process left in force is adopted.
fn start_holds(app: &Arc<App>) {
    let Some(holds) = app.services.find::<ProviderHolds>() else { return };
    // A listener may be told from a thread that is not of the runtime.
    let runtime = tokio::runtime::Handle::current();
    let (events, spawned) = (app.ctx.events.clone(), runtime.clone());
    holds.on_provider_hold(move |hold| {
        let _guard = spawned.enter();
        let hold = hold.and_then(|h| serde_json::to_value(h).ok());
        events.publish(provider_hold_frame(hold.as_ref()));
    });
    let events = app.ctx.events.clone();
    holds.on_plan_usage(move |usage| {
        let _guard = runtime.enter();
        events.publish(match usage {
            Some(u) => json!({ "type": "provider:usage", "fiveHour": u.five_hour, "sevenDay": u.seven_day, "observedAtMs": u.observed_at_ms }),
            None => json!({ "type": "provider:usage", "fiveHour": null, "sevenDay": null, "observedAtMs": js::now_ms() }),
        });
    });
    if let Some(restored) = holds.configure_provider_hold_store(&dirs::state_dir(&app.root).join("provider-hold.json"), holds.now()) {
        println!("[provider-hold] restored from disk: {}", restored.reason);
    }
}

/// `GET /api/open` (`routes/open.ts`): what is open, and where the registers
/// disagree. Read only: repairing belongs to the reconciliation at boot.
async fn open(State(ctx): State<Ctx>) -> Response {
    let listed = ctx.db.read(|db| Ok(retirement::list_open(db))).await;
    let inventory = match listed {
        Ok(Ok(inventory)) => inventory,
        Ok(Err(error)) => return Reply::error(500, &error),
        Err(error) => return Reply::error(500, &error.to_string()),
    };
    let counts = json!({
        "topics": inventory.topics.len(),
        "terminals": inventory.terminals.len(),
        "divergences": inventory.divergences.len(),
    });
    match serde_json::to_value(&inventory) {
        Ok(mut body) => {
            body["counts"] = counts;
            Reply::json(body)
        }
        Err(error) => Reply::error(500, &error.to_string()),
    }
}

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(holds(app)));
    app.services.put(Arc::new(ShutdownHooks::default()));
    let home = dirs::topics_home().to_string_lossy().into_owned();
    app.services.put(Arc::new(default_lifecycle_hooks(move || home.clone(), Arc::new(SharedPorts))));
    app.services.put(Arc::new(Mutex::new(ProfileStatsCache::default())));
    app.services.put(Arc::new(SharedPorts));
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new().route("/api/open", get(open))
}

/// The reconciliations of Bun's boot that only touch the database, run before
/// the first request is taken (`boot/heartbeat.ts`, `boot/terminals-ws.ts`).
pub fn start(app: &Arc<App>) {
    start_holds(app);
    let Some(handle) = app.services.find::<Mutex<Option<Database>>>() else { return };
    let handle = handle.lock().unwrap_or_else(|p| p.into_inner());
    let Some(db) = handle.as_ref().map(Database::connection) else { return };
    match retirement::reconcile(db, &Registries { app, db }) {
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

#[cfg(test)]
mod tests {
    use super::*;

    /// A tab closed and never honoured, as a boot finds it: with everything else installed.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_boot_archives_the_chat_and_drops_the_terminal_of_a_closed_tab() {
        let folder = std::env::temp_dir().join(format!("wire-shared-retire-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        let data = folder.join("data");
        let database = Database::open(
            &topics_server_db::OpenOptions { data_dir: data.clone(), ..Default::default() },
            &topics_server_db::SystemEnv,
        )
        .unwrap();
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
            home: folder.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        let app = App::build(ctx, folder.clone(), 1);
        let db = database.connection();
        db.execute_batch(
            "PRAGMA foreign_keys = OFF;
             INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t1', 'n', 'n', 's1', 'now', 'now');
             INSERT INTO terminal_sessions (id, name, type, cwd, created_at) VALUES ('p1', 'n', 'shell', '/nowhere', 'now');
             INSERT INTO ui_state (key, value, updated_at) VALUES ('topic-browser:t1', '{\"tabs\":[]}', 'now');
             INSERT INTO retirements (kind, ref_id, retired_at, reason) VALUES ('topic', 't1', 'now', 'tab-close'), ('terminal', 'p1', 'now', 'tab-close');",
        )
        .unwrap();

        let done = retirement::reconcile(db, &Registries { app: &app, db }).unwrap();

        assert_eq!((done.topics_archived, done.terminals_retired), (1, 1));
        let count = |sql: &str| db.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(count("SELECT archived FROM topics WHERE id = 't1'"), 1);
        assert_eq!(count("SELECT COUNT(*) FROM terminal_sessions"), 0);
        assert_eq!(count("SELECT COUNT(*) FROM ui_state WHERE key = 'topic-browser:t1'"), 0);
        let _ = std::fs::remove_dir_all(&folder);
    }
}
