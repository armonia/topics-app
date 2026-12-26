//! The part of `routes/processes.ts` that owns a process: `run_script`, its
//! Stop, and the preview servers of `processes-shells.ts`.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;

use serde_json::{json, Value};
use topics_server_core::js;

use super::groups::{capture_process_group, lock, process_group_alive, process_group_identity_matches, signal_group, SIGKILL};
use super::persist::pid_start_time;
use super::state::{AgentRun, CardRun, Commands, Effect, Effects, ScriptProcess, State, Status};
use super::{new_id, StartError, Started};
use crate::api::commands::CommandProcessGroup;

const SIGTERM: i32 = 15;

/// A script detected in a project, ready to start.
#[derive(Debug, Clone, Default)]
pub struct StartScript {
    pub project_path: String,
    /// The name people read, not the `<manifest>#<name>` id.
    pub name: String,
    pub argv: Vec<String>,
    pub env: HashMap<String, String>,
    pub tty: bool,
    /// Set when a board card owns it: it gets a registered process group.
    pub owner: Option<CardRun>,
}

fn exit_code_of(status: std::process::ExitStatus) -> i64 {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + i64::from(signal);
        }
    }
    status.code().map_or(-1, i64::from)
}

/// The longest prefix of `bytes` that does not end inside a character.
fn split_complete(mut bytes: Vec<u8>) -> (String, Vec<u8>) {
    let mut at = 0;
    let cut = loop {
        match std::str::from_utf8(&bytes[at..]) {
            Ok(_) => break bytes.len(),
            Err(error) => match error.error_len() {
                Some(bad) => at += error.valid_up_to() + bad,
                None => break at + error.valid_up_to(),
            },
        }
    };
    let rest = bytes.split_off(cut);
    (String::from_utf8_lossy(&bytes).into_owned(), rest)
}

