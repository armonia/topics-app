//! `routes/processes-shells.ts`: the background shells an agent leaves running.
//! They live in the same registry, so the panel shows, logs and stops them.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Duration;

use topics_server_core::js;

use super::groups::lock;
use super::persist::output_within;
use super::scripts::signal_one;
use super::state::{Commands, Effect, ScriptProcess, ShellMeta, Status};

const RESOLVE_MAX_ATTEMPTS: u32 = 15;

/// What the shells ask of the machine and of the providers.
pub trait ShellProbes: Send + Sync {
    /// `getSessionCliPid`.
    fn cli_pid(&self, session_key: &str) -> Option<u32>;
    /// `getDescendantPids`; `fresh` skips the cached table.
    fn descendants(&self, pid: u32, fresh: bool) -> HashSet<u32>;
    /// `getPidStartTimes`.
    fn start_times(&self, pids: &[u32]) -> HashMap<u32, String>;
    /// `ps -o pid=,command= -p`.
    fn commands_of(&self, pids: &[u32]) -> Vec<(u32, String)>;
}

/// `ps -o pid=,command=` for a list of pids.
pub fn read_commands(pids: &[u32]) -> Vec<(u32, String)> {
    let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let mut ps = std::process::Command::new("ps");
    ps.args(["-o", "pid=,command=", "-p", &list]);
    output_within(ps, Duration::from_secs(30))
        .unwrap_or_default()
        .lines()
        .filter_map(|line| {
            let (pid, command) = line.trim().split_once(char::is_whitespace)?;
            Some((pid.parse().ok()?, command.trim_start().to_string()))
        })
        .collect()
}

/// The `backgroundShellBanner` of `shared/background-shell-registry.ts`.
pub fn shell_banner(shell_id: &str) -> String {
    format!("[shell in background dell'agente, id {shell_id}]")
}

/// `shellProcessKey`.
pub fn shell_process_key(session_key: &str, shell_id: &str) -> String {
    format!("shell:{session_key}:{shell_id}")
}

fn shell_label(command: &str) -> String {
    let line = command.split_whitespace().collect::<Vec<_>>().join(" ");
    let units: Vec<u16> = line.encode_utf16().collect();
    if units.len() > 48 {
        format!("{}…", String::from_utf16_lossy(&units[..47]))
    } else if line.is_empty() {
        "shell".into()
    } else {
        line
    }
}

