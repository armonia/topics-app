//! `native/server-agents-around` in the server without Bun: the sub-agent routes
//! (`/api/sessions/:sessionKey/agents/*`) and the Topics PTYs as the live
//! terminals list reads them.
//!
//! Put in the registry: `Arc<Subagents>`. Neighbours reach it for the roster
//! (`child_phase`), the `Stop` hook (`note_stop_hook`), the boot sweep once the
//! roster is reconciled (`boot_child_sweep`) and the runtime the native engine
//! is built on (`runtime`).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};

use axum::body::Bytes;
use axum::extract::rejection::PathRejection;
use axum::extract::{Path as Segments, Query};
use axum::http::HeaderMap;
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_agents_around::agents::subagent_births::ChildRoom;
use topics_server_attention::api::{chat_background_changed, topic_subject, with_subagent_task, AttentionStore, TaskMap};
use topics_server_attention::ports::SessionSubjects;
use topics_server_capacity::api::{BudgetKnob, CapacityMeter};
use topics_server_dispatcher::api::Dispatch as _;
use topics_server_dispatcher::engine::Handle as DispatcherHandle;
use topics_server_shared::services::agent_census::{board_spawn_refusal, Admission, SpawnRefusal};
use topics_server_tasks::pure::board_contract::effective_dispatch_cap;
use topics_server_tasks::ports::StatusPorts as _;
use topics_server_subagents::{authorized, Answer, Call, Gate, Launcher, Pending, Refusal, Server, Subagents, Term, Terminals, Verb};
use topics_server_chat::checks::session_defaults::resolve_subagent_model_for;
use topics_server_chat::checks::shared_session_defaults::SessionDefaults;
use topics_server_chat::external::claude_transcript_path::{claude_transcript_path, find_claude_transcript};
use topics_server_chat::ports::{DefaultsHost, QuotaBrake};
use topics_server_chat::turn::turn_gate::{project_folder_of_topic, turn_gate, GateScope, TurnOrigin};
use topics_server_chat_around::ports::SubagentExit;
use topics_server_chat_around::subagent_watch::SubagentWatcher;
use topics_server_core::{dirs, js, rusqlite, Ctx, Reply};
use topics_server_metering::api::{budget_folder_for_launch, weekly_budget_refusal, HubBudget};
use topics_server_metering::money::hub_budget::take_pass;
use topics_server_metering::money::ports::Workspace;
use topics_server_metering::money::project_quota::project_id_of_folder;
use topics_server_native_agent::subagent::types::ExitInfo;
use topics_server_native_agent::subagent::NativeSubagents;
use topics_server_system_around::api::LiveTerminal;
use topics_server_system_around::processes::ports::TopicsTerminalsPort;
use topics_server_terminals::api::{TerminalInfo, TerminalsHandle};

use super::tasks::Board;
use crate::App;

/// A line of the log once per process.
fn say_once(line: &str) {
    static SAID: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
    if SAID.lock().unwrap_or_else(|p| p.into_inner()).insert(line.to_string()) {
        eprintln!("[solo] not ported: {line}");
    }
}

// ── The live terminals, through the registry ────────────────────────────────

struct Ptys(Weak<App>);

fn term(t: TerminalInfo) -> Term {
    Term {
        id: t.id,
        name: t.name,
        cwd: t.cwd,
        session_type: t.session_type,
        topic_id: t.topic_id,
        parent_session_key: t.parent_session_key,
        claude_session_id: t.claude_session_id,
        pty_pid: t.pty_pid,
        busy: t.busy,
        created_at: t.created_at,
    }
}

const NO_TERMINALS: &str = "server-terminals::TerminalsHandle";

impl Ptys {
    fn handle(&self) -> Result<Arc<TerminalsHandle>, Refusal> {
        self.0.upgrade().and_then(|app| app.services.find::<TerminalsHandle>()).ok_or_else(|| topics_server_subagents::not_wired(NO_TERMINALS))
    }
}

impl Terminals for Ptys {
    fn list(&self) -> Result<Vec<Term>, Refusal> {
        Ok(self.handle()?.0.list().into_iter().map(term).collect())
    }

