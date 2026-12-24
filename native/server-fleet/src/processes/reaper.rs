//! `services/process-reaper.ts`: gathers the facts, asks `reaper_rules`, signals.

use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use tokio::process::Command;

use super::reaper_rules::{self as rules, Facts, Measured, Settings, Target};
use super::sys::{self, Signal};
use super::{js_space, spawn};
use crate::ports::processes::SwapParser;

/// Every step that touches the machine.
pub trait Deps: Send + Sync {
    fn settings(&self) -> Settings;
    /// Raw `ps -axo pid=,ppid=,uid=,etime=,pcpu=,rss=,command=`.
    fn snapshot(&self) -> impl Future<Output = Option<String>> + Send;
    fn own_pid(&self) -> u32;
    fn own_uid(&self) -> u32;
    fn tracked_pids(&self) -> Vec<u32>;
    fn protected_ports(&self) -> Vec<u16>;
    fn listeners(&self) -> impl Future<Output = Vec<(u32, u16)>> + Send;
    fn cwd_exists(&self, pids: &[u32]) -> impl Future<Output = HashMap<u32, bool>> + Send;
    fn established_tcp(&self, pids: &[u32]) -> impl Future<Output = HashMap<u32, u64>> + Send;
    fn swap_percent(&self) -> impl Future<Output = Option<f64>> + Send;
    /// `false` when the pid was already gone.
    fn kill(&self, pid: u32, signal: Signal) -> bool;
    /// Still the same command: guards the SIGKILL against a recycled pid.
    fn still_same(&self, pid: u32, command: &str) -> impl Future<Output = bool> + Send;
    fn sleep(&self, time: Duration) -> impl Future<Output = ()> + Send;
    fn grace(&self) -> Duration;
    fn log(&self, line: &str);
}

#[derive(Debug, Default, PartialEq)]
pub struct PassResult {
    /// `disabled`, `no-snapshot` or `done`.
    pub status: &'static str,
    pub targets: Vec<Target>,
    pub terminated: Vec<u32>,
    pub forced: Vec<u32>,
}

const PREFIX: &str = "[process-reaper]";

pub struct Reaper<D: Deps> {
    pub deps: D,
    swap_samples: Vec<Option<f64>>,
}

impl<D: Deps> Reaper<D> {
    pub fn new(deps: D) -> Self {
        Self { deps, swap_samples: Vec::new() }
    }

    pub async fn pass(&mut self) -> PassResult {
        let deps = &self.deps;
        let settings = deps.settings();
        if !settings.enabled {
            self.swap_samples.clear();
            return PassResult { status: "disabled", ..Default::default() };
        }
        self.swap_samples.push(deps.swap_percent().await);
        let extra = self.swap_samples.len().saturating_sub(settings.strikes);
        self.swap_samples.drain(..extra);

        let Some(raw) = deps.snapshot().await else {
            deps.log(&format!("{PREFIX} could not read the process list: nothing reaped this pass"));
            return PassResult { status: "no-snapshot", ..Default::default() };
        };
        let facts = Facts {
            rows: rules::parse_ps_rows(&raw),
            own_pid: deps.own_pid(),
            own_uid: deps.own_uid(),
            tracked_pids: deps.tracked_pids(),
            protected_ports: deps.protected_ports(),
            listeners: deps.listeners().await,
            settings,
        };
        let shield = rules::protected_pids(&facts);
        let mut measured = Measured { swap_samples: self.swap_samples.clone(), ..Default::default() };
        let leftovers: Vec<u32> = rules::leftover_candidates(&facts, &shield).iter().map(|r| r.pid).collect();
        if !leftovers.is_empty() {
            measured.cwd_exists = deps.cwd_exists(&leftovers).await;
        }
        if rules::swap_emergency(&self.swap_samples, &facts.settings) {
            let heavy: Vec<u32> = rules::dev_server_candidates(&facts, &shield).iter().map(|r| r.pid).collect();
            if !heavy.is_empty() {
                measured.established_tcp = deps.established_tcp(&heavy).await;
            }
        }

        let targets = rules::plan(&facts, &measured);
        let mode = if facts.settings.dry_run { "dry-run, would kill" } else { "killing" };
        for t in &targets {
            deps.log(&format!("{PREFIX} {mode} pid {} ({}: {}): {}", t.pid, t.reason, t.detail, t.command));
        }
        let mut result = PassResult { status: "done", targets, ..Default::default() };
        if facts.settings.dry_run || result.targets.is_empty() {
            return result;
        }
        for t in &result.targets {
            // The last floor before an irreversible call.
            if t.pid > 1 && t.pid != deps.own_pid() && deps.kill(t.pid, Signal::Term) {
                result.terminated.push(t.pid);
            }
        }
        if !result.terminated.is_empty() {
            deps.sleep(deps.grace()).await;
            for t in &result.targets {
                if result.terminated.contains(&t.pid) && deps.still_same(t.pid, &t.command).await && deps.kill(t.pid, Signal::Kill) {
                    result.forced.push(t.pid);
                    deps.log(&format!("{PREFIX} pid {} ignored SIGTERM, sent SIGKILL", t.pid));
                }
            }
        }
        result
    }
}

