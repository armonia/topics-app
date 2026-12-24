//! The port traits of `schedule/ports.rs` over what the neighbours offer.

use std::path::Path;
use std::sync::{Arc, Mutex, Weak};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{types::Value as Column, Connection, OptionalExtension};
use topics_server_core::Ctx;
use topics_server_fleet::api::commands::{process_group_alive, read_process_group_identity, Commands, JobCommandSpec};
use topics_server_metering::schedule::agent::AgentAction;
use topics_server_metering::schedule::command::CommandAction;
use topics_server_metering::schedule::deliver::send::Sender;
use topics_server_metering::schedule::engine::{Executor, StartResult};
use topics_server_metering::schedule::jobs::JobsHooks;
use topics_server_metering::schedule::ports::{
    self, ChatReply, ChatRuntime, CommandSpec, GroupIdentity, NewCard, ProcessGroup, ProcessRegistry,
};
use topics_server_metering::schedule::store::{Fail, Job, RunRow};
use topics_server_shared::ports::BoardIds;

use crate::App;

const NO_PROCESSES: &str = "not wired: server-fleet::Commands";
const NO_CHAT: &str = "not wired: server-chat::ChatRuntime";

/// `isQuietMode` and `quietSkip` of `server/lib/quiet-mode.ts`.
pub fn quiet(what: &str) -> bool {
    let on = std::env::var("TOPICS_QUIET").is_ok_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    let what = what.to_lowercase();
    let kept = std::env::var("TOPICS_QUIET_KEEP")
        .is_ok_and(|v| v.split(',').any(|f| !f.trim().is_empty() && what.contains(&f.trim().to_lowercase())));
    on && !kept
}

/// One column of the settings row; `None` when unset or unreadable.
pub fn setting<T: topics_server_core::rusqlite::types::FromSql + Send + 'static>(ctx: &Ctx, column: &'static str) -> Option<T> {
    ctx.db
        .read_blocking(move |db| db.query_row(&format!("SELECT {column} FROM app_settings WHERE id = 1"), [], |r| r.get::<_, Option<T>>(0)).optional())
        .ok()
        .flatten()
        .flatten()
}

pub struct Host {
    pub ctx: Ctx,
}

impl ports::ScheduleHost for Host {
    fn device_zone(&self) -> String {
        topics_server_prefs::zone::device(setting::<String>(&self.ctx, "time_zone").as_deref()).name().to_string()
    }
    fn delivery_setting(&self) -> Option<String> {
        setting(&self.ctx, "scheduled_delivery_json")
    }
    fn quiet(&self, what: &str) -> bool {
        quiet(what)
    }
}

/// The checkout of a project under either of its two names.
pub fn project_path(db: &Connection, project_id: Option<&str>) -> Option<String> {
    let id = project_id.filter(|p| !p.is_empty())?;
    topics_server_shared::server::project_identity::project_path_of_any_id(
        db,
        &Ids,
        |store_id| db.query_row("SELECT path FROM projects WHERE id = ?", [store_id], |r| r.get(0)).ok(),
        id,
    )
}

struct Ids;

impl BoardIds for Ids {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_tasks::pure::board_base::project_id_for_path(path)
    }
}

/// Creating a card needs the board's ports, which only the tasks area can build.
pub struct NotWiredBoard;

impl ports::Board for NotWiredBoard {
    fn create_scheduled_card(&self, _db: &Connection, _card: &NewCard) -> Result<String, String> {
        Err("not wired: server-tasks::TaskService::create".into())
    }
    fn project_id_for_path(&self, path: &str) -> String {
        Ids.project_id_for_path(path)
    }
}

/// The registry of processes of `server-fleet`, when its wiring installed it.
pub struct Processes {
    pub app: Weak<App>,
}

fn commands(app: &Weak<App>) -> Option<Arc<Commands>> {
    app.upgrade().and_then(|app| app.services.find::<Commands>())
}

/// The last `max_bytes` of a log; empty when there is none.
fn tail(path: &Path, max_bytes: usize) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let read = || -> std::io::Result<Vec<u8>> {
        let mut file = std::fs::File::open(path)?;
        let size = file.metadata()?.len();
        file.seek(SeekFrom::Start(size.saturating_sub(max_bytes as u64)))?;
        let mut bytes = Vec::new();
        file.take(max_bytes as u64).read_to_end(&mut bytes)?;
        Ok(bytes)
    };
    read().map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default()
}