    fn get(&self, id: &str) -> Result<Option<Term>, Refusal> {
        Ok(self.handle()?.0.get(id).map(term))
    }

    fn create(&self, request: Value) -> Pending<'_, Result<Term, Refusal>> {
        let handle = self.handle();
        Box::pin(async move { handle?.0.create(request).await.map(term).map_err(|e| (e.status, e.message)) })
    }

    fn write(&self, id: &str, data: String) -> Pending<'_, Result<(), Refusal>> {
        let (handle, id) = (self.handle(), id.to_string());
        Box::pin(async move { handle?.0.write(&id, data).await.map_err(|e| (e.status, e.message)) })
    }

    fn buffer(&self, id: &str) -> Pending<'_, Option<String>> {
        let (handle, id) = (self.handle(), id.to_string());
        Box::pin(async move { handle.ok()?.0.buffer(&id).await })
    }

    fn screen(&self, id: &str) -> Pending<'_, Option<String>> {
        let (handle, id) = (self.handle(), id.to_string());
        Box::pin(async move { handle.ok()?.0.screen(&id).await })
    }

    fn close(&self, id: &str) -> Pending<'_, bool> {
        let (handle, id) = (self.handle(), id.to_string());
        Box::pin(async move {
            match handle {
                Ok(handle) => handle.0.close(&id).await,
                Err(_) => false,
            }
        })
    }

    fn broadcast_sessions(&self) {
        if let Ok(handle) = self.handle() {
            handle.0.refresh_roster();
        }
    }

    fn adopt_session_id(&self, id: &str, claude_session_id: &str) {
        if let Ok(handle) = self.handle() {
            handle.0.set_claude_session_id(id, claude_session_id);
        }
    }

    fn set_prompt_snippet(&self, id: &str, snippet: &str) {
        if let Ok(handle) = self.handle() {
            handle.0.set_spawn_prompt_snippet(id, Some(snippet.to_string()));
        }
    }

    fn park(&self, id: &str, idle_ms: i64, before_kill: &dyn Fn()) -> bool {
        self.handle().is_ok_and(|handle| handle.0.park_child(id, idle_ms, before_kill))
    }
}

// ── The neighbours ──────────────────────────────────────────────────────────

/// `projectIdForPath` and what else the folder resolver of the usage card asks.
struct Boards {
    ctx: Ctx,
}

impl Workspace for Boards {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_usage::projects::project_id_for_path(path)
    }

    fn board_project_for_session(&self, db: &rusqlite::Connection, session_key: &str) -> rusqlite::Result<Option<String>> {
        Ok(topics_server_shared::services::agent_census::board_task_for_session(db, session_key)?.map(|t| t.project_id))
    }

    /// Only the money views read it, never the folder resolver.
    fn channel_only_people(&self, _db: &rusqlite::Connection) -> rusqlite::Result<HashSet<String>> {
        Ok(HashSet::new())
    }

    fn is_channel_icon(&self, icon: &str) -> bool {
        topics_server_shared::shared::channel_origin::channel_kind_of_icon(Some(icon)).is_some()
    }

    fn find_claude_transcript(&self, cwd: &str, claude_session_id: &str) -> Option<PathBuf> {
        find_claude_transcript(&self.ctx.home, cwd, claude_session_id)
    }

    fn claude_transcript_path(&self, cwd: &str, claude_session_id: &str) -> PathBuf {
        claude_transcript_path(&self.ctx.home, cwd, claude_session_id)
    }

    fn newest_claude_opus(&self) -> String {
        topics_server_shared::shared::claude_model_id::CLAUDE_NEWEST.opus.to_string()
    }

    /// `worktreeRootDir`: the environment, the Settings value, then `<topics home>/worktrees`.
    fn worktrees_root(&self) -> PathBuf {
        if let Some(dir) = std::env::var_os("TOPICS_WORKTREES_DIR").filter(|d| !d.is_empty()) {
            return dir.into();
        }
        self.ctx
            .db
            .read_blocking(|c| c.query_row("SELECT worktree_root FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0)))
            .ok()
            .flatten()
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| dirs::topics_home().join("worktrees"))
    }
}

