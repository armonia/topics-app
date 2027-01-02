//! The sub-agent routes of `server/routes/terminal.ts` and `terminal-children.ts`
//! over the runtime of `server-native-agent`: what `spawn_agent`, `read_agent`,
//! `send_to_agent` and `stop_agent` reach when Bun is not there.
//!
//! The server hands in two things: [`Terminals`] (the live PTYs, owned by
//! `server-terminals`) and [`Server`] (the neighbours of the whole server).

pub mod discovery;
mod estimate;
mod host;
pub mod remote;
mod routes;
mod seed;
mod store;
#[cfg(test)]
mod tests;
mod transcripts;

use std::collections::HashSet;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_core::{rusqlite, Db};
use topics_server_native_agent::subagent::types::{ChildRef, ExitInfo};
use topics_server_native_agent::subagent::{NativeSubagents, Runtime, TokioClock};

pub use remote::{waiting_for_node, RemoteAttempt, RemoteChildren, RemoteStart, RemoteTry, UNREACHABLE_GIVE_UP_MS};
pub use routes::{Answer, Call, Verb};
pub use store::native_row;
pub use topics_server_agents_around::shared_ports::authorized;

use topics_server_agents_around::agents::subagent_births::{ChildBirths, ChildRoom};

pub type Pending<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// A live terminal, as much as the sub-agents read of it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Term {
    pub id: String,
    pub name: String,
    pub cwd: String,
    pub session_type: String,
    pub topic_id: Option<String>,
    pub parent_session_key: Option<String>,
    pub claude_session_id: Option<String>,
    pub pty_pid: Option<i64>,
    pub busy: bool,
    pub created_at: String,
}

/// A refusal as the routes word it: status and message.
pub type Refusal = (u16, String);

/// The refusal of what is not connected: said, logged, never faked.
pub fn not_wired(what: &str) -> Refusal {
    let message = format!("not wired: {what}");
    eprintln!("[solo] not ported: {message}");
    (501, message)
}

/// The live PTYs. The implementation in the server is `TerminalsHandle`.
pub trait Terminals: Send + Sync {
    fn list(&self) -> Result<Vec<Term>, Refusal>;
    fn get(&self, id: &str) -> Result<Option<Term>, Refusal> {
        Ok(self.list()?.into_iter().find(|t| t.id == id))
    }
    /// `createSession`; `request` holds its arguments under their camelCase names.
    fn create(&self, request: Value) -> Pending<'_, Result<Term, Refusal>>;
    fn write(&self, id: &str, data: String) -> Pending<'_, Result<(), Refusal>>;
    fn buffer(&self, id: &str) -> Pending<'_, Option<String>>;
    fn screen(&self, id: &str) -> Pending<'_, Option<String>>;
    fn close(&self, id: &str) -> Pending<'_, bool>;
    /// `broadcastTerminalSessions`.
    fn broadcast_sessions(&self);
    /// The child's CLI writes another conversation than the one it was given.
    fn adopt_session_id(&self, id: &str, claude_session_id: &str);
    /// The fingerprint of a child's opening prompt, kept on its session.
    fn set_prompt_snippet(&self, _id: &str, _snippet: &str) {}
    /// The idle park of a finished child; `before_kill` runs once its gates said yes.
    fn park(&self, id: &str, idle_ms: i64, before_kill: &dyn Fn()) -> bool;
}

/// What `turnGate` answers.
pub struct Gate {
    pub allowed: bool,
    pub reason: Option<String>,
    pub message: Option<String>,
}

/// Who a turn gate is asked about.
#[derive(Default)]
pub struct Launcher<'a> {
    pub parent_key: &'a str,
    /// The parent chat or terminal's topic.
    pub topic_id: Option<&'a str>,
    /// The folder of the parent's terminal.
    pub parent_cwd: Option<&'a str>,
    /// Where the work would go when the parent says nothing.
    pub fallback_cwd: Option<&'a str>,
}

/// The worktree made for one isolated child.
#[derive(Debug, Clone, PartialEq)]
pub struct Checkout {
    pub worktree_id: String,
    pub path: String,
    pub branch: Option<String>,
    /// The checkout of the project it belongs to.
    pub project_path: Option<String>,
}