/// A background shell the CLI just announced.
#[derive(Debug, Clone, Default)]
pub struct NewShell {
    pub session_key: String,
    pub topic_id: Option<String>,
    pub shell_id: String,
    pub command: String,
    pub cwd: String,
    pub owner_pid: Option<u32>,
    /// The file the CLI writes the shell's output to (BGSHELL-05).
    pub output_path: Option<String>,
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Commands {
    /// `registerBackgroundShell`. The pid is looked up by the caller's next
    /// [`Commands::resolve_shell`] or by the detector's pass.
    pub fn register_background_shell(&self, shell: NewShell) -> String {
        let id = shell_process_key(&shell.session_key, &shell.shell_id);
        self.with(|state, effects| {
            self.load_locked(state, effects);
            // The same shell again keeps its output.
            if let Some(row) = state.running_mut(&id) {
                if let Some(meta) = row.shell.as_mut() {
                    meta.owner_pid = shell.owner_pid.or(meta.owner_pid);
                }
                return;
            }
            state.insert_running(ScriptProcess {
                process_id: id.clone(),
                script_name: shell_label(&shell.command),
                command: shell.command.clone(),
                project_path: shell.cwd.clone(),
                status: Status::Running,
                started_at: js::iso_time(js::now_ms()),
                output: vec![shell_banner(&shell.shell_id)],
                source: Some("shell".into()),
                shell: Some(ShellMeta {
                    shell_id: shell.shell_id.clone(),
                    session_key: shell.session_key.clone(),
                    topic_id: shell.topic_id.clone(),
                    stopped: None,
                    owner_pid: shell.owner_pid,
                    ..Default::default()
                }),
                ..Default::default()
            });
            // Its log grows from that file, read by the agent or not.
            if let Some(path) = shell.output_path.as_deref() {
                self.follow_log(state, &id, Path::new(path), 0);
            }
            self.broadcast(state, effects);
        });
        id
    }

    fn claimed_pids(&self) -> HashSet<u32> {
        lock(&self.state).running.iter().filter_map(ScriptProcess::pid_u32).collect()
    }

    fn resolve_pid(probes: &dyn ShellProbes, owner: u32, command: &str, claimed: &HashSet<u32>, fresh: bool) -> Option<u32> {
        let needle = one_line(command);
        if needle.chars().count() < 3 {
            return None;
        }
        let mut tree = probes.descendants(owner, fresh);
        tree.remove(&owner); // the CLI is never the shell
        let candidates: Vec<u32> = tree.into_iter().filter(|p| !claimed.contains(p)).collect();
        if candidates.is_empty() {
            return None;
        }
        probes.commands_of(&candidates).into_iter().find(|(_, cmd)| one_line(cmd).contains(&needle)).map(|(pid, _)| pid)
    }

    fn set_shell_pid(&self, id: &str, pid: u32) -> bool {
        self.with(|state, effects| {
            let Some(row) = state.running_mut(id).filter(|r| r.pid.is_none()) else { return false };
            row.pid = Some(i64::from(pid));
            // It may be a server: its port comes a moment later.
            effects.push(Effect::KickServices);
            self.broadcast(state, effects);
            true
        })
    }

    /// `resolveShellNow`: a shell just started is looked up on a fresh table.
    pub fn resolve_shell(&self, id: &str, probes: &dyn ShellProbes) {
        let Some(row) = self.row(id) else { return };
        let Some(meta) = row.shell.as_ref() else { return };
        let Some(owner) = probes.cli_pid(&meta.session_key).or(meta.owner_pid).filter(|p| self.host.is_pid_alive(*p)) else { return };
        if let Some(pid) = Self::resolve_pid(probes, owner, &row.command, &self.claimed_pids(), true) {
            self.set_shell_pid(id, pid);
        }
    }

    /// `settleEndedShells`: the shells of a session whose process exited close now.
    pub fn settle_ended_shells(&self, session_key: &str) {
        let ended: Vec<ScriptProcess> = lock(&self.state)
            .running
            .iter()
            .filter(|r| r.shell.as_ref().is_some_and(|s| s.session_key == session_key))
            .filter(|r| r.pid_u32().is_some_and(|p| !self.host.is_pid_alive(p)))
            .cloned()
            .collect();
        for row in ended {
            if let Some(meta) = row.shell.as_ref() {
                self.sweep_orphaned_shell_tree(meta);
            }
            self.finish_background_shell(&row.process_id, "completed", None);
        }
    }

    /// `noteBackgroundShellOutput`: a `BashOutput` of the agent.
    pub fn note_background_shell_output(&self, session_key: &str, shell_id: &str, output: Option<&str>, status: Option<&str>, exit_code: Option<i64>) {
        let id = shell_process_key(session_key, shell_id);
        let known = self.with(|state, effects| {
            self.load_locked(state, effects);
            // With a file, the file is the output.
            let tailed = state.tails.contains_key(&id);
            if state.running(&id).is_none_or(|r| r.source.as_deref() != Some("shell")) {
                return false;
            }
            if let Some(text) = output.filter(|_| !tailed) {
                self.append_to_row(state, &id, text, true);
            }
            true
        });
        if !known {
            return;
        }
        match status.filter(|s| *s != "running") {
            Some(status) => self.finish_background_shell(&id, status, exit_code),
            None => self.with(|state, effects| self.broadcast(state, effects)),
        }
    }

    /// `closeBackgroundShell`: `KillShell`, or the process is gone.
    pub fn close_background_shell(&self, session_key: &str, shell_id: &str, status: &str, exit_code: Option<i64>) {
        let id = shell_process_key(session_key, shell_id);
        if self.row(&id).is_some_and(|r| r.source.as_deref() == Some("shell")) {
            self.finish_background_shell(&id, status, exit_code);
        }
    }

    /// `finishBackgroundShell`: `completed`, `failed` or `killed`. Never persisted.
    pub fn finish_background_shell(&self, id: &str, status: &str, exit_code: Option<i64>) {
        self.with(|state, effects| {
            if state.running(id).is_none_or(|r| r.status != Status::Running) {
                return;
            }
            self.pump_tail(state, id);
            state.tails.remove(id);
            let Some(row) = state.running_mut(id) else { return };
            row.status = if status == "completed" { Status::Done } else { Status::Error };
            row.completed_at = Some(js::iso_time(js::now_ms()));
            if exit_code.is_some() {
                row.exit_code = exit_code;
            } else if status == "killed" {
                row.exit_code = row.exit_code.or(Some(-1));
            }
            let word = match status {
                "killed" => "terminata",
                "failed" => "fallita",
                _ => "conclusa",
            };
            self.append_to_row(state, id, &format!("\n[shell {word}]"), true);
            let Some(mut row) = state.take_running(id) else { return };
            if status == "killed" {
                if let Some(meta) = row.shell.as_mut() {
                    meta.stopped = Some(true);
                }
            }
            let shell = row.shell.clone();
            self.push_recent(state, row);
            state.response_cache = None;
            self.broadcast(state, effects);
            // A server that ended: its chat says so now (BGVIS-09).
            if let Some(shell) = shell.filter(|_| self.host.listen_of(id).is_some()) {
                effects.push(Effect::PushBackground(shell.session_key, shell.topic_id));
                effects.push(Effect::ForgetServiceLater(id.to_string()));
            }
        });
    }

    /// Children of a dead shell, on the last subtree seen while it lived. Only
    /// the same incarnation of a pid is signalled.
    pub fn sweep_orphaned_shell_tree(&self, meta: &ShellMeta) {
        let snapshot = meta.tree.clone();
        if snapshot.is_empty() {
            return;
        }
        std::thread::spawn(move || {
            let pids: Vec<u32> = snapshot.keys().copied().collect();
            let same = |pids: &[u32]| {
                let now = read_start_times_blocking(pids);
                pids.iter().copied().filter(|p| now.get(p) == snapshot.get(p)).collect::<Vec<_>>()
            };
            let live = same(&pids);
            if live.is_empty() {
                return;
            }
            live.iter().for_each(|p| signal_one(*p, 15));
            std::thread::sleep(Duration::from_secs(5));
            same(&live).into_iter().for_each(|p| signal_one(p, 9));
        });
    }

    /// `captureShellTree`: pid to start time of everything under a live shell.
    fn capture_shell_tree(&self, id: &str, shell_pid: u32, probes: &dyn ShellProbes) {
        let mut tree = probes.descendants(shell_pid, false);
        tree.remove(&shell_pid);
        let previous = self.row(id).and_then(|r| r.shell).map(|s| s.tree).unwrap_or_default();
        let missing: Vec<u32> = tree.iter().copied().filter(|p| !previous.contains_key(p)).collect();
        let fresh = if missing.is_empty() { HashMap::new() } else { probes.start_times(&missing) };
        let next: HashMap<u32, String> = tree.into_iter().filter_map(|p| Some((p, previous.get(&p).or_else(|| fresh.get(&p))?.clone()))).collect();
        self.with(|state, _| {
            if let Some(meta) = state.running_mut(id).and_then(|r| r.shell.as_mut()) {
                meta.tree = next;
            }
        });
    }

    /// `reconcileBackgroundShells`: finds the pid of each shell and closes the
    /// ones that are over. True when something changed.
    pub fn reconcile_background_shells(&self, probes: &dyn ShellProbes) -> bool {
        let shells: Vec<ScriptProcess> =
            lock(&self.state).running.iter().filter(|r| r.source.as_deref() == Some("shell") && r.status == Status::Running).cloned().collect();
        let mut changed = false;
        let mut claimed = self.claimed_pids();
        for row in shells {
            let Some(meta) = row.shell.clone() else { continue };
            let id = row.process_id.as_str();
            let alive = |p: u32| self.host.is_pid_alive(p);
            let cli = probes.cli_pid(&meta.session_key);
            if let Some(pid) = row.pid_u32() {
                let shell_dead = !alive(pid);
                let owner_dead = !cli.or(meta.owner_pid).is_some_and(alive);
                if shell_dead || owner_dead {
                    self.sweep_orphaned_shell_tree(&meta);
                    // A shell whose CLI died under it was cut short, not done.
                    self.finish_background_shell(id, if shell_dead { "completed" } else { "killed" }, None);
                    changed = true;
                } else {
                    self.capture_shell_tree(id, pid, probes);
                }
                continue;
            }
            if let Some(cli) = cli {
                self.with(|state, _| {
                    if let Some(meta) = state.running_mut(id).and_then(|r| r.shell.as_mut()) {
                        meta.owner_pid = Some(cli);
                    }
                });
            }
            let Some(owner) = cli.filter(|p| alive(*p)) else {
                self.sweep_orphaned_shell_tree(&meta);
                self.finish_background_shell(id, "killed", None);
                changed = true;
                continue;
            };
            if meta.resolve_attempts >= RESOLVE_MAX_ATTEMPTS {
                continue;
            }
            self.with(|state, _| {
                if let Some(meta) = state.running_mut(id).and_then(|r| r.shell.as_mut()) {
                    meta.resolve_attempts += 1;
                }
            });
            if let Some(pid) = Self::resolve_pid(probes, owner, &row.command, &claimed, false) {
                claimed.insert(pid);
                changed |= self.set_shell_pid(id, pid);
            }
        }
        changed
    }
}

fn read_start_times_blocking(pids: &[u32]) -> HashMap<u32, String> {
    if let Some(marks) = crate::processes::tree::kernel_marks(pids) {
        return marks;
    }
    let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let mut ps = std::process::Command::new("ps");
    ps.args(["-o", "pid=,lstart=", "-p", &list]);
    crate::processes::tree::parse_start_times(&output_within(ps, Duration::from_secs(30)).unwrap_or_default())
}
