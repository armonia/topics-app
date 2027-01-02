//! See `api::commands`. This file is `routes/processes-commands.ts`.

pub(crate) mod askpass;
pub(crate) mod detection;
pub(crate) mod groups;
pub(crate) mod hooks;
pub(crate) mod lifecycle;
pub(crate) mod listening;
pub(crate) mod output;
pub(crate) mod persist;
pub(crate) mod process;
pub(crate) mod restore;
pub(crate) mod scripts;
pub(crate) mod shells;
pub(crate) mod snapshot;
pub(crate) mod state;
pub(crate) mod text;

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::Connection;

pub use snapshot::public_row;

use crate::api::commands::{CommandProcessGroup, ProcessGroupIdentity};
use crate::ports::commands::{ExitWake, WakeRequest};
use groups::{capture_process_group, lock, process_group_alive, process_group_identity_matches, signal_group};
use process::{command_argv, ended_while_away, job_argv, parse_iso_ms, read_exit_code, Platform, WatchdogCap};
use state::{AgentRun, CommandMeta, Commands, Effect, Effects, ForgottenEnd, JobCommandEnd, JobRef, ScriptProcess, State, Status};

/// How long an ended server keeps its addresses (`SERVICE_END_SHOWN_MS` of
/// `lib/command-services.ts`), doubled.
const SERVICE_FORGET_AFTER: Duration = Duration::from_secs(120);

/// Where a session stands with the wakes its commands owe it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandWakeState {
    Running,
    WakeQueued,
    None,
}

impl CommandWakeState {
    pub fn as_str(self) -> &'static str {
        match self {
            CommandWakeState::Running => "running",
            CommandWakeState::WakeQueued => "wake-queued",
            CommandWakeState::None => "none",
        }
    }
}

/// The input of `run_command`.
#[derive(Debug, Clone, Default)]
pub struct StartCommand {
    pub project_path: String,
    pub cwd: String,
    pub command: String,
    pub description: Option<String>,
    pub session_key: String,
    pub topic_id: Option<String>,
    pub wake: bool,
    /// `Some("person")` for a run a person started from the chat.
    pub origin: Option<String>,
    /// Added to the run's environment (the password channel, CHAT-RUN-06).
    pub extra_env: Vec<(String, String)>,
    /// What the run reads, when something feeds it; nothing otherwise.
    pub stdin: Option<Arc<std::io::PipeReader>>,
}

/// The input of a scheduled command (R11).
#[derive(Debug, Clone, Default)]
pub struct JobCommandSpec {
    pub job_id: String,
    pub run_id: String,
    pub argv: Vec<String>,
    pub cwd: String,
    pub stdin: Option<String>,
    pub env: Vec<(String, String)>,
    pub timeout_sec: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Started {
    pub process_id: String,
    pub script_name: String,
    pub pid: i64,
    pub started_at: String,
    /// As it will be honoured: a session without a topic has nothing to wake.
    pub wake: bool,
}

#[derive(Debug)]
pub enum StartError {
    /// A scheduled command where there is no POSIX shell.
    NoShell,
    Spawn(String),
    /// The group of the new process could not be verified or registered.
    Group(String),
}

impl std::fmt::Display for StartError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StartError::NoShell => f.write_str("A scheduled command needs a POSIX shell, which this system does not have."),
            StartError::Spawn(why) | StartError::Group(why) => f.write_str(why),
        }
    }
}

impl std::error::Error for StartError {}

fn new_id() -> Result<String, StartError> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| StartError::Spawn(e.to_string()))?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]))
}

fn append_to(path: &Path) -> Result<File, StartError> {
    OpenOptions::new().append(true).create(true).open(path).map_err(|e| StartError::Spawn(e.to_string()))
}

/// Spawned as the leader of a new session, as Bun's `detached`.
fn spawn_detached(argv: &[String], cwd: &str, env: &HashMap<String, String>, stdin: Stdio, stdout: File, stderr: File) -> Result<Child, StartError> {
    let Some((program, rest)) = argv.split_first() else { return Err(StartError::Spawn("empty command".into())) };
    let mut command = Command::new(program);
    command.args(rest).current_dir(cwd).env_clear().envs(env).stdin(stdin).stdout(stdout).stderr(stderr);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: `setsid` is async-signal-safe and touches no memory.
        unsafe {
            command.pre_exec(|| if libc::setsid() < 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) });
        }
    }
    command.spawn().map_err(|e| StartError::Spawn(e.to_string()))
}

