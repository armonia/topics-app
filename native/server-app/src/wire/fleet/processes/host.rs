//! The real services behind the ports of the command registry, and the probes
//! of its shells and server detector. Every method here may block: the registry
//! is only ever called off the async threads.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde_json::Value;
use tokio::runtime::Handle;
use topics_server_core::{dirs, js, Ctx};
use topics_server_fleet::api::commands::*;
use topics_server_fleet::api::processes as machine;
use topics_server_fleet::ports::commands::{ExitWake, Host, LogBuffer, StdoutTarget, Tail, WakeRequest};
use topics_server_metering::machine::job_quota::JobQuota;
use topics_server_system_around::api::ListenAddress;
use topics_server_system_around::housekeeping::{log_buffer, state};
use topics_server_system_around::processes::{command_runs, command_work, ports::FramePort};

use super::password;
use super::wake::ExitWakes;
use crate::App;

/// Frames for every window.
pub(super) struct Frames<'a>(pub &'a Ctx);

impl FramePort for Frames<'_> {
    fn broadcast(&self, frame: Value) {
        self.0.events.publish(frame);
    }
}

/// Runs a future to its end from a thread that may or may not be the runtime's.
pub(super) fn block<T: Send>(handle: &Handle, work: impl Future<Output = T> + Send) -> Option<T> {
    topics_server_core::off_the_loop(|| std::thread::scope(|scope| scope.spawn(|| handle.block_on(work)).join().ok()))
}

pub(super) struct WireHost {
    pub ctx: Ctx,
    pub handle: Handle,
    /// The addresses of each server row, as the watcher last saw them. A copy,
    /// so that a reader never waits for a probe.
    pub listen: Mutex<HashMap<String, Vec<ListenAddress>>>,
    /// Rows the watcher has to forget.
    pub forgotten: Mutex<Vec<String>>,
    pub kick: tokio::sync::Notify,
    pub runs: Mutex<command_runs::CommandRuns>,
    pub asks: password::Asks,
    quota_said: AtomicBool,
    pub wakes: ExitWakes,
    app: Weak<App>,
}

pub(super) fn guard<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