struct Brake {
    app: Weak<App>,
    boards: Arc<Boards>,
}

impl Brake {
    fn project_of(&self, db: &rusqlite::Connection, folder: &str) -> Result<String, String> {
        project_id_of_folder(db, self.boards.clone(), &self.boards.ctx.home, folder).map_err(|e| e.to_string())
    }

    /// The hub's weekly budgets, as the metering wiring holds them.
    fn hub(&self) -> Option<Arc<HubBudget>> {
        let found = self.app.upgrade()?.services.find::<HubBudget>();
        if found.is_none() {
            say_once("not wired: server-metering::money::hub_budget::HubBudget (no hub budget is checked)");
        }
        found
    }
}

impl QuotaBrake for Brake {
    fn project_is_paused(&self, db: &rusqlite::Connection, project_id: &str, now_ms: i64) -> bool {
        topics_server_shared::services::project_pause::project_is_paused(db, Some(project_id), now_ms)
    }

    fn budget_folder_for_launch(&self, db: &rusqlite::Connection, session_key: Option<&str>, folder: Option<&str>, target: Option<&str>) -> Option<String> {
        let coordinators = std::env::var("TOPICS_COORDINATOR_FOLDERS").unwrap_or_default();
        budget_folder_for_launch(db, self.boards.as_ref(), session_key, folder, target, &coordinators)
    }

    /// Unknown (no hub, or no recent reading) refuses nothing, as in Bun.
    fn weekly_budget_overrun(&self, db: &rusqlite::Connection, folder: Option<&str>, now_ms: i64) -> Option<(String, String)> {
        let over = self.hub()?.weekly_overrun(folder, now_ms as f64, Some(db))?;
        let refusal = weekly_budget_refusal(&over);
        Some((over.name, refusal))
    }

    fn take_pass(&self, db: &rusqlite::Connection, project_name: &str, now_ms: i64) -> bool {
        take_pass(Some(db), project_name, now_ms as f64)
    }

    fn project_id_of_folder(&self, db: &rusqlite::Connection, folder: &str) -> Result<Option<String>, String> {
        self.project_of(db, folder).map(Some)
    }
}

struct Defaults(Option<String>);

impl DefaultsHost for Defaults {
    fn effort_tiers(&self) -> Vec<String> {
        topics_server_shared::shared::effort::EFFORT_TIERS.iter().map(|s| s.to_string()).collect()
    }
    fn subagent_models(&self) -> Vec<String> {
        topics_server_shared::shared::subagent_models::SUBAGENT_MODELS.iter().map(|s| s.to_string()).collect()
    }
    fn task_subagent_model(&self) -> Option<String> {
        self.0.clone()
    }
    /// The trait asks for it; resolving a model only reads. The writer is the
    /// projects route (`server-projects`).
    fn write_project_defaults(&self, _project_id: &str, _defaults: &SessionDefaults) -> Result<(), String> {
        Err("the sub-agent routes never write project defaults".into())
    }
}

struct Neighbours {
    app: Weak<App>,
    boards: Arc<Boards>,
    runtime: Handle,
}

impl Neighbours {
    fn read<T>(&self, query: impl FnOnce(&rusqlite::Connection) -> T) -> Option<T> {
        self.boards.ctx.db.read_blocking(|c| Ok(query(c))).map_err(|e| eprintln!("[subagents] read failed: {e}")).ok()
    }

    fn brake(&self) -> Brake {
        Brake { app: self.app.clone(), boards: self.boards.clone() }
    }

    /// The dispatcher's answer for one sub-agent. `None`: the machine cannot be asked.
    fn child_admission(&self) -> Option<Value> {
        let Some(dispatcher) = self.app.upgrade()?.services.find::<DispatcherHandle>() else {
            say_once("not wired: server-dispatcher::engine::Handle (no dispatcher runs: the machine is unmeasured for sub-agents)");
            return None;
        };
        dispatcher.child_admission_preview()
    }