impl Commands {
    /// `startScriptProcess`.
    pub fn start_script(&self, o: StartScript) -> Result<Started, StartError> {
        let process_id = new_id()?;
        let command_line = o.argv.join(" ");
        let base = if o.tty { super::text::wrap_pty(o.argv) } else { o.argv };
        let argv = match &o.owner {
            Some(_) => super::process::command_group_argv(&base, &self.groups.stop_path(&process_id).to_string_lossy(), super::process::Platform::current()),
            None => base,
        };
        let Some((program, rest)) = argv.split_first() else { return Err(StartError::Spawn("empty command".into())) };
        let mut command = Command::new(program);
        command.args(rest).current_dir(&o.project_path).env_clear().envs(&o.env).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        // Only an owned run leads a group of its own, as Bun: the Stop of any
        // other signals the one pid and leaves its grandchildren.
        #[cfg(unix)]
        if o.owner.is_some() {
            use std::os::unix::process::CommandExt;
            // SAFETY: `setsid` is async-signal-safe and touches no memory.
            unsafe {
                command.pre_exec(|| if libc::setsid() < 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) });
            }
        }
        let mut child = command.spawn().map_err(|e| StartError::Spawn(e.to_string()))?;
        let pid = i64::from(child.id());
        let started_at = js::iso_time(js::now_ms());
        if let Some(owner) = &o.owner {
            let identity = capture_process_group(pid).map_err(|why| {
                let _ = child.kill();
                let _ = child.wait();
                StartError::Group(why)
            })?;
            if let Some(identity) = identity {
                let group = CommandProcessGroup {
                    process_id: process_id.clone(),
                    owner_key: owner.session_key.clone(),
                    card_id: Some(owner.card_id.clone()),
                    topic_id: owner.topic_id.clone(),
                    pgid: identity.pgid,
                    leader_pid: identity.pid,
                    leader_start_time: identity.start_time.clone(),
                    started_at: started_at.clone(),
                    retiring_at: None,
                    stop_failed: None,
                    extra: Default::default(),
                };
                if let Err(why) = self.groups.register(group) {
                    if process_group_identity_matches(&identity) && process_group_alive(identity.pgid) {
                        let _ = signal_group(identity.pgid, SIGKILL);
                    }
                    let _ = child.wait();
                    return Err(StartError::Group(why));
                }
            }
        }
        let row = ScriptProcess {
            process_id: process_id.clone(),
            script_name: o.name.clone(),
            command: command_line,
            project_path: o.project_path,
            status: Status::Running,
            pid: Some(pid),
            pid_lstart: pid_start_time(pid),
            started_at: started_at.clone(),
            agent_run: o.owner.as_ref().map(|c| AgentRun { session_key: c.session_key.clone(), topic_id: c.topic_id.clone() }),
            card_run: o.owner,
            ..Default::default()
        };
        self.with(|state, effects| {
            self.load_locked(state, effects);
            state.insert_running(row);
            self.save(state);
            self.broadcast(state, effects);
        });
        if let Some(out) = child.stdout.take() {
            self.drain(out, process_id.clone(), o.tty);
        }
        if let Some(err) = child.stderr.take() {
            self.drain(err, process_id.clone(), o.tty);
        }
        let me = self.me.clone();
        let id = process_id.clone();
        std::thread::spawn(move || {
            let code = child.wait().ok().map(exit_code_of);
            if let Some(commands) = me.upgrade() {
                commands.script_exited(&id, code);
            }
        });
        Ok(Started { process_id, script_name: o.name, pid, started_at, wake: false })
    }

    fn drain(&self, mut stream: impl Read + Send + 'static, id: String, tty: bool) {
        let me = self.me.clone();
        std::thread::spawn(move || {
            let mut chunk = [0u8; 16 * 1024];
            let mut held = Vec::new();
            loop {
                let read = match stream.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        eprintln!("[Processes] {id}: output drain stopped, the log is truncated: {error}");
                        break;
                    }
                };
                let mut bytes = std::mem::take(&mut held);
                bytes.extend_from_slice(&chunk[..read]);
                let (mut text, rest) = split_complete(bytes);
                held = rest;
                if tty {
                    text = super::text::strip_ansi(&text);
                }
                let Some(commands) = me.upgrade() else { return };
                commands.with(|state, _| {
                    commands.append_to_row(state, &id, &text, false);
                    commands.notify_script_output(state, &id);
                });
            }
        });
    }

    fn script_exited(&self, id: &str, code: Option<i64>) {
        self.with(|state, effects| {
            let Some(row) = state.running(id) else { return };
            if row.closing || row.stop_failed {
                return;
            }
            let Some(mut row) = state.take_running(id) else { return };
            row.status = if code == Some(0) { Status::Done } else { Status::Error };
            row.exit_code = code;
            row.completed_at = Some(js::iso_time(js::now_ms()));
            let agent = row.agent_run.clone();
            self.push_recent(state, row);
            self.save(state);
            self.broadcast(state, effects);
            // An agent's server ended: its chat says so now, not at the next poll.
            if let Some(agent) = agent {
                effects.push(Effect::PushBackground(agent.session_key, agent.topic_id));
            }
            effects.push(Effect::ForgetGroupIfGone(id.to_string()));
        });
    }

    /// `killRunningScript`. `false` when there is nothing to kill: a shell
    /// whose process has not been located, which therefore stays listed.
    pub fn kill_script(&self, id: &str) -> bool {
        let Some(row) = self.row(id) else { return false };
        if row.cmd.is_some() {
            // The handle is the rest of the close: it runs on by itself.
            drop(self.stop_command(id));
            return true;
        }
        if row.card_run.is_some() {
            if let Some(group) = self.groups.get(id) {
                drop(self.groups.close_in_background(&group, self.hooks()));
                return true;
            }
        }
        if matches!(row.source.as_deref(), Some("detected" | "shell")) {
            return self.kill_foreign(&row);
        }
        let alive = row.pid_u32().filter(|pid| self.host.is_pid_alive(*pid));
        let Some(pid) = alive else {
            self.with(|state, effects| {
                let Some(mut row) = state.take_running(id) else { return };
                row.status = Status::Error;
                row.completed_at = Some(js::iso_time(js::now_ms()));
                row.exit_code = row.exit_code.or(Some(-1));
                self.push_recent(state, row);
                self.save(state);
                self.broadcast(state, effects);
            });
            return true;
        };
        if signal_group(i64::from(pid), SIGTERM).is_err() {
            signal_one(pid, SIGTERM);
        }
        let me = self.me.clone();
        let id = id.to_string();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(5));
            // Ours exited meanwhile: the pid may belong to somebody else now.
            let Some(commands) = me.upgrade() else { return };
            if lock(&commands.state).running(&id).is_some() && commands.host.is_pid_alive(pid) {
                signal_one(pid, SIGKILL);
            }
        });
        true
    }

    /// Detected servers and agent shells: processes Topics did not spawn. The
    /// pid's tree, never its group, which may be the CLI's PTY.
    fn kill_foreign(&self, row: &ScriptProcess) -> bool {
        let id = row.process_id.as_str();
        if let Some(shell) = row.shell.as_ref() {
            let Some(pid) = row.pid_u32() else { return false };
            self.finish_background_shell(id, "killed", None);
            // A shell already dead leaves a broken tree below: the snapshot
            // taken while it lived still finds the reparented children.
            self.sweep_orphaned_shell_tree(shell);
            if self.host.is_pid_alive(pid) {
                self.host.kill_process_tree(pid, 5000, false);
            }
        } else {
            if row.source.as_deref() == Some("shell") {
                return false;
            }
            self.with(|state, _| state.take_running(id));
            if let Some(pid) = row.pid_u32().filter(|pid| self.host.is_pid_alive(*pid)) {
                self.host.kill_process_tree(pid, 5000, false);
            }
        }
        self.with(|state, effects| self.broadcast(state, effects));
        true
    }

    /// An agent's `run_script` belongs to its chat.
    pub fn set_agent_run(&self, id: &str, run: AgentRun) {
        self.with(|state, effects| {
            if let Some(row) = state.row_mut(id) {
                row.agent_run = Some(run);
                effects.push(Effect::KickServices);
            }
        });
    }

    /// `registerPreviewProcess`: keyed by task and port, so that a second boot
    /// of a task never hides the first one's process.
    pub fn register_preview_process(&self, task_id: &str, port: u16, pid: Option<i64>, command: &str, cwd: &str) {
        let short: String = task_id.chars().take(8).collect();
        let row = ScriptProcess {
            process_id: format!("preview:{short}:{port}"),
            script_name: format!("preview :{port}"),
            command: command.to_string(),
            project_path: cwd.to_string(),
            status: Status::Running,
            pid,
            pid_lstart: pid.and_then(pid_start_time),
            started_at: js::iso_time(js::now_ms()),
            output: vec![format!("[anteprima task {short} · http://localhost:{port}]")],
            source: Some("script".into()),
            ..Default::default()
        };
        self.with(|state, effects| {
            self.load_locked(state, effects);
            state.insert_running(row);
            self.save(state);
            self.broadcast(state, effects);
        });
    }

    /// `unregisterPreviewProcess`: every boot of the task.
    pub fn unregister_preview_process(&self, task_id: &str) {
        let short: String = task_id.chars().take(8).collect();
        let (bare, prefix) = (format!("preview:{short}"), format!("preview:{short}:"));
        self.with(|state, effects| {
            self.load_locked(state, effects);
            let before = state.running.len();
            state.running.retain(|r| r.process_id != bare && !r.process_id.starts_with(&prefix));
            if state.running.len() != before {
                self.save(state);
                self.broadcast(state, effects);
            }
        });
    }

    /// The pids the panel claims, without previews: the roots of
    /// `trackedScriptPidTrees` (the caller adds their descendants).
    pub fn tracked_script_roots(&self) -> Vec<u32> {
        self.load_registry();
        let state = lock(&self.state);
        state.running.iter().filter(|r| !r.process_id.starts_with("preview:") && r.status == Status::Running).filter_map(ScriptProcess::pid_u32).collect::<HashSet<_>>().into_iter().collect()
    }

    /// The `{ scripts }` rows of one project (an agent's view: no person runs,
    /// no scheduled commands) or of all of them, without ports.
    pub fn listed_rows(&self, project: Option<&str>) -> (Vec<ScriptProcess>, Vec<ScriptProcess>) {
        self.load_registry();
        let state = lock(&self.state);
        let wanted = |r: &&ScriptProcess| project.filter(|p| !p.is_empty()).is_none_or(|p| r.project_path == p && !r.is_person_run() && !r.is_job_run());
        (state.running.iter().filter(wanted).cloned().collect(), state.recent.iter().filter(wanted).cloned().collect())
    }

    /// The attach of `createProcessesRouter`: the rows that ended before there
    /// was a database are closed, then the list is trimmed.
    pub fn settle_loaded_runs(&self) {
        self.with(|state: &mut State, effects: &mut Effects| {
            self.load_locked(state, effects);
            let ended: Vec<(String, bool, bool)> = state.recent.iter().map(|r| (r.process_id.clone(), r.is_person_run(), r.is_job_run())).collect();
            for (id, person, job) in ended {
                if person && self.attached.load(Ordering::Relaxed) {
                    if let Some(row) = state.row(&id).filter(|r| r.cmd.is_some()) {
                        effects.push(Effect::SettlePerson(Box::new(row.clone())));
                    }
                } else if job {
                    self.settle_job_locked(state, effects, &id);
                }
            }
            let before = state.recent.len();
            self.trim_recent(state);
            if state.recent.len() != before {
                self.save(state);
            }
        });
    }

    /// `serviceRows` over the running rows, as the port watcher reads them.
    pub fn service_snapshot(&self) -> (Vec<ScriptProcess>, Vec<ScriptProcess>) {
        let (running, recent) = self.listed_rows(None);
        (Commands::service_rows(&running), Commands::service_rows(&recent))
    }

    /// The last line a row printed, as `liveCommandsOf` and the frames show it.
    pub fn last_line(&self, row: &ScriptProcess) -> String {
        self.line_of(Some(row))
    }

    /// The `scripts:updated` payload as a value, for diagnostics and tests.
    pub fn snapshot_value(&self) -> Value {
        json!(self.scripts_snapshot())
    }
}

/// A signal to one pid; a process already gone is not an error.
pub(crate) fn signal_one(pid: u32, signal: i32) {
    #[cfg(unix)]
    if let Ok(pid) = libc::pid_t::try_from(pid) {
        if pid > 1 {
            // SAFETY: plain kill(2) on a positive pid.
            unsafe { libc::kill(pid, signal) };
        }
    }
    #[cfg(not(unix))]
    let _ = (pid, signal);
}