impl ProcessRegistry for Processes {
    fn start(&self, spec: &CommandSpec) -> Result<String, String> {
        let commands = commands(&self.app).ok_or(NO_PROCESSES)?;
        let spec = JobCommandSpec {
            job_id: spec.job_id.clone(),
            run_id: spec.run_id.clone(),
            argv: spec.argv.clone(),
            cwd: spec.cwd.clone(),
            stdin: spec.stdin.clone(),
            env: spec.env.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            timeout_sec: spec.timeout_sec,
        };
        commands.start_job_command_process(spec).map(|s| s.process_id).map_err(|e| e.to_string())
    }

    fn stop(&self, process_id: &str) {
        match commands(&self.app) {
            // The handle only says when the group is gone; the next sweep reads that.
            Some(commands) => drop(commands.stop_job_command(process_id)),
            None => eprintln!("[schedule] {NO_PROCESSES}::stop_job_command ({process_id})"),
        }
    }

    fn groups(&self) -> Vec<ProcessGroup> {
        let Some(commands) = commands(&self.app) else { return Vec::new() };
        commands
            .process_groups()
            .list()
            .into_iter()
            .map(|g| ProcessGroup { process_id: g.process_id, owner_key: g.owner_key, pgid: g.pgid, leader_pid: g.leader_pid, leader_start_time: g.leader_start_time })
            .collect()
    }

    fn group_alive(&self, pgid: i64) -> Result<bool, ()> {
        Ok(process_group_alive(pgid))
    }

    fn identity(&self, pid: i64) -> Result<Option<GroupIdentity>, ()> {
        Ok(read_process_group_identity(pid).map(|i| GroupIdentity { pid: i.pid, pgid: i.pgid, start_time: i.start_time }))
    }

    fn exit_code(&self, process_id: &str) -> Option<i64> {
        let commands = commands(&self.app)?;
        topics_server_fleet::api::commands::read_exit_code(&commands.exit_path(process_id))
    }

    fn timed_out(&self, process_id: &str) -> bool {
        commands(&self.app).is_some_and(|c| c.timeout_mark_path(process_id).exists())
    }

    fn tails(&self, process_id: &str, max_bytes: usize) -> (String, String) {
        let Some(commands) = commands(&self.app) else { return Default::default() };
        (tail(&commands.log_path(process_id), max_bytes), tail(&commands.stderr_path(process_id), max_bytes))
    }
}

/// The command action, held back from judging runs while nobody can see them:
/// without the registry every open run would read as dead and start again.
pub struct CommandExecutor {
    pub app: Weak<App>,
    pub action: Arc<CommandAction>,
}

impl Executor for CommandExecutor {
    fn start(&self, db: &Connection, job: &Job, run: &RunRow, now: i64) -> Result<StartResult, Fail> {
        self.action.start(db, job, run, now)
    }
    fn stop(&self, db: &Connection, job: &Job, run: &RunRow) -> Result<(), Fail> {
        self.action.stop(db, job, run)
    }
    fn sweep(&self, db: &Connection, now: i64) -> Result<(), Fail> {
        if commands(&self.app).is_none() {
            let sql = "SELECT 1 FROM scheduled_job_runs r JOIN scheduled_jobs j ON j.id = r.job_id WHERE r.status = 'running' AND json_extract(j.action_json, '$.kind') = 'command' LIMIT 1";
            // Said only when there is a run to judge.
            return match topics_server_metering::schedule::store::exists(db, sql, [])? {
                true => Err(NO_PROCESSES.into()),
                false => Ok(()),
            };
        }
        self.action.sweep(db, now)
    }
}

/// The agent action without a chat: a start fails with the reason, and runs
/// left open are not judged by a chat that cannot be asked.
pub struct AgentExecutor {
    pub action: Arc<AgentAction>,
}

impl Executor for AgentExecutor {
    fn start(&self, db: &Connection, job: &Job, run: &RunRow, now: i64) -> Result<StartResult, Fail> {
        self.action.start(db, job, run, now)
    }
    fn held(&self, job: &Job, now: i64) -> Option<String> {
        self.action.held(job, now)
    }
}

pub struct NotWiredChat;