    /// `boardAgentCap`: the board's cap, read now. 3, the menu's default, when nothing can be read.
    fn board_agent_cap(&self, db: &rusqlite::Connection) -> f64 {
        let Some(app) = self.app.upgrade() else { return 3.0 };
        let Some(board) = app.services.find::<Board>() else {
            say_once("not wired: server-tasks board (the default cap of 3 is applied)");
            return 3.0;
        };
        let cap = board.read_global_cap(db);
        let live = topics_server_shared::services::agent_census::live_agent_count(db, None).unwrap_or(0);
        let settings = topics_server_shared::services::app_settings::get_app_settings(db);
        let runtime = topics_server_shared::services::app_settings::resolve_agent_runtime(&settings, &topics_server_shared::api::process_env());
        let recommended = app.services.find::<CapacityMeter>().map(|meter| meter.compute(live as f64, runtime == "cli", &BudgetKnob::default()).recommended);
        effective_dispatch_cap(cap["auto"] != Value::Bool(false), cap["max"].as_f64().unwrap_or(3.0), recommended)
    }

    /// `boardSpawnRefusal` with `boardAgentCap` and `boardSpawnMode`.
    fn board_spawn(&self, db: &rusqlite::Connection, parent_key: &str) -> rusqlite::Result<SpawnRefusal> {
        let by_resources = self
            .app
            .upgrade()
            .and_then(|app| app.services.find::<Board>())
            .is_some_and(|board| board.read_global_cap(db)["mode"] == "resources");
        let admission = by_resources.then(|| self.child_admission().and_then(|a| serde_json::from_value::<Admission>(a).ok()));
        let cap = if by_resources { 0.0 } else { self.board_agent_cap(db) };
        board_spawn_refusal(db, parent_key, cap, admission.as_ref().map(Option::as_ref))
    }

    /// `launcherProjectId`: the parent chat's project, else the folder of its
    /// terminal, else the fallback.
    fn launcher_project(&self, db: &rusqlite::Connection, brake: &Brake, who: &Launcher<'_>) -> Option<String> {
        project_folder_of_topic(db, who.topic_id)
            .or_else(|| who.parent_cwd.map(str::to_string))
            .or_else(|| who.fallback_cwd.map(str::to_string))
            .and_then(|folder| brake.project_of(db, &folder).ok())
    }
}

impl Server for Neighbours {
    fn launch_gate(&self, source: &str, who: &Launcher<'_>, target_folder: Option<&str>) -> Gate {
        let brake = self.brake();
        let answer = self.read(|db| {
            let project = self.launcher_project(db, &brake, who);
            let folder = project_folder_of_topic(db, who.topic_id).or_else(|| who.parent_cwd.or(who.fallback_cwd).map(str::to_string));
            let scope = GateScope { folder: folder.as_deref(), session_key: Some(who.parent_key), target_folder };
            turn_gate(db, &brake, &TurnOrigin::Automation(source.into()), project.as_deref(), js::now_ms(), &scope)
        });
        // Fail open, as the gate of Bun: a pause that cannot be read blocks nobody.
        match answer {
            Some(a) => Gate { allowed: a.allowed, reason: a.reason.map(Into::into), message: a.message.map(Into::into) },
            None => Gate { allowed: true, reason: None, message: None },
        }
    }

    fn folder_allowed(&self, folder: &str) -> bool {
        let brake = self.brake();
        self.read(|db| {
            let project = brake.project_of(db, folder).ok();
            turn_gate(db, &brake, &TurnOrigin::Automation("agent-spawn".into()), project.as_deref(), js::now_ms(), &GateScope::default()).allowed
        })
        .unwrap_or(true)
    }

    fn task_subagent_model(&self, cwd: &str, who: &Launcher<'_>) -> Option<String> {
        let brake = self.brake();
        self.read(|db| {
            let project = brake.project_of(db, cwd).ok().or_else(|| self.launcher_project(db, &brake, who));
            let global = topics_server_shared::services::app_settings::resolve_task_subagent_model(
                &topics_server_shared::services::app_settings::get_app_settings(db),
            );
            resolve_subagent_model_for(db, &Defaults(global), project.as_deref())
        })
        .flatten()
    }

