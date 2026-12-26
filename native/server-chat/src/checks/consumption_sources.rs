//! `server/lib/consumption-sources.ts`: small readings the consumption tree needs
//! about work that has no chat process to name it: the project a detached
//! process runs in, the services the system keeps running, and the cards in line
//! for another machine.

use std::collections::HashSet;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde_json::Value;

#[derive(Debug, Clone)]
pub struct ProjectFolder {
    pub name: String,
    pub path: String,
}

fn inside(dir: &str, root: &str) -> bool {
    dir == root || dir.strip_prefix(root).is_some_and(|rest| rest.starts_with(std::path::MAIN_SEPARATOR))
}

/// The project a working directory belongs to: its folder, or one of the
/// worktrees kept for it (`<worktrees root>/<repo folder>/<name>`). The deepest
/// folder wins, so a project nested in another keeps its own processes.
pub fn project_of_folder(dir: &str, projects: &[ProjectFolder], worktrees_root: &str) -> Option<String> {
    let mut best: Option<(&str, usize)> = None;
    for p in projects {
        let path = p.path.trim_end_matches(['\\', '/']);
        if path.is_empty() {
            continue;
        }
        let base = std::path::Path::new(path).file_name().unwrap_or_default();
        let worktrees = std::path::Path::new(worktrees_root).join(base).to_string_lossy().into_owned();
        for root in [path, worktrees.as_str()] {
            if inside(dir, root) && best.is_none_or(|(_, length)| root.len() > length) {
                best = Some((&p.name, root.len()));
            }
        }
    }
    best.map(|(name, _)| name.to_string())
}

/// The cards of the queue (JSON tasks) that wait for a machine which is not this one.
pub fn node_waiters<'a>(cards: &'a [Value], here: Option<&str>) -> Vec<&'a Value> {
    cards
        .iter()
        .filter(|c| {
            let parented = c["parentTaskId"].as_str().is_some_and(|p| !p.is_empty());
            if c["status"] != "todo" || parented {
                return false;
            }
            match c["queueReason"]["kind"].as_str() {
                Some("node_waking" | "node_unreachable") => true,
                Some("slot") => c["machineId"].as_str().is_some_and(|m| !m.is_empty() && Some(m) != here),
                _ => false,
            }
        })
        .collect()
}

/// Services come and go rarely: one listing per this long, not one per reading.
const SUPERVISED_TTL: Duration = Duration::from_secs(30);

type Listing = Box<dyn Fn(&[&str]) -> String + Send + Sync>;

/// The pids the system's service manager started and keeps alive. They look like
/// work left behind (parent gone, a folder inside a project) and are not. The pid
/// is the first column of `launchctl list`, or a whole `systemctl` line.
pub struct SupervisedPids {
    platform: &'static str,
    run: Listing,
    cached: Mutex<Option<(Instant, HashSet<i64>)>>,
}

impl SupervisedPids {
    /// `platform` as `std::env::consts::OS`; `run` answers a listing command's output.
    pub fn new(platform: &'static str, run: impl Fn(&[&str]) -> String + Send + Sync + 'static) -> Self {
        Self { platform, run: Box::new(run), cached: Mutex::new(None) }
    }

    pub fn read(&self) -> HashSet<i64> {
        let mut cached = self.cached.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((_, pids)) = cached.as_ref().filter(|(at, _)| at.elapsed() <= SUPERVISED_TTL) {
            return pids.clone();
        }
        let listings: &[&[&str]] = match self.platform {
            "macos" => &[&["launchctl", "list"]],
            "linux" => &[
                &["systemctl", "--system", "show", "--property=MainPID", "--value", "*.service"],
                &["systemctl", "--user", "show", "--property=MainPID", "--value", "*.service"],
            ],
            _ => &[],
        };
        let pids: HashSet<i64> = listings
            .iter()
            .flat_map(|cmd| (self.run)(cmd).lines().filter_map(|l| l.split('\t').next()?.trim().parse::<i64>().ok()).collect::<Vec<_>>())
            .filter(|pid| *pid > 1)
            .collect();
        *cached = Some((Instant::now(), pids.clone()));
        pids
    }
}
