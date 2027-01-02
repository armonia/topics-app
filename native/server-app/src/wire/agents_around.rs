//! `native/server-agents-around` in the server without Bun: the sub-agent routes
//! (`/api/sessions/:sessionKey/agents/*`) and the Topics PTYs as the live
//! terminals list reads them.
//!
//! Put in the registry: `Arc<Subagents>`. Neighbours reach it for the roster
//! (`child_phase`), the `Stop` hook (`note_stop_hook`), the boot sweep once the
//! roster is reconciled (`boot_child_sweep`) and the runtime the native engine
//! is built on (`runtime`).

mod board;
mod remote_children;
mod waits;
pub(crate) use waits::sync as sync_waits;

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
use serde_json::Value;
use tokio::runtime::Handle;
use topics_server_agents_around::agents::subagent_births::ChildRoom;
use topics_server_subagents::{authorized, Answer, Call, Checkout, Gate, Launcher, Pending, Refusal, RemoteChildren, Server, Subagents, Term, Terminals, Verb};
use topics_server_chat::checks::session_defaults::resolve_subagent_model_for;
use topics_server_chat::checks::shared_session_defaults::SessionDefaults;
use topics_server_chat::external::claude_transcript_path::{claude_transcript_path, find_claude_transcript};
use topics_server_chat::ports::{DefaultsHost, QuotaBrake};
use topics_server_chat::turn::turn_gate::{project_folder_of_topic, turn_gate, GateScope, TurnOrigin};
use topics_server_chat_around::ports::SubagentExit;
use topics_server_chat_around::subagent_watch::SubagentWatcher;
use topics_server_core::{dirs, js, rusqlite, Ctx, Reply};
use topics_server_metering::money::api::{budget_folder_for_launch, weekly_budget_refusal, HubBudget};
use topics_server_metering::money::hub_budget::take_pass;
use topics_server_metering::money::ports::Workspace;
use topics_server_metering::money::project_quota::project_id_of_folder;
use topics_server_native_agent::subagent::types::ExitInfo;
use topics_server_native_agent::subagent::NativeSubagents;
use topics_server_prompt::service::PromptService;
use topics_server_providers::registry::Registry;
use topics_server_shared::server::message_route::sender_of_session;
use topics_server_system_around::api::LiveTerminal;
use topics_server_system_around::processes::ports::TopicsTerminalsPort;
use topics_server_terminals::api::{TerminalInfo, TerminalsHandle};
use topics_server_worktrees::api::{self as worktrees, WorktreeManager};

use crate::wire::chat_api::turn::proven_session;
use crate::wire::fleet::machines::road::NodeRoad;
use crate::App;
use remote_children::Children;