impl Commands {
    /// `_broadcastCtx` is set: the router is up, frames go out.
    pub fn attach_router(&self) {
        self.attached.store(true, Ordering::Relaxed);
    }

    pub(crate) fn run(&self, effects: Effects) {
        for effect in effects {
            match effect {
                Effect::Frame(frame) => self.host.publish(frame),
                Effect::PushBackground(session, topic) => self.host.push_background_changed(&session, topic.as_deref()),
                Effect::Wake(id) => self.request_wake(&id),
                Effect::SettlePerson(row) => self.host.close_registry_run(&row),
                Effect::SettleJob(listener, end) => listener(end),
                Effect::ForgetServiceLater(id) => {
                    let host = self.host.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(SERVICE_FORGET_AFTER);
                        host.forget_service(&id);
                    });
                }
                Effect::SignalHup(id) => self.signal_group_hup(&id),
                Effect::ForgetGroupIfGone(id) => {
                    self.groups.forget_if_gone(&id);
                }
                Effect::KickServices => self.host.kick_services(),
                Effect::RunAlive(id) => self.host.note_run_alive(&id),
            }
        }
    }

    /// The one way a command's row closes. The outcome is read, never assumed.
    pub(crate) fn finish_locked(&self, state: &mut State, effects: &mut Effects, id: &str, found_dead: bool) {
        let Some(row) = state.running(id) else { return };
        let Some(cmd) = row.cmd.as_ref() else { return };
        if row.status != Status::Running {
            return;
        }
        // A failed stop holds the row only while the process is there.
        let closing = cmd.closing == Some(true) && !cmd.is_stopped();
        let stuck = cmd.stop_failed == Some(true) && row.pid_u32().is_some_and(|pid| self.host.is_pid_alive(pid));
        if closing || stuck {
            return;
        }
        self.pump_tail(state, id);
        state.tails.remove(id);
        self.end_follow(state, id);
        let exit_path = self.exit_path(id);
        let code = read_exit_code(&exit_path);
        let marked = self.timeout_mark_path(id).exists();
        let log_path = self.log_path(id);
        let Some(row) = state.running_mut(id) else { return };
        let Some(cmd) = row.cmd.as_mut() else { return };
        if cmd.cap_minutes.is_some_and(|m| m > 0) && !cmd.is_stopped() && marked {
            cmd.timed_out = Some(true);
        }
        if cmd.is_stopped() {
            row.status = Status::Error;
            row.exit_code = Some(-1);
        } else {
            row.status = if code == Some(0) { Status::Done } else { Status::Error };
            row.exit_code = code;
        }
        row.completed_at = if found_dead { ended_while_away(&exit_path, &log_path, &row.started_at) } else { Some(js::iso_time(js::now_ms())) };
        // Bun throws here when the instant cannot be built: the row stays listed.
        if row.completed_at.is_none() {
            return;
        }
        let Some(mut row) = state.take_running(id) else { return };
        if let Some(cmd) = row.cmd.as_mut() {
            let watched = self.host.is_watched_by_session(id, &cmd.session_key);
            cmd.wake = self.host.wake_owed_at_exit(ExitWake { wake: cmd.wake, topic_id: cmd.topic_id.as_deref(), stopped: cmd.is_stopped(), watched_by_session: watched });
        }
        let Some(cmd) = row.cmd.clone() else { return };
        self.push_recent(state, row);
        self.save(state);
        if self.attached.load(Ordering::Relaxed) {
            self.broadcast(state, effects);
            effects.push(Effect::PushBackground(cmd.session_key.clone(), cmd.topic_id.clone()));
        }
        // An ended server keeps its addresses while the chat says how it ended.
        if self.host.listen_of(id).is_some() {
            effects.push(Effect::ForgetServiceLater(id.to_string()));
        }
        if cmd.wake {
            effects.push(Effect::Wake(id.to_string()));
        }
        match cmd.origin.as_deref() {
            Some("person") => self.settle_person_locked(state, effects, id),
            Some("job") => {
                effects.push(Effect::SignalHup(id.to_string()));
                self.settle_job_locked(state, effects, id);
            }
            _ => {}
        }
        effects.push(Effect::ForgetGroupIfGone(id.to_string()));
    }

    /// `finishCommand`.
    pub fn finish_command(&self, process_id: &str, found_dead: bool) {
        self.with(|state, effects| self.finish_locked(state, effects, process_id, found_dead));
    }

    fn job_end_of(&self, row: &ScriptProcess) -> Option<JobCommandEnd> {
        let cmd = row.cmd.as_ref()?;
        let job = cmd.job.as_ref()?;
        Some(JobCommandEnd {
            process_id: row.process_id.clone(),
            job_id: job.job_id.clone(),
            run_id: job.run_id.clone(),
            exit_code: if cmd.is_stopped() { None } else { row.exit_code },
            stopped: cmd.is_stopped(),
            timed_out: self.timeout_mark_path(&row.process_id).exists(),
        })
    }

    /// `settleJobRun`: a scheduled command's run closes in the engine, once.
    pub(crate) fn settle_job_locked(&self, state: &mut State, effects: &mut Effects, id: &str) {
        let Some(listener) = state.job_listener.clone() else { return };
        let Some(row) = state.row(id) else { return };
        if row.status == Status::Running || row.job_settled {
            return;
        }
        let Some(end) = self.job_end_of(row) else { return };
        if let Some(row) = state.row_mut(id) {
            row.job_settled = true;
        }
        effects.push(Effect::SettleJob(listener, end));
    }

    /// `setJobCommandEndListener`: ends that came before it are replayed once.
    pub fn set_job_command_end_listener(&self, listener: Option<Arc<dyn Fn(JobCommandEnd) + Send + Sync>>) {
        self.with(|state, effects| {
            state.job_listener = listener;
            if state.job_listener.is_none() {
                return;
            }
            self.load_locked(state, effects);
            let ids: Vec<String> = state.recent.iter().filter(|r| r.is_job_run() && !r.job_settled).map(|r| r.process_id.clone()).collect();
            for id in ids {
                self.settle_job_locked(state, effects, &id);
            }
        });
    }

    /// SIGHUP to what is left of the group once the command is over (R11).
    fn signal_group_hup(&self, process_id: &str) {
        let Some(group) = self.groups.get(process_id).filter(|g| process_group_alive(g.pgid)) else { return };
        // The group may have gone since the check.
        let _ = signal_group(group.pgid, groups::SIGHUP);
    }

    fn settle_person_locked(&self, state: &State, effects: &mut Effects, id: &str) {
        if !self.attached.load(Ordering::Relaxed) {
            return;
        }
        if let Some(row) = state.row(id).filter(|r| r.status != Status::Running && r.cmd.is_some()) {
            effects.push(Effect::SettlePerson(Box::new(row.clone())));
        }
    }

    /// `settlePersonRun`.
    pub fn settle_person_run(&self, process_id: &str) {
        self.with(|state, effects| self.settle_person_locked(state, effects, process_id));
    }

    /// `requestWakeFor`: hands a finished command's wake to its delivery.
    pub fn request_wake(&self, process_id: &str) {
        let row = lock(&self.state).row(process_id).cloned();
        let Some(row) = row else { return };
        let Some(cmd) = row.cmd.as_ref() else { return };
        let Some(topic_id) = cmd.topic_id.clone().filter(|t| !t.is_empty()) else { return };
        let started = parse_iso_ms(&row.started_at);
        let ended = match row.completed_at.as_deref().filter(|c| !c.is_empty()) {
            Some(at) => parse_iso_ms(at),
            None => Some(js::now_ms()),
        };
        let tail = self.host.wake_tail_lines();
        let id = row.process_id.clone();
        let (settle, owed, fail) = (self.me.clone(), self.me.clone(), self.me.clone());
        let (settle_id, owed_id, fail_id) = (id.clone(), id.clone(), id.clone());
        self.host.request_exit_wake(WakeRequest {
            process_id: id,
            topic_id,
            label: row.script_name.clone(),
            exit_code: row.exit_code,
            timed_out_after_minutes: cmd.cap_minutes.filter(|m| *m > 0 && cmd.timed_out == Some(true)),
            started_at: row.started_at.clone(),
            duration_ms: ended.zip(started).map(|(e, s)| e - s),
            lines: row.output[row.output.len().saturating_sub(tail)..].to_vec(),
            settle: Box::new(move || {
                let Some(commands) = settle.upgrade() else { return };
                commands.with(|state, _| {
                    if let Some(cmd) = state.row_mut(&settle_id).and_then(|r| r.cmd.as_mut()) {
                        cmd.wake = false;
                    }
                    commands.save(state);
                });
            }),
            owed: Box::new(move || {
                owed.upgrade().is_some_and(|c| lock(&c.state).row(&owed_id).and_then(|r| r.cmd.as_ref()).is_some_and(|c| c.wake))
            }),
            fail: Box::new(move || {
                if let Some(commands) = fail.upgrade() {
                    if let Some(row) = lock(&commands.state).row_mut(&fail_id) {
                        row.wake_failed = true;
                    }
                }
            }),
        });
    }

    fn loaded_state<R>(&self, work: impl FnOnce(&mut State) -> R) -> R {
        self.with(|state, effects| {
            self.load_locked(state, effects);
            work(state)
        })
    }

    /// The running rows, loaded: the input of `commandWorkOver` and `serviceWatch`.
    pub fn running_rows(&self) -> Vec<ScriptProcess> {
        self.loaded_state(|state| state.running.clone())
    }

    /// The ended rows still listed, newest first.
    pub fn recent_rows(&self) -> Vec<ScriptProcess> {
        self.loaded_state(|state| state.recent.clone())
    }

    /// `serviceRows`: the rows that can be a chat's server. An agent's
    /// `run_script` and a background Bash read as a command that wakes nobody.
    pub fn service_rows(rows: &[ScriptProcess]) -> Vec<ScriptProcess> {
        rows.iter()
            .filter_map(|row| {
                if row.cmd.is_some() {
                    return Some(row.clone());
                }
                let meta = |session: &str, topic: Option<String>, stopped: Option<bool>| CommandMeta { session_key: session.to_string(), topic_id: topic, wake: false, stopped, ..Default::default() };
                let cmd = match (&row.agent_run, &row.shell) {
                    (Some(AgentRun { session_key, topic_id }), _) => meta(session_key, topic_id.clone(), None),
                    (None, Some(shell)) if shell.topic_id.as_deref().is_some_and(|t| !t.is_empty()) => {
                        meta(&shell.session_key, shell.topic_id.clone(), shell.stopped.filter(|s| *s))
                    }
                    _ => return None,
                };
                Some(ScriptProcess { cmd: Some(cmd), ..row.clone() })
            })
            .collect()
    }

    /// `liveCommandsOf`: a chat's processes at work now.
    pub fn live_commands_of(&self, topic_id: &str) -> Vec<Value> {
        self.loaded_state(|state| {
            state
                .running
                .iter()
                .filter(|r| {
                    let topic = r.cmd.as_ref().and_then(|c| c.topic_id.as_deref()).or_else(|| r.agent_run.as_ref().and_then(|a| a.topic_id.as_deref()));
                    r.status == Status::Running && !r.is_person_run() && !r.is_job_run() && topic == Some(topic_id)
                })
                .map(|r| {
                    json!({
                        "processId": r.process_id, "name": r.script_name, "command": r.command, "startedAt": r.started_at,
                        "lastLine": self.line_of(Some(r)), "listen": self.host.listen_of(&r.process_id).unwrap_or_default(),
                        "wakes": r.cmd.as_ref().is_some_and(|c| c.wake),
                    })
                })
                .collect()
        })
    }

    /// `isChatServerTask`: shells are never persisted, so nothing is loaded.
    pub fn is_chat_server_task(&self, subject: &str, task_id: &str) -> bool {
        let Some(topic) = self.host.topic_id_of_subject(subject).filter(|t| !t.is_empty()) else { return false };
        let state = lock(&self.state);
        let found = state.running.iter().find(|r| r.shell.as_ref().is_some_and(|s| s.topic_id.as_deref() == Some(topic.as_str()) && s.shell_id == task_id));
        found.is_some_and(|r| r.status == Status::Running && self.host.listen_of(&r.process_id).is_some_and(|l| !l.is_empty()))
    }

    /// `commandWakeState`. `own_wake`: the processes whose wake opened this turn, comma separated.
    pub fn command_wake_state(&self, session_key: &str, own_wake: Option<&str>) -> CommandWakeState {
        let owes = |r: &ScriptProcess| r.cmd.as_ref().is_some_and(|c| c.wake && c.session_key == session_key);
        self.loaded_state(|state| {
            if state.running.iter().any(owes) {
                CommandWakeState::Running
            } else if state.recent.iter().any(|r| owes(r) && !r.wake_failed && !own_wake.is_some_and(|own| own.split(',').any(|id| id == r.process_id))) {
                CommandWakeState::WakeQueued
            } else {
                CommandWakeState::None
            }
        })
    }

    /// `sessionsAwaitingCommandWake`.
    pub fn sessions_awaiting_command_wake(&self) -> Vec<String> {
        self.loaded_state(|state| {
            let mut keys: Vec<String> = Vec::new();
            for row in state.running.iter().chain(state.recent.iter()) {
                if let Some(cmd) = row.cmd.as_ref().filter(|c| c.wake && !row.wake_failed) {
                    if !keys.contains(&cmd.session_key) {
                        keys.push(cmd.session_key.clone());
                    }
                }
            }
            keys
        })
    }

    /// `stopCommand`. With a registered group TERM is sent before this returns;
    /// the handle is the rest of the close.
    pub fn stop_command(&self, process_id: &str) -> Option<JoinHandle<bool>> {
        let row = lock(&self.state).row(process_id).cloned()?;
        row.cmd.as_ref()?;
        if let Some(group) = self.groups.get(process_id) {
            return Some(self.groups.close_in_background(&group, self.hooks()));
        }
        let alive = row.pid_u32().filter(|pid| self.host.is_pid_alive(*pid));
        self.with(|state, effects| {
            if let Some(cmd) = state.row_mut(process_id).and_then(|r| r.cmd.as_mut()) {
                cmd.stopped = Some(true);
                cmd.wake = false;
            }
            self.save(state);
            if alive.is_none() {
                self.finish_locked(state, effects, process_id, false);
            }
        });
        if let Some(pid) = alive {
            self.host.kill_process_tree(pid, 5000, true);
        }
        None
    }

    /// `settleDeadStopFailedCommands`. True when a row closed.
    pub fn settle_dead_stop_failed_commands(&self) -> bool {
        self.with(|state, effects| {
            let ids: Vec<String> = state
                .running
                .iter()
                .filter(|r| r.status == Status::Running && r.cmd.as_ref().is_some_and(|c| c.stop_failed == Some(true) && c.closing != Some(true)))
                .filter(|r| !r.pid_u32().is_some_and(|pid| self.host.is_pid_alive(pid)))
                .map(|r| r.process_id.clone())
                .collect();
            let mut closed = false;
            for id in ids {
                self.finish_locked(state, effects, &id, false);
                closed |= state.running(&id).is_none();
            }
            closed
        })
    }

    pub(crate) fn publish_change(&self, state: &mut State, effects: &mut Effects, id: &str) {
        self.save(state);
        if !self.attached.load(Ordering::Relaxed) {
            return;
        }
        self.broadcast(state, effects);
        let Some(row) = state.row(id) else { return };
        match (&row.cmd, &row.agent_run) {
            (Some(cmd), _) => effects.push(Effect::PushBackground(cmd.session_key.clone(), cmd.topic_id.clone())),
            (None, Some(run)) => effects.push(Effect::PushBackground(run.session_key.clone(), run.topic_id.clone())),
            _ => {}
        }
    }

    fn stop_commands_of(&self, picked: impl Fn(&CommandMeta) -> bool) -> Vec<JoinHandle<bool>> {
        let ids: Vec<String> = self.loaded_state(|state| state.running.iter().filter(|r| r.cmd.as_ref().is_some_and(&picked)).map(|r| r.process_id.clone()).collect());
        ids.iter().filter_map(|id| self.stop_command(id)).collect()
    }

    /// `stopCommandWakesOf`: how many it stopped, and the closes still running.
    pub fn stop_command_wakes_of(&self, session_key: &str) -> (usize, Vec<JoinHandle<bool>>) {
        let count = self.loaded_state(|state| state.running.iter().filter(|r| r.cmd.as_ref().is_some_and(|c| c.wake && c.session_key == session_key)).count());
        (count, self.stop_commands_of(|c| c.wake && c.session_key == session_key))
    }

    /// `stopQuietCommandsOf`.
    pub fn stop_quiet_commands_of(&self, session_key: &str) -> (usize, Vec<JoinHandle<bool>>) {
        let quiet = |c: &CommandMeta| !c.wake && !c.is_stopped() && c.session_key == session_key;
        let count = self.loaded_state(|state| state.running.iter().filter(|r| r.cmd.as_ref().is_some_and(quiet)).count());
        (count, self.stop_commands_of(quiet))
    }

    /// `settleWakeReadInTurn`: the live turn already read the end.
    pub fn settle_wake_read_in_turn(&self, process_id: &str, session_key: &str) {
        let owed = lock(&self.state).row(process_id).and_then(|r| r.cmd.as_ref()).is_some_and(|c| c.wake && c.session_key == session_key);
        if !owed || self.host.wake_delivered(session_key, process_id) {
            return;
        }
        self.with(|state, _| {
            if let Some(cmd) = state.row_mut(process_id).and_then(|r| r.cmd.as_mut()) {
                cmd.wake = false;
            }
            self.save(state);
        });
    }

    /// `adoptedByParent`: a sub-agent relaunching its parent's stopped service
    /// without a wake starts it for the parent.
    pub fn adopted_by_parent(&self, mut input: StartCommand) -> StartCommand {
        if input.wake {
            return input;
        }
        let Some(parent) = self.host.replaceable_parent_session(&input.session_key).filter(|p| !p.is_empty()) else { return input };
        let label = self.host.command_label(&input.command, input.description.as_deref());
        let state = lock(&self.state);
        let replaced = state
            .running
            .iter()
            .chain(state.recent.iter())
            .find(|r| r.script_name == label && r.cmd.as_ref().is_some_and(|c| c.is_stopped() && c.session_key == parent));
        if let Some(topic) = replaced.and_then(|r| r.cmd.as_ref()).map(|c| c.topic_id.clone()) {
            input.session_key = parent;
            input.topic_id = topic;
        }
        input
    }

    /// The group of a process just spawned, registered. On failure it is killed.
    fn own_group(&self, child: &mut Child, register: impl FnOnce(ProcessGroupIdentity) -> CommandProcessGroup) -> Result<(), StartError> {
        let identity = match capture_process_group(i64::from(child.id())) {
            Ok(identity) => identity,
            Err(why) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(StartError::Group(why));
            }
        };
        let Some(identity) = identity else { return Ok(()) };
        if let Err(why) = self.groups.register(register(identity.clone())) {
            if process_group_identity_matches(&identity) && process_group_alive(identity.pgid) {
                let _ = signal_group(identity.pgid, groups::SIGKILL);
            }
            let _ = child.wait();
            return Err(StartError::Group(why));
        }
        Ok(())
    }

    /// Reaps the child and closes its row when it ends.
    fn wait_for(&self, mut child: Child, id: String) {
        let me = self.me.clone();
        std::thread::Builder::new().name("command-end".into()).spawn(move || {
            let _ = child.wait();
            if let Some(commands) = me.upgrade() {
                commands.finish_command(&id, false);
            }
        }).expect("a thread starts");
    }

    fn announce(&self, state: &mut State, effects: &mut Effects, id: &str) {
        self.save(state);
        if !self.attached.load(Ordering::Relaxed) {
            return;
        }
        self.broadcast(state, effects);
        if let Some(cmd) = state.row(id).and_then(|r| r.cmd.as_ref()) {
            effects.push(Effect::PushBackground(cmd.session_key.clone(), cmd.topic_id.clone()));
        }
    }

    /// `run_command`. `Ok(None)` where there is no POSIX shell (Windows).
    pub fn start_command_process(&self, db: &Connection, input: StartCommand) -> Result<Option<Started>, StartError> {
        let o = self.adopted_by_parent(input);
        let process_id = new_id()?;
        let person = o.origin.as_deref() == Some("person");
        // A person's run is theirs to end; the cap is for what an agent starts.
        let cap_minutes = if person { 0 } else { self.host.command_max_minutes() };
        let cap = WatchdogCap { mark_path: self.timeout_mark_path(&process_id).to_string_lossy().into_owned(), seconds: (cap_minutes * 60) as f64 };
        let text = |p: std::path::PathBuf| p.to_string_lossy().into_owned();
        let Some(argv) = command_argv(&o.command, &text(self.exit_path(&process_id)), &text(self.groups.stop_path(&process_id)), Platform::current(), Some(&cap)) else {
            return Ok(None);
        };
        let colors: &[(&str, &str)] = if person { &[("FORCE_COLOR", "1"), ("CLICOLOR_FORCE", "1")] } else { &[("FORCE_COLOR", "0"), ("NO_COLOR", "1")] };
        let mut extra: Vec<(String, String)> = colors.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        extra.push(("TOPICS_SESSION_KEY".into(), o.session_key.clone()));
        extra.extend(o.extra_env.iter().cloned());
        let mut env = self.host.command_env(extra);
        if person {
            env.remove("NO_COLOR");
        }
        self.host.apply_job_quota(&o.session_key, &mut env);
        // Before the start: an appending command's file is measured before it writes.
        let stdout_file = self.follow_of(&o.command, &o.cwd);
        let log_path = self.log_path(&process_id);
        let log = append_to(&log_path)?;
        let errors = log.try_clone().map_err(|e| StartError::Spawn(e.to_string()))?;
        let stdin = match &o.stdin {
            Some(pipe) => pipe.try_clone().map_err(|e| StartError::Spawn(e.to_string()))?.into(),
            None => Stdio::null(),
        };
        let mut child = spawn_detached(&argv, &o.cwd, &env, stdin, log, errors)?;
        let pid = i64::from(child.id());
        let started_at = js::iso_time(js::now_ms());
        let card_id = lifecycle::card_id_for_topic(db, o.topic_id.as_deref());
        self.own_group(&mut child, |g| CommandProcessGroup {
            process_id: process_id.clone(),
            owner_key: o.session_key.clone(),
            card_id,
            topic_id: o.topic_id.clone(),
            pgid: g.pgid,
            leader_pid: g.pid,
            leader_start_time: g.start_time,
            started_at: started_at.clone(),
            retiring_at: None,
            stop_failed: None,
            extra: Default::default(),
        })?;
        let wake = o.wake && o.topic_id.as_deref().is_some_and(|t| !t.is_empty());
        let row = ScriptProcess {
            process_id: process_id.clone(),
            script_name: self.host.command_label(&o.command, o.description.as_deref()),
            command: o.command.clone(),
            project_path: o.project_path.clone(),
            status: Status::Running,
            pid: Some(pid),
            pid_lstart: persist::pid_start_time(pid),
            started_at: started_at.clone(),
            source: Some("command".into()),
            cmd: Some(CommandMeta {
                session_key: o.session_key.clone(),
                topic_id: o.topic_id.clone(),
                wake,
                cap_minutes: (cap_minutes > 0).then_some(cap_minutes),
                origin: o.origin.clone(),
                follow: stdout_file.follow,
                unfollowed: stdout_file.unfollowed,
                ..Default::default()
            }),
            ..Default::default()
        };
        let script_name = row.script_name.clone();
        self.with(|state, effects| {
            state.insert_running(row);
            self.follow_log(state, &process_id, &log_path, 0);
            self.start_follow(state, &process_id);
            self.announce(state, effects, &process_id);
            if !wake {
                effects.push(Effect::KickServices); // it may be a server
            }
        });
        self.wait_for(child, process_id.clone());
        Ok(Some(Started { process_id, script_name, pid, started_at, wake }))
    }

    /// A scheduled command (R11): argv, its own stderr and stdin files.
    pub fn start_job_command_process(&self, o: JobCommandSpec) -> Result<Started, StartError> {
        let process_id = new_id()?;
        let text = |p: std::path::PathBuf| p.to_string_lossy().into_owned();
        let argv = job_argv(&o.argv, &text(self.exit_path(&process_id)), &text(self.groups.stop_path(&process_id)), &text(self.timeout_mark_path(&process_id)), o.timeout_sec, Platform::current())
            .ok_or(StartError::NoShell)?;
        let mut extra = vec![("FORCE_COLOR".to_string(), "0".to_string()), ("NO_COLOR".to_string(), "1".to_string())];
        extra.extend(o.env.iter().cloned());
        extra.push(("TOPICS_JOB_ID".into(), o.job_id.clone()));
        extra.push(("TOPICS_JOB_RUN_ID".into(), o.run_id.clone()));
        let env = self.host.command_env(extra);
        let spawn = |e: std::io::Error| StartError::Spawn(e.to_string());
        let stdin_path = self.stdin_path(&process_id);
        fs::write(&stdin_path, o.stdin.as_deref().unwrap_or("")).map_err(spawn)?;
        let log_path = self.log_path(&process_id);
        let stdin = File::open(&stdin_path).map_err(spawn)?;
        let mut child = spawn_detached(&argv, &o.cwd, &env, stdin.into(), append_to(&log_path)?, append_to(&self.stderr_path(&process_id))?)?;
        let pid = i64::from(child.id());
        let started_at = js::iso_time(js::now_ms());
        self.own_group(&mut child, |g| CommandProcessGroup {
            process_id: process_id.clone(),
            owner_key: format!("job:{}", o.job_id),
            card_id: None,
            topic_id: None,
            pgid: g.pgid,
            leader_pid: g.pid,
            leader_start_time: g.start_time,
            started_at: started_at.clone(),
            retiring_at: None,
            stop_failed: None,
            extra: Default::default(),
        })?;
        let script_name = format!("job {}", o.job_id);
        let row = ScriptProcess {
            process_id: process_id.clone(),
            script_name: script_name.clone(),
            command: o.argv.join(" "),
            project_path: o.cwd.clone(),
            status: Status::Running,
            pid: Some(pid),
            started_at: started_at.clone(),
            source: Some("command".into()),
            cmd: Some(CommandMeta {
                session_key: format!("job:{}", o.job_id),
                wake: false,
                origin: Some("job".into()),
                job: Some(JobRef { job_id: o.job_id.clone(), run_id: o.run_id.clone() }),
                ..Default::default()
            }),
            ..Default::default()
        };
        self.with(|state, effects| {
            state.insert_running(row);
            self.follow_log(state, &process_id, &log_path, 0);
            self.announce(state, effects, &process_id);
        });
        self.wait_for(child, process_id.clone());
        Ok(Started { process_id, script_name, pid, started_at, wake: false })
    }

    /// Stops a scheduled command's whole group, with or without its row.
    pub fn stop_job_command(&self, process_id: &str) -> Option<JoinHandle<bool>> {
        match self.groups.get(process_id) {
            Some(group) => Some(self.groups.close_in_background(&group, self.hooks())),
            None => self.stop_command(process_id),
        }
    }

    // ── what `routes/processes.ts` and the shells do to the rows ──────────

    pub fn insert_running(&self, row: ScriptProcess) {
        self.with(|state, effects| {
            self.load_locked(state, effects);
            state.insert_running(row);
        });
    }

    pub fn row(&self, process_id: &str) -> Option<ScriptProcess> {
        lock(&self.state).row(process_id).cloned()
    }

    /// Changes a row in place; the caller saves and broadcasts.
    pub fn update_row(&self, process_id: &str, change: impl FnOnce(&mut ScriptProcess)) -> bool {
        self.with(|state, _| state.row_mut(process_id).map(change).is_some())
    }

    /// `appendOutput`.
    pub fn append_output(&self, process_id: &str, text: &str, whole: bool) {
        self.with(|state, _| self.append_to_row(state, process_id, text, whole));
    }

    /// Moves an ended row to the recent list (`addToRecent`).
    pub fn add_to_recent(&self, process_id: &str) {
        self.with(|state, _| {
            if let Some(row) = state.take_running(process_id) {
                self.push_recent(state, row);
            }
        });
    }

    /// The outcome of a row the list has dropped.
    pub fn forgotten_end(&self, process_id: &str) -> Option<ForgottenEnd> {
        lock(&self.state).forgotten.iter().find(|e| e.process_id == process_id).cloned()
    }

    /// `endOfRow`.
    pub fn end_of_row(row: &ScriptProcess) -> ForgottenEnd {
        output::end_of_row(row)
    }

    /// `saveState`.
    pub fn save_state(&self) {
        self.with(|state, _| self.save(state));
    }

    /// `broadcastScriptsUpdate`.
    pub fn broadcast_scripts_update(&self) {
        self.with(|state, effects| self.broadcast(state, effects));
    }

    /// The cached `GET /api/scripts` answer: `(data, at, with ports)`.
    pub fn cached_response(&self) -> Option<(Value, i64, bool)> {
        lock(&self.state).response_cache.clone()
    }

    pub fn set_cached_response(&self, cache: Option<(Value, i64, bool)>) {
        lock(&self.state).response_cache = cache;
    }

    /// The registry's part of the fleet: `(pid, lstart)` of the running rows.
    pub fn fleet_sources(&self) -> Vec<(u32, Option<String>)> {
        let state = lock(&self.state);
        state.running.iter().filter(|r| r.status == Status::Running).filter_map(|r| Some((r.pid_u32()?, r.pid_lstart.clone()))).collect()
    }
}
