//! Who has a file open inside a folder, and stopping them (`worktree-idle-sweep.ts`).

use std::collections::BTreeSet;
use std::time::Duration;

use topics_server_files::exec;

/// `None` when lsof did not answer: never read as "nobody".
fn lsof(args: &[&str]) -> Option<String> {
    let argv: Vec<&str> = ["lsof", "-w"].iter().chain(args).copied().collect();
    let out = exec::run(&argv, exec::Run::default(), Duration::from_secs(120)).ok()?;
    // 1 is also "some names could not be read", the usual answer without root.
    matches!(out.code, Some(0 | 1)).then_some(out.stdout)
}

/// Every open path on the machine. Windows lists none: the gate asks each folder
/// whether it can be moved, right before it goes.
pub fn open_paths_probe() -> Option<Vec<String>> {
    if cfg!(windows) {
        return Some(Vec::new());
    }
    let out = lsof(&["-Fn"]).filter(|out| !out.is_empty())?;
    Some(out.lines().filter_map(|l| l.strip_prefix('n')).filter(|p| p.starts_with('/')).map(str::to_owned).collect())
}

pub fn open_inside(open_paths: &[String], names: &[String]) -> bool {
    open_paths.iter().any(|p| names.iter().any(|dir| p.strip_prefix(dir.as_str()).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))))
}

/// The processes whose current folder is inside, this one and its parent excluded.
pub fn cwd_pids_inside(names: &[String]) -> Option<Vec<u32>> {
    let out = lsof(&["-d", "cwd", "-Fpn"])?;
    let mut pids = BTreeSet::new();
    let mut pid = 0;
    for line in out.lines() {
        if let Some(number) = line.strip_prefix('p') {
            pid = number.parse().unwrap_or(0);
        } else if let Some(path) = line.strip_prefix('n').filter(|p| pid > 0 && p.starts_with('/')) {
            if open_inside(&[path.to_owned()], names) {
                pids.insert(pid);
            }
        }
    }
    #[cfg(unix)]
    pids.remove(&std::os::unix::process::parent_id());
    pids.remove(&std::process::id());
    Some(pids.into_iter().collect())
}

#[cfg(unix)]
fn send(pids: &[u32], signal: i32) {
    for pid in pids.iter().filter_map(|p| i32::try_from(*p).ok()).filter(|p| *p > 1) {
        // SAFETY: a plain system call on one process.
        unsafe { libc::kill(pid, signal) };
    }
}

/// SIGTERM, a grace, then SIGKILL to who is still inside. Answers who was asked.
#[cfg(unix)]
pub fn stop_processes_inside(names: &[String], grace: Duration) -> Vec<u32> {
    let pids = cwd_pids_inside(names).unwrap_or_default();
    if !pids.is_empty() {
        send(&pids, libc::SIGTERM);
        std::thread::sleep(grace);
        let still = cwd_pids_inside(names).unwrap_or_default();
        let left: Vec<u32> = pids.iter().copied().filter(|p| still.contains(p)).collect();
        send(&left, libc::SIGKILL);
    }
    pids
}

/// Without lsof nobody is found, and the probe before a removal refuses it.
#[cfg(not(unix))]
pub fn stop_processes_inside(_names: &[String], _grace: Duration) -> Vec<u32> {
    Vec::new()
}