/// The neighbours of the server the sub-agents ask.
pub trait Server: Send + Sync {
    /// `resolveAgentProject` over the folders, most specific first, then `createAgentWorktree`: ready, or refused.
    fn isolated_checkout(&self, candidates: Vec<String>) -> Pending<'_, Result<Checkout, Refusal>>;
    /// `turnGate` for an automation (`agent-spawn`, `child-send`) of the launcher's project.
    fn launch_gate(&self, source: &str, who: &Launcher<'_>, target_folder: Option<&str>) -> Gate;
    /// `turnGate` of the project the folder belongs to, on its own.
    fn folder_allowed(&self, folder: &str) -> bool;
    /// `resolveSubagentModelFor` of the project `cwd` (else the launcher) belongs to.
    fn task_subagent_model(&self, cwd: &str, who: &Launcher<'_>) -> Option<String>;
    /// The model a chat of this provider runs on when it pins none (the default provider when `None`).
    fn default_model(&self, provider: Option<&str>) -> Option<String>;
    /// `boardSpawnRefusal`; `Err` when the board's cap cannot be asked.
    fn board_refusal(&self, parent_key: &str) -> Result<Option<(u16, String)>, Refusal>;
    /// The dispatcher's answer for one more child; `None`: the machine cannot be measured.
    fn machine_room(&self) -> Option<ChildRoom>;
    /// `machineFullReason`: why a turn that starts by itself would wait on this machine now.
    fn machine_full(&self) -> Option<String> {
        None
    }
    /// `loadWaitOf`: why the child of this session is held for load.
    fn load_wait(&self, _session_key: &str) -> Option<String> {
        None
    }
    /// `raiseSpendCap` and the native children; `None`: the engine is not wired.
    fn natives(&self) -> Option<Arc<NativeSubagents>>;
    /// The result of a child for a chat parent (`setSubAgentExitHandler`).
    fn deliver_result(&self, info: ExitInfo) -> Result<(), String>;
    /// `noteSubagentWaitChanged`.
    fn wait_changed(&self, parent_session_key: &str);
    /// The project whoever launches or writes belongs to (`launcherProjectId`).
    fn project_of_launcher(&self, _who: &Launcher<'_>) -> Option<String> {
        None
    }
    /// The project of the folder a child works in; `None` when it cannot be read.
    fn project_of_folder(&self, _folder: &str) -> Option<String> {
        None
    }
    /// Whether the pause stops a message to a child for this project.
    fn pause_stops_send(&self, _project_id: Option<&str>) -> bool {
        false
    }
    /// `holdUntilResumed`: `again` runs when the project goes on. `false`: nothing
    /// here would run it.
    fn hold_until_resumed(&self, _project_id: &str, _key: &str, _again: Box<dyn FnOnce() + Send>) -> bool {
        false
    }
    /// Writes to the parent's chat what it must know. A parent that is a
    /// terminal has no chat: it is only logged.
    fn tell_parent(&self, _session_key: &str, _text: String) {}
    /// The children on paired nodes; `None`: the node client is not wired.
    fn remote_children(&self) -> Option<Arc<dyn RemoteChildren>> {
        None
    }
}

/// What one server knows of its sub-agents.
pub struct Subagents {
    pub(crate) inner: Arc<Inner>,
}

pub(crate) struct Inner {
    pub(crate) db: Db,
    /// The home of the user: transcripts, profiles.
    pub(crate) home: PathBuf,
    pub(crate) terminals: Arc<dyn Terminals>,
    pub(crate) server: Arc<dyn Server>,
    pub(crate) runtime: Runtime,
    /// Ended children `send_to_agent` is bringing back right now.
    pub(crate) resuming: Mutex<HashSet<String>>,
    pub(crate) births: Mutex<ChildBirths>,
    /// Children this server is closing itself: their exit is not a news.
    pub(crate) stopped_here: Mutex<HashSet<String>>,
    /// Messages to a child of a paused project, by child, until «Continue».
    pub(crate) held_sends: Mutex<std::collections::HashMap<String, Vec<String>>>,
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

impl Inner {
    /// Best effort, as every read of the sub-agent rows in Bun.
    pub(crate) fn read<T>(&self, query: impl FnOnce(&rusqlite::Connection) -> rusqlite::Result<T>) -> Option<T> {
        self.db.read_blocking(query).map_err(|e| eprintln!("[subagents] read failed: {e}")).ok()
    }
}

/// The one writer is async; the store of the runtime is not.
pub(crate) fn write<T: Send + 'static>(
    db: &Db,
    handle: &Handle,
    change: impl FnOnce(&rusqlite::Connection) -> rusqlite::Result<T> + Send + 'static,
) -> Option<T> {
    let db = db.clone();
    let work = async move { db.write(change).await };
    let done = topics_server_core::off_the_loop(|| handle.block_on(work));
    done.map_err(|e| eprintln!("[subagents] write failed: {e}")).ok()
}

impl Subagents {
    /// Needs a multi-thread tokio runtime (`handle`).
    pub fn new(db: Db, home: PathBuf, terminals: Arc<dyn Terminals>, server: Arc<dyn Server>, handle: Handle) -> Arc<Self> {
        let inner = Arc::new_cyclic(|weak| {
            let store = store::Store { db: db.clone(), handle: handle.clone(), server: server.clone() };
            let host = host::Host { inner: weak.clone(), sweep: Mutex::default() };
            let transcripts = transcripts::Transcripts { home: home.clone() };
            let runtime = Runtime::new(Arc::new(store), Arc::new(host), Arc::new(transcripts), Arc::new(TokioClock::default()), handle.clone());
            Inner { db, home, terminals, server, runtime, resuming: Mutex::default(), births: Mutex::default(), stopped_here: Mutex::default(), held_sends: Mutex::default() }
        });
        Arc::new(Self { inner })
    }

    /// The runtime, for the native engine to be built on: one per server.
    pub fn runtime(&self) -> Runtime {
        self.inner.runtime.clone()
    }

    /// `countChildBirths`: every parent's admissions of the last two minutes.
    pub fn count_child_births(&self) -> usize {
        self.inner.births.lock().unwrap_or_else(std::sync::PoisonError::into_inner).count(None, topics_server_core::js::now_ms() as f64)
    }

    /// The tick that reads the turns of the live children (`startChildWatch`).
    pub fn start(&self) {
        self.inner.runtime.start_child_watch();
    }

    /// `bootChildSweep`: only once the roster was compared with the PTY bridge,
    /// or every child still alive would be reported lost.
    pub fn boot_child_sweep(&self) {
        self.inner.runtime.boot_child_sweep();
    }

    /// The phase the terminal roster shows for a live child.
    pub fn child_phase(&self, id: &str) -> Option<Value> {
        self.inner.runtime.child_phase(id).map(|p| json!(p))
    }

    /// The `Stop` hook of a session.
    pub fn note_stop_hook(&self, claude_session_id: &str) {
        self.inner.runtime.note_stop_hook(claude_session_id);
    }

    /// A child's process ended (`exited`, `closed`, `swept`, `lost`, `reloaded`).
    pub fn report_child_end(&self, child: &Term, exit_code: Option<i64>, ending: &str) {
        if child.parent_session_key.is_none() || lock(&self.inner.stopped_here).contains(&child.id) {
            return;
        }
        let child = self.inner.child_ref(child);
        self.inner.runtime.report_child_end(child, exit_code, ending);
    }
}

impl Inner {
    /// The roster knows the pre-assigned conversation; the row the adopted one.
    pub(crate) fn child_ref(&self, term: &Term) -> ChildRef {
        let row = self.read(|c| Ok(topics_server_shared::server::subagent_store::get_subagent(c, &term.id))).flatten();
        let (adopted, snippet) = row.map_or((None, None), |r| (r.claude_session_id, r.prompt_snippet));
        ChildRef {
            id: term.id.clone(),
            name: term.name.clone(),
            cwd: term.cwd.clone(),
            created_at: term.created_at.clone(),
            claude_session_id: adopted.filter(|s| !s.is_empty()).or_else(|| term.claude_session_id.clone()),
            parent_session_key: term.parent_session_key.clone(),
            spawn_prompt_snippet: snippet,
        }
    }

    /// The branch of the worktree checked out at exactly this path.
    pub(crate) fn branch_of(&self, cwd: &str) -> Option<String> {
        if cwd.is_empty() {
            return None;
        }
        self.read(|c| {
            Ok(c.query_row("SELECT branch_name FROM worktrees WHERE abs_path = ? LIMIT 1", [cwd], |r| r.get::<_, Option<String>>(0)).ok().flatten())
        })
        .flatten()
        .filter(|b| !b.is_empty())
    }
}