struct Answer {
    code: Option<i32>,
    stdout: String,
    stderr: String,
}

impl Answer {
    fn ok(&self) -> bool {
        self.code == Some(0)
    }
}

/// A plain child killed past 5 s, or dropped.
async fn run(argv: &[&str]) -> Option<Answer> {
    let (program, args) = argv.split_first()?;
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null()).kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(5), command.output()).await;
    match output {
        Ok(Ok(out)) => Some(Answer { code: out.status.code(), stdout: spawn::decode(&out.stdout), stderr: spawn::decode(&out.stderr) }),
        Ok(Err(_)) => None,
        Err(_) => Some(Answer { code: None, stdout: String::new(), stderr: String::new() }),
    }
}

/// `lsof -F pn`: `p<pid>` opens a process, `n<path>` names its file.
pub fn parse_lsof_cwd(out: &str) -> Vec<(u32, String)> {
    let mut map: Vec<(u32, String)> = Vec::new();
    let mut pid = None;
    for line in out.split('\n') {
        if let Some(rest) = line.strip_prefix('p') {
            pid = rest.trim_matches(js_space).parse::<u32>().ok();
        } else if let (Some(path), Some(pid)) = (line.strip_prefix('n'), pid) {
            map.retain(|e| e.0 != pid);
            map.push((pid, path.to_string()));
        }
    }
    map
}

/// The facts only the server knows.
pub trait Server: Send + Sync + 'static {
    /// `parseProcessReaperSettings` of the `processReaper` app setting.
    fn settings(&self) -> Settings;
    fn tracked_pids(&self) -> Vec<u32>;
    fn protected_ports(&self) -> Vec<u16>;
    fn listeners(&self) -> impl Future<Output = Vec<(u32, u16)>> + Send;
    fn log(&self, line: &str);
}

/// The real probes. Each answers "unknown" on a failure, and unknown keeps the process.
pub struct System<S: Server, P: SwapParser> {
    pub server: Arc<S>,
    pub swap: P,
}

impl<S: Server, P: SwapParser> Deps for System<S, P> {
    fn settings(&self) -> Settings {
        self.server.settings()
    }

    async fn snapshot(&self) -> Option<String> {
        if cfg!(windows) {
            return None;
        }
        let r = run(&["ps", "-axo", "pid=,ppid=,uid=,etime=,pcpu=,rss=,command="]).await?;
        (r.ok() && !r.stdout.trim_matches(js_space).is_empty()).then_some(r.stdout)
    }

    fn own_pid(&self) -> u32 {
        std::process::id()
    }

    fn own_uid(&self) -> u32 {
        #[cfg(unix)]
        // SAFETY: getuid(2) cannot fail.
        return unsafe { libc::getuid() };
        #[cfg(not(unix))]
        u32::MAX
    }

    fn tracked_pids(&self) -> Vec<u32> {
        self.server.tracked_pids()
    }

    fn protected_ports(&self) -> Vec<u16> {
        self.server.protected_ports()
    }

    async fn listeners(&self) -> Vec<(u32, u16)> {
        self.server.listeners().await
    }

