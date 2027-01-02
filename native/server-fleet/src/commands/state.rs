//! `routes/processes-state.ts`: the rows of the registry and what holds them.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, Weak};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::groups::{lock, ProcessGroups};
use crate::ports::commands::{Host, Tail};

pub const MAX_OUTPUT_BYTES: u64 = 500 * 1024;
/// A log on disk past this is cut to its last `MAX_OUTPUT_BYTES`.
pub const MAX_LOG_FILE_BYTES: u64 = 1024 * 1024;
pub const MAX_RECENT: usize = 10;
pub const MAX_FORGOTTEN: usize = 500;
pub const SAVE_STATE_COALESCE_MS: u64 = 250;
pub const SCRIPTS_CACHE_TTL: u64 = 2000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    #[default]
    Running,
    Done,
    Error,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Follow {
    pub path: String,
    pub from: u64,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct StdoutFile {
    pub follow: Option<Follow>,
    pub unfollowed: Option<Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRef {
    pub job_id: String,
    pub run_id: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CommandMeta {
    pub session_key: String,
    pub topic_id: Option<String>,
    pub wake: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cap_minutes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closing: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_failed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub job: Option<JobRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub follow: Option<Follow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unfollowed: Option<Value>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl CommandMeta {
    pub fn is_stopped(&self) -> bool {
        self.stopped == Some(true)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CardRun {
    pub session_key: String,
    pub card_id: String,
    pub topic_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct AgentRun {
    pub session_key: String,
    pub topic_id: Option<String>,
}

/// The fields of a background shell this area reads; the rest is its owner's.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ShellMeta {
    pub shell_id: String,
    pub session_key: String,
    pub topic_id: Option<String>,
    pub stopped: Option<bool>,
    /// The CLI the shell was last seen under.
    pub owner_pid: Option<u32>,
    pub resolve_attempts: u32,
    /// pid to start time of what runs under the shell, while it lives.
    pub tree: HashMap<u32, String>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ScriptProcess {
    pub process_id: String,
    pub script_name: String,
    pub command: String,
    pub project_path: String,
    pub status: Status,
    pub pid: Option<i64>,
    pub pid_lstart: Option<String>,
    pub started_at: String,
    pub completed_at: Option<String>,
    pub exit_code: Option<i64>,
    pub source: Option<String>,
    pub cmd: Option<CommandMeta>,
    pub card_run: Option<CardRun>,
    #[serde(skip)]
    pub output: Vec<String>,
    #[serde(skip)]
    pub output_bytes: u64,
    #[serde(skip)]
    pub dropped_lines: u64,
    #[serde(skip)]
    pub pending_line: String,
    #[serde(skip)]
    pub job_settled: bool,
    #[serde(skip)]
    pub log_bytes: u64,
    #[serde(skip)]
    pub shell: Option<ShellMeta>,
    #[serde(skip)]
    pub agent_run: Option<AgentRun>,
    #[serde(skip)]
    pub closing: bool,
    #[serde(skip)]
    pub stop_failed: bool,
    #[serde(skip)]
    pub stopped: bool,
    #[serde(skip)]
    pub wake_failed: bool,
    #[serde(skip)]
    pub follow_pending: String,
}

impl ScriptProcess {
    /// `isPersonRun`.
    pub fn is_person_run(&self) -> bool {
        self.cmd.as_ref().and_then(|c| c.origin.as_deref()) == Some("person")
    }
    /// `isJobRun`.
    pub fn is_job_run(&self) -> bool {
        self.cmd.as_ref().and_then(|c| c.origin.as_deref()) == Some("job")
    }
    pub(crate) fn pid_u32(&self) -> Option<u32> {
        self.pid.and_then(|p| u32::try_from(p).ok()).filter(|p| *p > 0)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ForgottenEnd {
    pub process_id: String,
    pub status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped: Option<bool>,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    /// What the agent routes need to answer for this run without its row
    /// (CMDRUN-08). Not part of `GET /api/scripts/:id/end`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<ForgottenOwner>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ForgottenOwner {
    pub project_path: String,
    pub script_name: String,
    /// A person's or a job's run stays hidden from the agent once forgotten too.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    /// Only when the time cap stopped it: the cap, in minutes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cap_stop_minutes: Option<u64>,
    /// `CommandMeta.follow.path`: the log on disk does not carry that file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub follows: Option<String>,
}

/// How a scheduled command ended, as the engine reads it (R11, R13).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobCommandEnd {
    pub process_id: String,
    pub job_id: String,
    pub run_id: String,
    pub exit_code: Option<i64>,
    pub stopped: bool,
    pub timed_out: bool,
}

pub(crate) type JobListener = Arc<dyn Fn(JobCommandEnd) + Send + Sync>;

#[derive(Default)]
pub(crate) struct State {
    /// Insertion order, as Bun's `Map`.
    pub running: Vec<ScriptProcess>,
    pub recent: Vec<ScriptProcess>,
    pub forgotten: Vec<ForgottenEnd>,
    pub tails: HashMap<String, Box<dyn Tail>>,
    pub follow_tails: HashMap<String, Box<dyn Tail>>,
    pub loaded: bool,
    pub save_pending: bool,
    pub ticking: bool,
    pub response_cache: Option<(Value, i64, bool)>,
    pub job_listener: Option<JobListener>,
    pub last_frame: String,
    pub output_ids: Vec<String>,
    pub output_timer: bool,
}

impl State {
    pub fn running(&self, id: &str) -> Option<&ScriptProcess> {
        self.running.iter().find(|p| p.process_id == id)
    }
    pub fn running_mut(&mut self, id: &str) -> Option<&mut ScriptProcess> {
        self.running.iter_mut().find(|p| p.process_id == id)
    }
    /// A row wherever it is: running first, then recent.
    pub fn row(&self, id: &str) -> Option<&ScriptProcess> {
        self.running(id).or_else(|| self.recent.iter().find(|p| p.process_id == id))
    }
    pub fn row_mut(&mut self, id: &str) -> Option<&mut ScriptProcess> {
        self.running.iter_mut().chain(self.recent.iter_mut()).find(|p| p.process_id == id)
    }
    pub fn insert_running(&mut self, row: ScriptProcess) {
        match self.running_mut(&row.process_id) {
            Some(existing) => *existing = row,
            None => self.running.push(row),
        }
    }
    pub fn take_running(&mut self, id: &str) -> Option<ScriptProcess> {
        let at = self.running.iter().position(|p| p.process_id == id)?;
        Some(self.running.remove(at))
    }
}

/// What must happen once the registry is unlocked: these may call back into it.
pub(crate) enum Effect {
    Frame(Value),
    PushBackground(String, Option<String>),
    Wake(String),
    SettlePerson(Box<ScriptProcess>),
    SettleJob(JobListener, JobCommandEnd),
    ForgetServiceLater(String),
    SignalHup(String),
    ForgetGroupIfGone(String),
    KickServices,
    RunAlive(String),
}

pub(crate) type Effects = Vec<Effect>;

/// The registry of the processes, of `routes/processes-*.ts`.
pub struct Commands {
    pub(crate) host: Arc<dyn Host>,
    pub(crate) groups: Arc<ProcessGroups>,
    /// The `.state` folder of the server.
    pub(crate) dir: PathBuf,
    pub(crate) state: Mutex<State>,
    /// The router is up: frames go out and person runs can be closed.
    pub(crate) attached: AtomicBool,
    pub(crate) me: Weak<Commands>,
}

impl Commands {
    /// `state_dir` is `<resolveStateDir>/.state`.
    pub fn new(host: Arc<dyn Host>, state_dir: PathBuf) -> Arc<Self> {
        if let Err(error) = std::fs::create_dir_all(state_dir.join("scripts")) {
            eprintln!("[processes] persist dir init failed (non-fatal): {error}");
        }
        Arc::new_cyclic(|me| Commands {
            groups: Arc::new(ProcessGroups::new(host.clone(), state_dir.clone())),
            host,
            dir: state_dir,
            state: Mutex::new(State::default()),
            attached: AtomicBool::new(false),
            me: me.clone(),
        })
    }

    pub fn process_groups(&self) -> &Arc<ProcessGroups> {
        &self.groups
    }

    pub(crate) fn with<R>(&self, work: impl FnOnce(&mut State, &mut Effects) -> R) -> R {
        let mut effects = Vec::new();
        let answer = work(&mut lock(&self.state), &mut effects);
        self.run(effects);
        answer
    }
}

impl Drop for Commands {
    /// Bun's exit hook: a pending save is not lost.
    fn drop(&mut self) {
        let mut state = std::mem::take(&mut *lock(&self.state));
        if state.save_pending {
            state.save_pending = false;
            self.write_state_now(&state);
        }
    }
}