fn env_var(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

impl WireHost {
    pub fn new(app: &Arc<App>) -> Self {
        WireHost {
            ctx: app.ctx.clone(),
            wakes: ExitWakes::new(app),
            app: Arc::downgrade(app),
            handle: Handle::current(),
            listen: Mutex::default(),
            forgotten: Mutex::default(),
            kick: tokio::sync::Notify::new(),
            runs: Mutex::default(),
            asks: password::Asks::default(),
            quota_said: AtomicBool::new(false),
        }
    }

    fn text_of(&self, sql: &'static str, arg: &str) -> Option<String> {
        self.ctx.db.read_blocking(|db| db.query_row(sql, [arg], |r| r.get::<_, Option<String>>(0))).ok().flatten()
    }
}

fn to_buffer(buffer: &mut LogBuffer) -> log_buffer::LogBuffer {
    log_buffer::LogBuffer {
        output: std::mem::take(&mut buffer.output),
        output_bytes: buffer.output_bytes as usize,
        dropped_lines: buffer.dropped_lines as usize,
        pending_line: std::mem::take(&mut buffer.pending_line),
    }
}

fn from_buffer(buffer: &mut LogBuffer, done: log_buffer::LogBuffer) {
    buffer.output = done.output;
    buffer.output_bytes = done.output_bytes as u64;
    buffer.dropped_lines = done.dropped_lines as u64;
    buffer.pending_line = done.pending_line;
}

impl Host for WireHost {
    fn write_file_atomic(&self, path: &Path, data: &str) -> io::Result<()> {
        topics_server_shared::server::atomic_write::write_file_atomic(path, data.as_bytes(), None)
    }

    fn read_json_state_file(&self, path: &Path, label: &str) -> Option<Value> {
        state::read_json_state_file(path, label, js::now_ms())
    }

    fn append_to_log_buffer(&self, buffer: &mut LogBuffer, text: &str, max_bytes: u64, whole: bool) {
        let mut lines = to_buffer(buffer);
        log_buffer::append(&mut lines, text, max_bytes as usize, whole);
        from_buffer(buffer, lines);
    }

    fn flush_log_buffer(&self, buffer: &mut LogBuffer) {
        let mut lines = to_buffer(buffer);
        log_buffer::flush(&mut lines);
        from_buffer(buffer, lines);
    }

    fn open_tail(&self, path: &Path, offset: u64) -> Box<dyn Tail> {
        Box::new(FileTail::open(path, offset))
    }

    fn read_file_end(&self, path: &Path, max: u64) -> Option<(String, u64)> {
        read_file_end(path, max)
    }

    fn strip_ansi(&self, line: &str) -> String {
        strip_ansi(line)
    }

    fn is_pid_alive(&self, pid: u32) -> bool {
        machine::is_pid_alive(pid)
    }

    fn watch_exit(&self, pid: u32, gone: Box<dyn FnOnce() + Send>) {
        std::thread::Builder::new().name("process-end".into()).spawn(move || {
            while machine::is_pid_alive(pid) {
                std::thread::sleep(Duration::from_secs(1));
            }
            gone();
        }).expect("a thread starts");
    }

    fn kill_process_tree(&self, pid: u32, grace_ms: u64, group: bool) {
        self.handle.spawn(async move { machine::kill_process_tree(pid, Duration::from_millis(grace_ms), group).await });
    }

    fn descendant_pids(&self, pid: u32) -> HashSet<u32> {
        block(&self.handle, machine::descendant_pids(pid, false)).unwrap_or_else(|| HashSet::from([pid]))
    }

    fn listening_ports(&self) -> Vec<(u16, u32)> {
        listening_ports(PORT_CACHE_TTL).into_iter().map(|p| (p.port, p.pid)).collect()
    }

    fn is_watched_by_session(&self, process_id: &str, session_key: &str) -> bool {
        machine::is_watched_by_session(process_id, session_key)
    }

    fn wake_owed_at_exit(&self, exit: ExitWake<'_>) -> bool {
        machine::wake_owed_at_exit(exit.wake, exit.topic_id, exit.stopped, exit.watched_by_session)
    }

    fn wake_tail_lines(&self) -> usize {
        machine::WAKE_TAIL_LINES
    }

    fn request_exit_wake(&self, request: WakeRequest) {
        self.wakes.request(request);
    }

    fn wake_delivered(&self, session_key: &str, process_id: &str) -> bool {
        self.wakes.delivered(session_key, process_id)
    }

    fn command_env(&self, extra: Vec<(String, String)>) -> HashMap<String, String> {
        let base = topics_server_agents_around::machine::agent_env::agent_base_env(&env_var);
        augment_env(base.into_iter().filter_map(|(k, v)| Some((k, v.as_str()?.to_string()))), extra)
    }

    fn apply_job_quota(&self, session_key: &str, env: &mut HashMap<String, String>) {
        let Some(quota) = self.app.upgrade().and_then(|app| app.services.find::<JobQuota>()) else {
            let card = self.text_of("SELECT t.id FROM tasks t JOIN topics p ON p.id = t.assigned_topic_id WHERE p.session_key = ?", session_key);
            if card.is_some() && !self.quota_said.swap(true, Ordering::Relaxed) {
                eprintln!("[processes] not wired: server-metering::JobQuota; a card's command runs without its core quota");
            }
            return;
        };
        let mut pairs: Vec<(String, String)> = env.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let path = env_var("PATH").unwrap_or_default();
        match self.ctx.db.read_blocking(|db| Ok(quota.apply(db, session_key, &mut pairs, &path))) {
            Ok(Some(_)) => env.extend(pairs),
            // Not a card's chat: the environment stays as it was.
            Ok(None) => {}
            Err(error) => eprintln!("[processes] the core quota of {session_key} was not read: {error}"),
        }
    }

    fn replaceable_parent_session(&self, session_key: &str) -> Option<String> {
        self.text_of("SELECT parent_session_key FROM subagents WHERE session_key = ? AND (adopted_at IS NULL OR adopted_at = '')", session_key)
    }

    fn command_label(&self, command: &str, description: Option<&str>) -> String {
        command_work::command_label(command, description.map(Value::from).as_ref())
    }

    fn stdout_target_of(&self, command: &str, cwd: &str) -> Option<StdoutTarget> {
        use topics_server_system_around::processes::command_redirect::{stdout_target_of, StdoutTarget as Found};
        stdout_target_of(command, cwd, &dirs::home().to_string_lossy()).map(|target| match target {
            Found::File { path, append } => StdoutTarget::File { path, append },
            Found::Unresolved { target, reason } => StdoutTarget::Unresolved { target, reason: reason.to_string() },
        })
    }

    fn command_max_minutes(&self) -> u64 {
        const DEFAULT: u64 = 10;
        let set = self
            .ctx
            .db
            .read_blocking(|db| db.query_row("SELECT command_max_minutes FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<f64>>(0)))
            .ok()
            .flatten();
        set.filter(|n| n.is_finite() && *n >= 0.0).map_or(DEFAULT, |n| (n.floor() as u64).min(24 * 60))
    }

    fn topic_id_of_subject(&self, subject: &str) -> Option<String> {
        topics_server_attention::api::topic_id_of_subject(subject).map(str::to_string)
    }

    fn is_topics_spawned(&self, source: Option<&str>) -> bool {
        command_work::is_topics_spawned(source)
    }

    fn job_group_is_dead(&self, group: Option<&CommandProcessGroup>) -> bool {
        let Some(group) = group else { return true };
        if !process_group_alive(group.pgid) {
            return true;
        }
        // A leader that is gone while a member lives: the command is not over.
        read_process_group_identity(group.leader_pid)
            .is_some_and(|now| now.pgid != group.pgid || now.pid != group.leader_pid || now.start_time != group.leader_start_time)
    }

    fn close_registry_run(&self, row: &ScriptProcess) {
        let refused = password::finished(&self.asks, &row.process_id, row.exit_code);
        let row = command_runs::RegistryRow {
            cancelled: refused.is_some(),
            process_id: row.process_id.clone(),
            stopped: row.cmd.as_ref().is_some_and(|c| c.is_stopped()),
            exit_code: refused.unwrap_or(row.exit_code),
            completed_at: row.completed_at.clone(),
            output: row.output.clone(),
            dropped_lines: Some(row.dropped_lines as i64),
        };
        let ctx = self.ctx.clone();
        let mut runs = std::mem::take(&mut *guard(&self.runs));
        let done = block(&self.handle, self.ctx.db.write(move |db| {
            runs.close_registry_run(db, &Frames(&ctx), &row, js::now_ms());
            Ok(runs)
        }));
        match done {
            Some(Ok(runs)) => *guard(&self.runs) = runs,
            other => eprintln!("[command-runs] closing a run failed: {:?}", other.map(|r| r.map(drop))),
        }
    }

    fn note_run_alive(&self, process_id: &str) {
        let id = process_id.to_string();
        let mut runs = std::mem::take(&mut *guard(&self.runs));
        let done = block(&self.handle, self.ctx.db.write(move |db| {
            runs.note_run_alive(db, &id, js::now_ms());
            Ok(runs)
        }));
        if let Some(Ok(runs)) = done {
            *guard(&self.runs) = runs;
        }
    }

    fn listen_of(&self, process_id: &str) -> Option<Vec<Value>> {
        guard(&self.listen).get(process_id).map(|list| list.iter().filter_map(|a| serde_json::to_value(a).ok()).collect())
    }

    fn forget_service(&self, process_id: &str) {
        guard(&self.listen).remove(process_id);
        guard(&self.forgotten).push(process_id.to_string());
    }

    fn kick_services(&self) {
        self.kick.notify_one();
    }

    fn push_background_changed(&self, session_key: &str, topic_id: Option<&str>) {
        command_work::push_background_changed(&Frames(&self.ctx), topic_id, session_key, None);
        // A shell that just opened a port is a server from here on: the work its
        // chat waits for is written again without it. Off this thread, it reads
        // the state this call may come from.
        if let Some(app) = self.app.upgrade() {
            let session_key = session_key.to_owned();
            self.handle.spawn_blocking(move || crate::wire::agents_around::sync_waits(&app, &session_key));
        }
    }

    fn publish(&self, frame: Value) {
        self.ctx.events.publish(frame);
    }
}

/// The machine as the shells and the detector read it.
pub(super) struct Probes {
    pub handle: Handle,
}

fn ps_output(args: &[&str]) -> String {
    std::process::Command::new("ps").args(args).output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default()
}

impl ShellProbes for Probes {
    fn cli_pid(&self, session_key: &str) -> Option<u32> {
        topics_server_providers::core::procs::list_session_cli_pids().get(session_key).copied()
    }

    fn descendants(&self, pid: u32, fresh: bool) -> HashSet<u32> {
        block(&self.handle, machine::descendant_pids(pid, fresh)).unwrap_or_default()
    }

    fn start_times(&self, pids: &[u32]) -> HashMap<u32, String> {
        block(&self.handle, machine::pid_start_times(pids)).unwrap_or_default()
    }

    fn commands_of(&self, pids: &[u32]) -> Vec<(u32, String)> {
        read_commands(pids)
    }
}

impl DetectionProbes for Probes {
    fn listening(&self) -> Vec<Listener> {
        listening_ports(PORT_CACHE_TTL).into_iter().map(|p| Listener { port: p.port, pid: p.pid, command: p.command }).collect()
    }

    fn cwds(&self, pids: &[u32]) -> HashMap<u32, String> {
        if pids.is_empty() {
            return HashMap::new();
        }
        let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        let lsof = if PathBuf::from("/usr/sbin/lsof").exists() { "/usr/sbin/lsof" } else { "lsof" };
        let out = std::process::Command::new(lsof).args(["-a", "-d", "cwd", "-Fpn", "-p", &list]).output();
        let mut found = HashMap::new();
        let mut pid = None;
        // A failed probe: the callers read a missing cwd as unknown.
        for line in out.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default().lines() {
            if let Some(rest) = line.strip_prefix('p') {
                pid = rest.parse::<u32>().ok();
            } else if let (Some(path), Some(pid)) = (line.strip_prefix('n'), pid) {
                found.insert(pid, path.to_string());
            }
        }
        found
    }

    fn descendants(&self, pid: u32) -> HashSet<u32> {
        ShellProbes::descendants(self, pid, false)
    }

    fn command_of(&self, pid: u32) -> String {
        ps_output(&["-o", "command=", "-p", &pid.to_string()]).trim().lines().next().unwrap_or_default().to_string()
    }
}