    fn board_refusal(&self, parent_key: &str) -> Result<Option<(u16, String)>, Refusal> {
        // Only the session of a dispatched card spends the board's room.
        let task = self
            .read(|db| topics_server_shared::services::agent_census::board_task_for_session(db, parent_key).ok().flatten())
            .flatten();
        if task.is_none() {
            return Ok(None);
        }
        let Some(Ok(refusal)) = self.read(|db| self.board_spawn(db, parent_key)) else {
            return Err((500, "Internal server error".into()));
        };
        Ok(refusal_text(&refusal).map(|text| (429, text)))
    }

    /// `childMachineRoom`: only the RAM and disk floor refuses a child.
    fn machine_room(&self) -> Option<ChildRoom> {
        Some(child_room(&self.child_admission()?))
    }

    fn natives(&self) -> Option<Arc<NativeSubagents>> {
        self.app.upgrade()?.services.find::<NativeSubagents>()
    }

    fn deliver_result(&self, info: ExitInfo) -> Result<(), String> {
        let Some(app) = self.app.upgrade() else { return Ok(()) };
        let Some(watcher) = app.services.find::<SubagentWatcher>() else {
            return Err("not wired: server-chat-around::SubagentWatcher (the result stays owed on its row)".into());
        };
        let status = info.outcome.status.clone();
        let (child, turn) = (info.child_id.clone(), info.turn);
        let owed = |done: fn(&Subagents, &str, i64, &str)| -> Arc<dyn Fn() + Send + Sync> {
            let (app, child, status) = (self.app.clone(), child.clone(), status.clone());
            Arc::new(move || {
                if let Some(subagents) = app.upgrade().and_then(|a| a.services.find::<Subagents>()) {
                    done(&subagents, &child, turn, &status);
                }
            })
        };
        watcher.deliver_exit(SubagentExit {
            parent_session_key: info.parent_session_key.clone(),
            row_written: info.row_written,
            settle: Some(owed(|s, child, turn, status| s.runtime().settle_result(child, turn, status))),
            mark_row_written: Some(owed(|s, child, turn, status| s.runtime().mark_row_written(child, turn, status))),
            info: serde_json::to_value(&info).map_err(|e| e.to_string())?,
        })
    }

    /// Off the caller's thread: it may hold the runtime's turn or the database.
    fn wait_changed(&self, parent_session_key: &str) {
        let (app, parent) = (self.app.clone(), parent_session_key.to_string());
        self.runtime.spawn_blocking(move || note_wait_changed(&app, &parent));
    }
}

/// The text of a board refusal, as `routes/terminal.ts` words it.
fn refusal_text(refusal: &SpawnRefusal) -> Option<String> {
    Some(match refusal.code? {
        "depth" => "sub-agent depth limit (1) reached: a board sub-agent cannot spawn its own".to_string(),
        "machine" => {
            let blocked = refusal.blocked_by.clone().flatten().filter(|b| !b.is_empty()).map(|b| format!(" ({b})")).unwrap_or_default();
            format!("machine budget reached{blocked}: no room for another sub-agent")
        }
        _ => format!("board concurrency cap reached ({}/{} live agents)", refusal.live.unwrap_or(0), refusal.cap.unwrap_or(0.0)),
    })
}

fn child_room(admission: &Value) -> ChildRoom {
    let admit = admission["admit"] == true || admission["blockedBy"] != "floor";
    let reason = if admit { String::new() } else { admission["reason"].as_str().unwrap_or("memory or disk floor").to_string() };
    ChildRoom {
        admit,
        reason,
        need_gb: admission["memoryNeedGB"].as_f64(),
        free_gb: admission["memoryFreeGB"].as_f64(),
        memory_unknown: admission["memoryUnknown"] == true,
    }
}

struct ChatSubject<'a>(&'a rusqlite::Connection);

impl SessionSubjects for ChatSubject<'_> {
    fn subject_for_session_key(&self, session_key: &str) -> Option<String> {
        let sql = "SELECT id FROM topics WHERE session_key = ? LIMIT 1";
        self.0.query_row(sql, [session_key], |r| r.get::<_, String>(0)).ok().map(|id| topic_subject(&id))
    }

    /// The chat's task map belongs to the chat, never to a card.
    fn card_for_session(&self, _session_key: &str) -> Option<String> {
        None
    }
}

