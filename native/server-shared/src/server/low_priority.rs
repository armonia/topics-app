//! `server/lib/low-priority.ts`: what Topics runs for an agent never outranks
//! the person at the keyboard. Every call is best-effort.

use std::collections::HashSet;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::server::data_dir::node_join;

pub const AGENT_NICE: i32 = 15;

const NICE_BIN: &str = "/usr/bin/nice";
const RENICE_BIN: &str = "/usr/bin/renice";
const TASKPOLICY_BIN: &str = "/usr/sbin/taskpolicy";
const PGREP_BIN: &str = "/usr/bin/pgrep";

/// Which knobs this machine has.
#[derive(Clone, Copy, Debug, Default, serde::Deserialize)]
pub struct PriorityKnobs {
    pub nice: bool,
    pub taskpolicy: bool,
}

/// `process.platform` of this machine.
pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

pub fn knobs() -> PriorityKnobs {
    static PROBED: std::sync::OnceLock<PriorityKnobs> = std::sync::OnceLock::new();
    *PROBED.get_or_init(|| PriorityKnobs { nice: Path::new(NICE_BIN).exists(), taskpolicy: Path::new(TASKPOLICY_BIN).exists() })
}

fn owned(args: &[&str]) -> Vec<String> {
    args.iter().map(|a| a.to_string()).collect()
}

/// Argv that runs `argv` at agent priority on this platform.
pub fn low_priority_argv(argv: &[String], platform: &str, have: PriorityKnobs) -> Vec<String> {
    let mut out = argv.to_vec();
    if platform == "win32" {
        return out;
    }
    if have.nice {
        out.splice(0..0, owned(&[NICE_BIN, "-n", &AGENT_NICE.to_string()]));
    }
    if platform == "darwin" && have.taskpolicy {
        out.splice(0..0, owned(&[TASKPOLICY_BIN, "-c", "utility"]));
    }
    out
}

fn spawn_knob(cmd: &str, args: &[String]) {
    let child = Command::new(cmd).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    // A missing binary: the work goes on at normal priority.
    if let Ok(mut child) = child {
        std::thread::spawn(move || child.wait());
    }
}

/// Demote a live process, and whatever it forks from now on.
pub fn lower_priority(pid: i64, platform: &str, have: PriorityKnobs) {
    if pid <= 0 || platform == "win32" {
        return;
    }
    if Path::new(RENICE_BIN).exists() {
        spawn_knob(RENICE_BIN, &owned(&["-n", &AGENT_NICE.to_string(), "-p", &pid.to_string()]));
    }
    if platform == "darwin" && have.taskpolicy {
        spawn_knob(TASKPOLICY_BIN, &owned(&["-c", "utility", "-p", &pid.to_string()]));
    }
}

/// The background toggle, run through `run`.
pub fn set_background_with(pid: i64, on: bool, platform: &str, have: PriorityKnobs, run: &mut dyn FnMut(&str, &[String])) {
    if pid <= 0 || platform == "win32" {
        return;
    }
    if platform == "darwin" {
        if have.taskpolicy {
            run(TASKPOLICY_BIN, &owned(&[if on { "-b" } else { "-B" }, "-p", &pid.to_string()]));
        }
        return;
    }
    // Elsewhere demotion only.
    if on && Path::new(RENICE_BIN).exists() {
        run(RENICE_BIN, &owned(&["-n", &AGENT_NICE.to_string(), "-p", &pid.to_string()]));
    }
}

pub fn set_background(pid: i64, on: bool) {
    set_background_with(pid, on, platform(), knobs(), &mut spawn_knob);
}

/// The direct children of `pid`; empty on any failure.
pub fn pgrep_children(pid: i64) -> Vec<i64> {
    let child = Command::new(PGREP_BIN).args(["-P", &pid.to_string()]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn();
    let Ok(mut child) = child else { return Vec::new() };
    let deadline = Instant::now() + Duration::from_secs(3);
    while matches!(child.try_wait(), Ok(None)) {
        if Instant::now() >= deadline {
            let _ = child.kill();
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let mut out = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        let _ = stdout.read_to_string(&mut out);
    }
    let _ = child.wait();
    out.split('\n').filter_map(|l| l.trim().parse::<i64>().ok()).filter(|n| *n > 0).collect()
}

/// The toggle on a pid and on every descendant alive now; the pids touched.
pub fn set_background_tree_with(pid: i64, on: bool, list_children: &dyn Fn(i64) -> Vec<i64>, apply: &mut dyn FnMut(i64, bool)) -> Vec<i64> {
    if pid <= 0 {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut order = Vec::new();
    let mut queue = std::collections::VecDeque::from([pid]);
    while let Some(current) = queue.pop_front() {
        if !seen.insert(current) {
            continue;
        }
        order.push(current);
        apply(current, on);
        queue.extend(list_children(current));
    }
    order
}

pub fn set_background_tree(pid: i64, on: bool) -> Vec<i64> {
    set_background_tree_with(pid, on, &pgrep_children, &mut set_background)
}

/// One live browser context.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BrowserContextOwner {
    pub context_id: String,
    pub session_key: Option<String>,
    pub workspace: Option<String>,
    pub watchers: Option<f64>,
}

/// May the shared Chromium go to the background now? One person is enough to
/// say no.
pub fn browser_should_be_background(
    owners: &[BrowserContextOwner],
    is_dispatched: impl Fn(&str) -> bool,
    is_agent_cwd: impl Fn(&str) -> bool,
) -> bool {
    owners.iter().all(|owner| {
        if owner.watchers.unwrap_or(0.0) > 0.0 {
            return false;
        }
        owner.session_key.as_deref().is_some_and(|k| !k.is_empty() && is_dispatched(k))
            || owner.workspace.as_deref().is_some_and(|w| !w.is_empty() && is_agent_cwd(w))
    })
}

/// Is this PTY an agent's, not the owner's own terminal?
pub fn is_agent_workspace(cwd: &str, parent_session_key: Option<&str>, home: &str) -> bool {
    if parent_session_key.is_some_and(|k| !k.is_empty()) {
        return true;
    }
    let sep = std::path::MAIN_SEPARATOR;
    let norm = if cwd.ends_with(sep) { cwd.to_string() } else { format!("{cwd}{sep}") };
    let dispatcher_root = format!("{}{sep}", node_join(&[home, ".topics", "worktrees"]));
    norm.starts_with(&dispatcher_root) || norm.contains(&format!("{sep}.claude{sep}worktrees{sep}"))
}