    async fn cwd_exists(&self, pids: &[u32]) -> HashMap<u32, bool> {
        let mut out = HashMap::new();
        if cfg!(target_os = "linux") {
            for pid in pids {
                // Not readable is unknown.
                if let Ok(target) = std::fs::read_link(format!("/proc/{pid}/cwd")) {
                    out.insert(*pid, !target.to_string_lossy().ends_with(" (deleted)") && target.exists());
                }
            }
            return out;
        }
        let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        if let Some(r) = run(&["/usr/sbin/lsof", "-a", "-d", "cwd", "-F", "pn", "-p", &list]).await {
            for (pid, path) in parse_lsof_cwd(&r.stdout) {
                if path.starts_with('/') {
                    out.insert(pid, Path::new(&path).exists());
                }
            }
        }
        out
    }

    async fn established_tcp(&self, pids: &[u32]) -> HashMap<u32, u64> {
        let mut out = HashMap::new();
        if cfg!(target_os = "linux") {
            let Some(r) = run(&["ss", "-Htnp", "state", "established"]).await.filter(Answer::ok) else { return out };
            out.extend(pids.iter().map(|p| (*p, 0)));
            for found in r.stdout.split("pid=").skip(1) {
                let digits: String = found.chars().take_while(char::is_ascii_digit).collect();
                if let Some(count) = digits.parse().ok().and_then(|p: u32| out.get_mut(&p)) {
                    *count += 1;
                }
            }
            return out;
        }
        let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        let Some(r) = run(&["/usr/sbin/lsof", "-a", "-nP", "-iTCP", "-sTCP:ESTABLISHED", "-F", "pf", "-p", &list]).await else { return out };
        // lsof exits 1 both for no match and for an error: only a silent 1 is zero.
        if !r.ok() && !(r.code == Some(1) && r.stdout.trim_matches(js_space).is_empty() && r.stderr.trim_matches(js_space).is_empty()) {
            return out;
        }
        out.extend(pids.iter().map(|p| (*p, 0)));
        let mut pid = None;
        for line in r.stdout.split('\n') {
            if let Some(rest) = line.strip_prefix('p') {
                pid = rest.parse::<u32>().ok();
            } else if line.starts_with('f') {
                if let Some(count) = pid.and_then(|p| out.get_mut(&p)) {
                    *count += 1;
                }
            }
        }
        out
    }

    async fn swap_percent(&self) -> Option<f64> {
        let percent = |used: f64, total: f64| if total > 0.0 { used / total * 100.0 } else { 0.0 };
        if cfg!(target_os = "linux") {
            let text = std::fs::read_to_string("/proc/meminfo").ok()?;
            let field = |name: &str| text.lines().find_map(|l| l.strip_prefix(name)?.split_ascii_whitespace().next()?.parse::<f64>().ok());
            let (total, free) = (field("SwapTotal:")?, field("SwapFree:")?);
            return Some(percent(total - free, total));
        }
        if !cfg!(target_os = "macos") {
            return None;
        }
        let r = run(&["/usr/sbin/sysctl", "-n", "vm.swapusage"]).await.filter(Answer::ok)?;
        Some(percent(self.swap.swap_used_mb(&r.stdout)?, self.swap.swap_total_mb(&r.stdout)?))
    }

    fn kill(&self, pid: u32, signal: Signal) -> bool {
        sys::signal(i64::from(pid), signal)
    }

    async fn still_same(&self, pid: u32, command: &str) -> bool {
        let pid = pid.to_string();
        run(&["ps", "-o", "command=", "-p", &pid]).await.is_some_and(|r| r.ok() && r.stdout.trim_matches(js_space) == command.trim_matches(js_space))
    }

    async fn sleep(&self, time: Duration) {
        tokio::time::sleep(time).await;
    }

    fn grace(&self) -> Duration {
        GRACE
    }

    fn log(&self, line: &str) {
        self.server.log(line);
    }
}

const EVERY: Duration = Duration::from_secs(5 * 60);
const GRACE: Duration = Duration::from_secs(10);

/// `startProcessReaper`: the periodic pass. `None` on Windows. Abort the task to stop it.
pub fn start_process_reaper<S: Server, P: SwapParser + 'static>(server: Arc<S>, swap: P) -> Option<tokio::task::JoinHandle<()>> {
    if cfg!(windows) {
        return None;
    }
    let mut reaper = Reaper::new(System { server, swap });
    Some(tokio::spawn(async move {
        let mut every = tokio::time::interval_at(tokio::time::Instant::now() + EVERY, EVERY);
        // A pass still running is not doubled.
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            every.tick().await;
            reaper.pass().await;
        }
    }))
}