/// The observer of `noteSubagentWaitChanged`: the parent chat's task map gets
/// its sub-agents as they are now, and every window refetches the background.
/// Commands and external waits have triggers of their own: left as they are.
pub(crate) fn note_wait_changed(app: &Weak<App>, parent: &str) {
    let Some(app) = app.upgrade() else { return };
    let topic = app.ctx.db.read_blocking(|c| Ok(ChatSubject(c).subject_for_session_key(parent))).ok().flatten();
    let Some(subject) = topic else { return };
    if let Some(id) = topics_server_attention::api::topic_id_of_subject(&subject) {
        app.ctx.events.publish(json!({ "type": "background:changed", "topicId": id, "sessionKey": parent }));
    }
    let (Some(subagents), Some(store)) = (app.services.find::<Subagents>(), app.services.find::<Mutex<AttentionStore>>()) else {
        say_once("not wired: server-attention::AttentionStore (a sub-agent's wait does not reach the chat's state)");
        return;
    };
    let owed = subagents.runtime().wake_state(parent);
    let read = app.ctx.db.read_blocking(|c| {
        let mut store = store.lock().unwrap_or_else(|p| p.into_inner());
        let tasks: TaskMap = store.get_attention(&subject)["background"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|task| {
                let mut task = task.as_object()?.clone();
                let id = task.remove("id")?.as_str()?.to_string();
                Some((id, Value::Object(task)))
            })
            .collect();
        let folded = with_subagent_task(&tasks, owed, &js::iso_time(js::now_ms()));
        chat_background_changed(&mut store, &ChatSubject(c), parent, &folded.tasks);
        Ok(())
    });
    if let Err(error) = read {
        eprintln!("[subagents] the parent chat's tasks were not rewritten: {error}");
    }
}

// ── Live terminals ──────────────────────────────────────────────────────────

/// `listTopicsLiveTerminals`, `readTopicsTerminalScreen`, `writeTopicsTerminal`.
///
/// The `/api/live-terminals` routes are registered by the system-around wiring:
/// it takes this from the registry, where it is put at install.
pub(crate) struct TopicsPtys {
    app: Weak<App>,
    runtime: Handle,
}

impl TopicsPtys {
    fn handle(&self) -> Option<Arc<TerminalsHandle>> {
        self.app.upgrade()?.services.find::<TerminalsHandle>()
    }
}

impl TopicsTerminalsPort for TopicsPtys {
    fn topics(&self) -> Option<Vec<LiveTerminal>> {
        self.handle()?.0.live_rows().into_iter().map(|row| serde_json::from_value(row).ok()).collect()
    }

    fn topics_screen(&self, session_id: &str) -> Result<Option<String>, String> {
        let handle = self.handle().ok_or_else(|| "not wired: server-terminals::readTopicsTerminalScreen".to_string())?;
        if handle.0.get(session_id).is_none() {
            return Ok(None);
        }
        Ok(self.runtime.block_on(handle.0.screen(session_id)))
    }

    fn topics_send(&self, session_id: &str, data: &str) -> bool {
        // The paste of a long text spawns the Enter: it needs the runtime.
        let _inside = self.runtime.enter();
        self.handle().is_some_and(|handle| handle.0.submit(session_id, data.to_string()))
    }
}

// ── Routes ──────────────────────────────────────────────────────────────────

fn respond(answer: Answer) -> Response {
    if answer.status < 400 {
        return Reply::json_status(answer.status, answer.body);
    }
    Reply::error(answer.status, answer.body["error"].as_str().unwrap_or("error"))
}

struct Asked {
    verb: Verb,
    parts: Result<Segments<HashMap<String, String>>, PathRejection>,
    query: HashMap<String, String>,
    headers: HeaderMap,
    body: Bytes,
}