impl ChatRuntime for NotWiredChat {
    fn post(&self, _path: &str, _body: &Value) -> Result<ChatReply, String> {
        Err(format!("{NO_CHAT}::post"))
    }
    fn abort(&self, session_key: &str) {
        eprintln!("[schedule] {NO_CHAT}::abort ({session_key})");
    }
    // Only asked for a turn this process sent, and it cannot send one.
    fn turn_live(&self, _session_key: &str) -> bool {
        false
    }
    fn create_chat(&self, _name: &str, _project_id: Option<&str>, _agent_id: Option<&str>) -> Result<String, String> {
        Err(format!("{NO_CHAT}::create_chat"))
    }
    fn archive_chat(&self, session_key: &str) {
        eprintln!("[schedule] {NO_CHAT}::archive_chat ({session_key}): the chat stays");
    }
    // "Open" is the answer that archives nothing.
    fn has_open_question(&self, _db: &Connection, _session_key: &str) -> bool {
        true
    }
    fn resend_attempts(&self, _db: &Connection, _session_key: &str, _message_id: &str) -> Option<i64> {
        None
    }
    fn decode_column(&self, column: &Column) -> Option<String> {
        match column {
            Column::Text(text) => Some(text.clone()),
            _ => None,
        }
    }
    fn brake_window(&self, _provider_key: &str) -> Option<String> {
        None
    }
    fn resume_limits(&self) -> (i64, i64) {
        (0, 0)
    }
}

pub struct Bell {
    pub app: Weak<App>,
}

impl Bell {
    /// `lights`: false is a row for the log only.
    fn record(&self, subject: &str, title: &str, body: &str, dedupe_key: &str, lights: bool) {
        type Store = Mutex<topics_server_attention::api::AttentionStore>;
        match self.app.upgrade().and_then(|app| app.services.find::<Store>()) {
            Some(store) => {
                let mut store = store.lock().unwrap_or_else(|p| p.into_inner());
                topics_server_attention::api::record_subject_notice(&mut store, subject, title, Some(body), dedupe_key, lights);
            }
            None => eprintln!("[schedule] not wired: server-attention::record_subject_notice ({subject}: {title})"),
        }
    }
}

impl ports::Bell for Bell {
    fn notice(&self, _db: &Connection, subject: &str, title: &str, body: &str, dedupe_key: &str) {
        self.record(subject, title, body, dedupe_key, true);
    }
    fn job_subject(&self, job_id: &str) -> String {
        topics_server_attention::api::job_subject(job_id)
    }
}

pub struct Hooks {
    pub app: Weak<App>,
    pub sender: Arc<Sender>,
    pub agent: Arc<AgentAction>,
    pub bell: Arc<Bell>,
}

/// `registryHome`.
fn registry_home(home: &Path) -> std::path::PathBuf {
    match std::env::var("JARVIS_CHANNELS_HOME").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        Some(set) => set.into(),
        None => home.join("Library/Application Support/jarvis-channels"),
    }
}

impl JobsHooks for Hooks {
    fn paused_by_agent(&self, id: &str, name: &str) {
        let title = format!("An agent created the job \"{name}\"");
        self.bell.record(&topics_server_attention::api::job_subject(id), &title, "It is paused until you turn it on.", &format!("agent-job:{id}"), false);
    }
    fn turned_off(&self, db: &Connection, job: &Job) {
        if let Err(error) = self.agent.turned_off(db, job) {
            eprintln!("[schedule] turned-off hook failed: {error}");
        }
    }
    fn project_path(&self, db: &Connection, project_id: &str) -> Option<String> {
        project_path(db, Some(project_id))
    }
    fn agent_job_mode(&self) -> String {
        self.sender.settings().agent_jobs.to_string()
    }
    fn known_agents(&self) -> Option<Vec<String>> {
        let home = self.app.upgrade()?.ctx.home.clone();
        let expand = |path: &str| match path.strip_prefix('~') {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("{}{rest}", home.display()),
            _ => path.to_string(),
        };
        match topics_server_prompt::agents::read_agents(&registry_home(&home), expand) {
            Ok(agents) => Some(agents.into_iter().map(|a| a.id).collect()),
            Err(error) => {
                eprintln!("[schedule] the agent registry cannot be read: {error}");
                Some(Vec::new())
            }
        }
    }
}

/// Who is asking. Proving it is the person needs the signer and passkey checks
/// of the auth area: until they are public, nobody is verified.
pub struct RouteHost;

impl ports::ScheduleRouteHost for RouteHost {
    fn verified_person(&self) -> bool {
        eprintln!("[schedule] not wired: server-people::is_verified_person, treated as not verified");
        false
    }
    fn person_only_body(&self, what: &str) -> Value {
        json!({
            "error": format!("{what} is a control on the agents: only the person can do it, from the Topics app. A request carrying an agent credential is refused"),
            "code": "person_only",
        })
    }
    fn known_models(&self) -> Vec<String> {
        // Empty means nothing can be checked, as with no provider connected.
        eprintln!("[schedule] not wired: server-providers::list_models, the model of an agent job is not checked");
        Vec::new()
    }
}