/// A line of the log once per process.
fn say_once(line: &str) {
    static SAID: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
    if SAID.lock().unwrap_or_else(|p| p.into_inner()).insert(line.to_string()) {
        crate::say_not_ported(line);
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
    boards: Arc<Boards>,
    app: Weak<App>,
    runtime: Handle,
}

impl Brake {
    fn project_of(&self, db: &rusqlite::Connection, folder: &str) -> Result<String, String> {
        project_id_of_folder(db, self.boards.clone(), &self.boards.ctx.home, folder).map_err(|e| e.to_string())
    }
}

impl QuotaBrake for Brake {
    fn project_is_paused(&self, db: &rusqlite::Connection, project_id: &str, now_ms: i64) -> bool {
        topics_server_shared::services::project_pause::project_is_paused(db, Some(project_id), now_ms)
    }

    fn budget_folder_for_launch(&self, db: &rusqlite::Connection, session_key: Option<&str>, folder: Option<&str>, target: Option<&str>) -> Option<String> {
        let coordinators = std::env::var("TOPICS_COORDINATOR_FOLDERS").unwrap_or_default();
        budget_folder_for_launch(db, &*self.boards, session_key, folder, target, &coordinators)
    }

    /// The snapshot is the hub's last reading: the route refreshes it first.
    fn weekly_budget_overrun(&self, db: &rusqlite::Connection, folder: Option<&str>, now_ms: i64) -> Option<(String, String)> {
        let Some(hub) = self.app.upgrade().and_then(|app| app.services.find::<HubBudget>()) else {
            say_once("not wired: server-metering::HubBudget (no hub budget is checked)");
            return None;
        };
        let over = hub.weekly_overrun(folder, now_ms as f64, Some(db))?;
        let refusal = weekly_budget_refusal(&over);
        Some((over.name, refusal))
    }

    /// The gate reads on a read only connection: the pass is consumed on the writer.
    fn take_pass(&self, _db: &rusqlite::Connection, project_name: &str, now_ms: i64) -> bool {
        let (db, name) = (self.boards.ctx.db.clone(), project_name.to_string());
        let work = async move { db.write(move |c| Ok(take_pass(Some(c), &name, now_ms as f64))).await };
        let done = match Handle::try_current() {
            Ok(_) => tokio::task::block_in_place(|| self.runtime.block_on(work)),
            Err(_) => self.runtime.block_on(work),
        };
        done.map_err(|e| eprintln!("[subagents] budget pass not read: {e}")).unwrap_or(false)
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
    /// Never called: resolving a sub-agent's model only reads. The write is the
    /// route of `server-projects`.
    fn write_project_defaults(&self, _project_id: &str, _defaults: &SessionDefaults) -> Result<(), String> {
        Err("the sub-agents never write project defaults".into())
    }
}

struct Neighbours {
    app: Weak<App>,
    boards: Arc<Boards>,
    runtime: Handle,
}

impl Neighbours {
    fn brake(&self) -> Brake {
        Brake { boards: self.boards.clone(), app: self.app.clone(), runtime: self.runtime.clone() }
    }

    fn read<T>(&self, query: impl FnOnce(&rusqlite::Connection) -> T) -> Option<T> {
        self.boards.ctx.db.read_blocking(|c| Ok(query(c))).map_err(|e| eprintln!("[subagents] read failed: {e}")).ok()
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

/// The worktree of an isolated child (WORKTREE-14), born as a card's is. Blocks on git and on the install.
fn checkout_for(app: &App, candidates: &[String]) -> Result<Checkout, Refusal> {
    let failed = |why: String| (502, format!("Failed to create worktree for sub-agent: {why}"));
    let cell = |sql: &str, key: &str| {
        let read = app.ctx.db.read_blocking(|c| rusqlite::OptionalExtension::optional(c.query_row(sql, [key], |r| r.get::<_, String>(0))));
        read.map_err(|e| eprintln!("[subagents] read failed: {e}")).ok().flatten()
    };
    let folder = |at: usize| candidates.get(at).map(String::as_str);
    let project = worktrees::resolve_agent_project(
        [folder(0), folder(1), folder(2)],
        |dir| cell("SELECT id FROM projects WHERE path = ?", dir),
        |dir| cell("SELECT project_id FROM worktrees WHERE abs_path = ?", dir),
    )
    .map_err(|refusal| (400, refusal))?;
    let manager = app.services.find::<WorktreeManager>().ok_or_else(|| topics_server_subagents::not_wired("server-worktrees::WorktreeManager"))?;
    let warn = |line: &str| eprintln!("[spawn] {line}");
    let id = worktrees::create_agent_worktree(&manager, &project, worktrees::worktree_ready_timeout(), None, false, &warn)
        .map_err(|e| failed(e.to_string()))?;
    let made = manager.store.get(&id).map_err(|e| failed(e.to_string()))?.ok_or_else(|| (502, format!("worktree {id} created but not readable")))?;
    let project_path = cell("SELECT path FROM projects WHERE id = ?", &project);
    Ok(Checkout { worktree_id: made.id, path: made.abs_path, branch: made.branch_name, project_path })
}

impl Server for Neighbours {
    fn isolated_checkout(&self, candidates: Vec<String>) -> Pending<'_, Result<Checkout, Refusal>> {
        let app = self.app.clone();
        Box::pin(async move {
            let made = self.runtime.spawn_blocking(move || match app.upgrade() {
                Some(app) => checkout_for(&app, &candidates),
                None => Err((503, "the server is stopping".into())),
            });
            made.await.unwrap_or_else(|e| Err((502, format!("Failed to create worktree for sub-agent: {e}"))))
        })
    }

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

    fn project_of_launcher(&self, who: &Launcher<'_>) -> Option<String> {
        let brake = self.brake();
        self.read(|db| self.launcher_project(db, &brake, who)).flatten()
    }

    fn project_of_folder(&self, folder: &str) -> Option<String> {
        let brake = self.brake();
        self.read(|db| brake.project_of(db, folder).ok()).flatten()
    }

    fn pause_stops_send(&self, project_id: Option<&str>) -> bool {
        let brake = self.brake();
        self.read(|db| !turn_gate(db, &brake, &TurnOrigin::Automation("child-send".into()), project_id, js::now_ms(), &GateScope::default()).allowed).unwrap_or(false)
    }

    fn hold_until_resumed(&self, project_id: &str, key: &str, again: Box<dyn FnOnce() + Send>) -> bool {
        let Some(held) = self.app.upgrade().and_then(|app| app.services.find::<topics_server_chat::api::HeldTurns>()) else { return false };
        held.hold_until_resumed(project_id, key, move || {
            again();
            Ok(())
        });
        true
    }

    fn tell_parent(&self, session_key: &str, text: String) {
        let key = session_key.to_string();
        let is_chat = self.read(|db| db.query_row("SELECT 1 FROM topics WHERE session_key = ?1", [&key], |_| Ok(())).is_ok()).unwrap_or(false);
        let Some(app) = self.app.upgrade().filter(|_| is_chat) else { return };
        let payload = serde_json::json!({
            "sessionKey": session_key, "messages": [{ "role": "user", "content": text }],
            "clientMessageId": format!("child-send-{}", super::chat_api::new_row_id()), "fromAgent": true, "origin": "automation",
        });
        // Like any held message: a busy parent takes it into its line.
        let send = crate::wire::turn_ceiling::held_sender(&app)(session_key.to_string(), payload.to_string(), None);
        self.runtime.spawn(async move {
            if let Err(error) = send.await {
                eprintln!("[held-child-send] the parent was not told: {error}");
            }
        });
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

    fn default_model(&self, provider: Option<&str>) -> Option<String> {
        let registry = self.app.upgrade()?.services.find::<Registry>()?;
        let engine = registry.try_get(provider.filter(|p| !p.is_empty()))?;
        engine.default_model().filter(|m| !m.is_empty())
    }

    fn board_refusal(&self, parent_key: &str) -> Result<Option<(u16, String)>, Refusal> {
        let task = self
            .read(|db| topics_server_shared::services::agent_census::board_task_for_session(db, parent_key).ok().flatten())
            .flatten();
        let Some(task) = task else { return Ok(None) };
        let Some(app) = self.app.upgrade() else { return Ok(None) };
        board::refusal(&app, &self.boards.ctx, parent_key, &task)
    }

    fn machine_room(&self) -> Option<ChildRoom> {
        board::machine_room(&*self.app.upgrade()?)
    }

    fn machine_full(&self) -> Option<String> {
        let app = self.app.upgrade()?;
        let ceiling = crate::wire::turn_ceiling::door(&app).and_then(|d| d.ceiling().cloned())?;
        ceiling.full().or_else(|| (!ceiling.queued().is_empty()).then(|| "turns are already waiting for a place on this computer".to_string()))
    }

    fn load_wait(&self, session_key: &str) -> Option<String> {
        crate::wire::metering::heat::load_wait(&*self.app.upgrade()?, session_key)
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

    /// Announced from inside the runtime's turn: applied on a thread of its own.
    fn wait_changed(&self, parent_session_key: &str) {
        let (app, key) = (self.app.clone(), parent_session_key.to_string());
        self.runtime.spawn_blocking(move || {
            if let Some(app) = app.upgrade() {
                waits::sync(&app, &key);
            }
        });
    }

    fn remote_children(&self) -> Option<Arc<dyn RemoteChildren>> {
        let app = self.app.upgrade()?;
        // Without the machines area there is no client to reach a node with.
        NodeRoad::of(&app)?;
        Some(app.services.find::<Children>()?)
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

/// `refreshHubProjectBudget` before a spawn or a message to a child: at most
/// once a minute, and a hub that is away blocks nobody.
async fn refresh_hub(app: &Weak<App>) {
    let Some(hub) = app.upgrade().and_then(|app| app.services.find::<HubBudget>()) else { return };
    if let Err(error) = tokio::task::spawn_blocking(move || hub.refresh(js::now_ms() as f64)).await {
        eprintln!("[subagents] hub budget not read: {error}");
    }
}

async fn agents(subagents: Arc<Subagents>, app: Weak<App>, asked: Asked) -> Response {
    // `decodeURIComponent` of Bun throws on a bad escape.
    let Ok(Segments(mut parts)) = asked.parts else { return Reply::error(500, "Internal server error") };
    let parent_key = parts.remove("sessionKey").unwrap_or_default();
    // Before any await: the sender's turn row is the one running now.
    let sender = {
        let proven = proven_session(|name| asked.headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_string));
        let prompt = app.upgrade().and_then(|app| app.services.find::<PromptService>());
        let turn_of = |key: &str| prompt.as_ref()?.streams().is_streaming(key).map(|s| s.message_id.clone());
        sender_of_session(proven.as_deref(), &parent_key, &turn_of)
    };
    let call = Call {
        verb: asked.verb,
        parent_key,
        sender: Some(sender),
        agent_id: parts.remove("agentId").unwrap_or_default(),
        query: asked.query,
        body: serde_json::from_slice(&asked.body).ok(),
        authorized: authorized(asked.headers.iter().map(|(k, v)| (k.as_str(), v.as_bytes())), &dirs::topics_home().to_string_lossy()),
    };
    if call.authorized && matches!(call.verb, Verb::Spawn | Verb::Send) {
        refresh_hub(&app).await;
    }
    respond(subagents.answer(call).await)
}

pub fn install(app: &Arc<App>) {
    let boards = Arc::new(Boards { ctx: app.ctx.clone() });
    let server = Arc::new(Neighbours { app: Arc::downgrade(app), boards, runtime: Handle::current() });
    let ptys = Arc::new(Ptys(Arc::downgrade(app)));
    app.services.put(Arc::new(TopicsPtys { app: Arc::downgrade(app), runtime: Handle::current() }));
    app.services.put(Arc::new(Children::new(app, remote_children::UNREACHABLE_GIVE_UP_MS)));
    app.services.put(Subagents::new(app.ctx.db.clone(), app.ctx.home.clone(), ptys, server, Handle::current()));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let subagents = app.services.get::<Subagents>();
    let route = |verb: Verb| {
        let (subagents, app) = (subagents.clone(), Arc::downgrade(app));
        move |parts: Result<Segments<HashMap<String, String>>, PathRejection>, Query(query): Query<HashMap<String, String>>, headers: HeaderMap, body: Bytes| {
            agents(subagents.clone(), app.clone(), Asked { verb, parts, query, headers, body })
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
    if let Some(children) = app.services.find::<Children>() {
        children.start_watch(remote_children::WATCH);
    }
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
    use topics_server_core::SOLE_WRITER;
    use topics_server_core::{Caller, Db, Events};
    use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
    use topics_server_metering::money::hub_budget::{allow_once, HubProject};

    use super::*;

    fn app(base: &std::path::Path) -> Arc<App> {
        let data = base.join("data");
        let options = OpenOptions { data_dir: data.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
        let database = Database::open(&options, &SystemEnv).unwrap();
        let path = database.opened().path.clone();
        database.close(&SystemEnv).unwrap();
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: Db::new(Some(path), [SOLE_WRITER.to_string()]),
            home: base.to_path_buf(),
            data_dir: data,
            caller: Caller::new(None, std::net::IpAddr::from([127, 0, 0, 1]), false),
            events: Events::new(bun.clone()),
            bun,
        };
        App::build(ctx, base.join("root"), 1)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_spent_week_refuses_a_spawn_and_a_pass_lets_one_through() {
        let base = std::env::temp_dir().join(format!("agents-around-budget-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("root")).unwrap();
        let app = app(&base);
        let now = js::now_ms() as f64;
        let spent = HubProject {
            name: "acme".into(),
            match_list: vec!["acme".into()],
            budget_pct: 10.0,
            claude_pct: 20.0,
            budget_source: "set".into(),
            client: false,
        };
        app.services.get::<HubBudget>().set_snapshot(Some(vec![spent]), now);
        let boards = Arc::new(Boards { ctx: app.ctx.clone() });
        let server = Arc::new(Neighbours { app: Arc::downgrade(&app), boards, runtime: Handle::current() });
        let ask = || {
            let who = Launcher { parent_key: "terminal-1", topic_id: None, parent_cwd: Some("/work/acme"), fallback_cwd: None };
            server.launch_gate("agent-spawn", &who, Some("/work/acme"))
        };
        let refused = ask();
        assert_eq!((refused.allowed, refused.reason.as_deref()), (false, Some("project-over-budget")));
        app.ctx.db.write(move |db| allow_once(db, "acme", now)).await.unwrap();
        assert!(ask().allowed);
        assert!(!ask().allowed);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// An engine whose only word is the model it starts on.
    struct Starts;

    #[async_trait::async_trait]
    impl topics_server_providers::Provider for Starts {
        fn name(&self) -> &str {
            "starts"
        }
        fn capabilities(&self) -> &[topics_server_providers::Capability] {
            &[]
        }
        fn connected(&self) -> bool {
            true
        }
        fn start(&self) {}
        async fn send_chat(
            &self,
            _: &str,
            _: &str,
            _: topics_server_providers::Handler,
            _: topics_server_providers::SendOptions,
        ) -> Result<topics_server_providers::SendOutcome, topics_server_providers::ProviderError> {
            Ok(Default::default())
        }
        async fn complete(
            &self,
            _: Vec<topics_server_providers::ChatMessage>,
            _: topics_server_providers::CompletionOptions,
        ) -> Result<topics_server_providers::CompletionResult, topics_server_providers::ProviderError> {
            Ok(Default::default())
        }
        fn default_model(&self) -> Option<String> {
            Some("claude-opus-4-8".into())
        }
    }

    /// @covers SUBAGENT-08
    #[tokio::test(flavor = "multi_thread")]
    async fn the_server_says_which_model_a_chat_without_a_pinned_one_runs_on() {
        let base = std::env::temp_dir().join(format!("agents-around-inherit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let app = app(&base);
        crate::wire::chat_api::test_provider::only_provider(&app, Arc::new(Starts));
        let runtime = app.services.get::<Subagents>().runtime();
        assert_eq!(runtime.chat_parent_model(None, None).as_deref(), Some("claude-opus-4-8"));
        assert_eq!(runtime.chat_parent_model(Some("claude-haiku-4-5"), None).as_deref(), Some("claude-haiku-4-5"));
        let _ = std::fs::remove_dir_all(&base);
    }

    /// @covers WORKTREE-14
    /// WORKTREE-14, against a real repository: two children, two folders, two branches, both from `main`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_isolated_child_gets_a_worktree_of_the_project_of_its_folder() {
        let base = std::env::temp_dir().join(format!("agents-around-isolated-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(base.join("root")).unwrap();
        let git = |args: &[&str]| {
            let identity = ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false"];
            let out = std::process::Command::new("git").args(identity).args(args).current_dir(&repo).output().unwrap();
            assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["commit", "-q", "--allow-empty", "-m", "first"]);
        let main = git(&["rev-parse", "main"]);
        // The base is `origin/main`: with no origin both servers fall back to `HEAD`.
        let origin = base.join("origin.git").to_string_lossy().into_owned();
        git(&["init", "-q", "--bare", "-b", "main", &origin]);
        git(&["remote", "add", "origin", &origin]);
        git(&["push", "-q", "origin", "main"]);
        // The shared checkout stands elsewhere: the children must not inherit it.
        git(&["checkout", "-q", "-b", "somebody-elses-work"]);
        git(&["commit", "-q", "--allow-empty", "-m", "theirs"]);

        let app = app(&base);
        let path = repo.to_string_lossy().into_owned();
        let stored = path.clone();
        let add = "INSERT INTO projects (id, slug, name, path, created_at, updated_at) VALUES ('p', 'isolated-child', 'p', ?, 'x', 'x')";
        app.ctx.db.write(move |db| db.execute(add, [&stored])).await.unwrap();
        let server = Neighbours { app: Arc::downgrade(&app), boards: Arc::new(Boards { ctx: app.ctx.clone() }), runtime: Handle::current() };

        let nowhere = base.join("nowhere").to_string_lossy().into_owned();
        let refused = server.isolated_checkout(vec![nowhere.clone()]).await;
        assert_eq!(refused, Err((400, format!("isolation 'worktree': no project owns {nowhere}"))));

        let first = server.isolated_checkout(vec![path.clone()]).await.unwrap();
        // A parent that stands in a worktree: its project is the one of that row.
        let second = server.isolated_checkout(vec![first.path.clone()]).await.unwrap();
        let seen = [&first, &second].map(|made| {
            let folder = std::path::Path::new(&made.path).join(".git").is_file();
            (folder, made.project_path.clone(), git(&["rev-parse", made.branch.as_deref().unwrap()]))
        });
        // Removed before the judgement: they are born under the worktree root of whoever runs the tests.
        let manager = app.services.get::<WorktreeManager>();
        let ids = [first.worktree_id.clone(), second.worktree_id.clone()];
        tokio::task::spawn_blocking(move || ids.iter().for_each(|id| drop(manager.delete(id, Default::default()).unwrap()))).await.unwrap();
        assert!(first.path != second.path && first.branch != second.branch, "{first:?} {second:?}");
        for made in seen {
            assert_eq!(made, (true, Some(path.clone()), main.clone()));
        }
        let _ = std::fs::remove_dir_all(&base);
    }
}