async fn agents(subagents: Arc<Subagents>, asked: Asked) -> Response {
    // `decodeURIComponent` of Bun throws on a bad escape.
    let Ok(Segments(mut parts)) = asked.parts else { return Reply::error(500, "Internal server error") };
    let call = Call {
        verb: asked.verb,
        parent_key: parts.remove("sessionKey").unwrap_or_default(),
        agent_id: parts.remove("agentId").unwrap_or_default(),
        query: asked.query,
        body: serde_json::from_slice(&asked.body).ok(),
        authorized: authorized(asked.headers.iter().map(|(k, v)| (k.as_str(), v.as_bytes())), &dirs::topics_home().to_string_lossy()),
    };
    respond(subagents.answer(call).await)
}

pub fn install(app: &Arc<App>) {
    let boards = Arc::new(Boards { ctx: app.ctx.clone() });
    let server = Arc::new(Neighbours { app: Arc::downgrade(app), boards, runtime: Handle::current() });
    let ptys = Arc::new(Ptys(Arc::downgrade(app)));
    app.services.put(Arc::new(TopicsPtys { app: Arc::downgrade(app), runtime: Handle::current() }));
    app.services.put(Subagents::new(app.ctx.db.clone(), app.ctx.home.clone(), ptys, server, Handle::current()));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let subagents = app.services.get::<Subagents>();
    let route = |verb: Verb| {
        let subagents = subagents.clone();
        move |parts: Result<Segments<HashMap<String, String>>, PathRejection>, Query(query): Query<HashMap<String, String>>, headers: HeaderMap, body: Bytes| {
            agents(subagents.clone(), Asked { verb, parts, query, headers, body })
        }
    };
    let base = "/api/sessions/{sessionKey}/agents";
    Router::new()
        .route(base, get(route(Verb::List)))
        .route(&format!("{base}/spawn"), post(route(Verb::Spawn)))
        .route(&format!("{base}/{{agentId}}/send"), post(route(Verb::Send)))
        .route(&format!("{base}/{{agentId}}/read"), get(route(Verb::Read)))
        .route(&format!("{base}/{{agentId}}/stop"), post(route(Verb::Stop)))
        .route(&format!("{base}/{{agentId}}/wait"), get(route(Verb::Wait)))
}

/// The watch of the live children's turns runs in every mode, e2e included, as
/// in Bun. The exit notices come from the terminals, which also run the boot
/// sweep once their roster is reconciled: before, it would report living
/// children lost.
pub fn start(app: &Arc<App>) {
    let Some(subagents) = app.services.find::<Subagents>() else { return };
    subagents.start();
    let Some(terminals) = app.services.find::<TerminalsHandle>() else {
        say_once("not wired: server-terminals::TerminalsHandle (no sub-agent can run)");
        return;
    };
    let watched = Arc::downgrade(&subagents);
    terminals.0.on_exit(Box::new(move |ended, exit_code| {
        if let Some(subagents) = watched.upgrade() {
            subagents.report_child_end(&term(ended.clone()), exit_code, "exited");
        }
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refused(code: &'static str, blocked_by: Option<Option<String>>) -> SpawnRefusal {
        SpawnRefusal { ok: false, code: Some(code), live: Some(3), cap: Some(3.0), blocked_by }
    }

    #[test]
    fn a_board_refusal_reads_as_the_route_of_bun_words_it() {
        assert_eq!(refusal_text(&refused("cap", None)).as_deref(), Some("board concurrency cap reached (3/3 live agents)"));
        assert_eq!(refusal_text(&refused("machine", Some(Some("floor".into())))).as_deref(), Some("machine budget reached (floor): no room for another sub-agent"));
        assert_eq!(refusal_text(&refused("machine", Some(None))).as_deref(), Some("machine budget reached: no room for another sub-agent"));
        assert_eq!(refusal_text(&SpawnRefusal { ok: true, code: None, live: None, cap: None, blocked_by: None }), None);
    }

    #[test]
    fn only_the_floor_closes_the_door_to_one_more_child() {
        assert!(child_room(&json!({ "admit": false, "blockedBy": "quota" })).admit);
        let held = child_room(&json!({ "admit": false, "blockedBy": "floor", "memoryNeedGB": 2.0, "memoryFreeGB": 1.0 }));
        assert_eq!((held.admit, held.reason.as_str(), held.need_gb, held.free_gb), (false, "memory or disk floor", Some(2.0), Some(1.0)));
    }
}
