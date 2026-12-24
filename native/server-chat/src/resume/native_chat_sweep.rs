//! `server/services/native-chat-sweep.ts`: removes the checkouts of native
//! chats that are idle, clean and pushed.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use topics_server_core::js::now_ms;

use super::{js_trim, native_chat_lock::NativeChatLocks};
use crate::ports::Checkouts;

pub const NATIVE_CHAT_IDLE_MS: f64 = (12 * 60 * 60_000) as f64;
pub const NATIVE_CHAT_SWEEP_EVERY_MS: f64 = (60 * 60_000) as f64;
pub const NATIVE_CHAT_SWEEP_MAX: usize = 150;

#[derive(Clone)]
pub struct SweepOptions {
    pub idle_ms: f64,
    pub max_per_run: usize,
    /// `None`: the clock.
    pub now_ms: Option<f64>,
    /// `worktree_gc_mode` is `list`: nothing goes. Asked at every run and again
    /// before each removal; a caller that says nothing gets the harmless answer.
    pub list_only: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
}

impl Default for SweepOptions {
    fn default() -> Self {
        Self { idle_ms: NATIVE_CHAT_IDLE_MS, max_per_run: NATIVE_CHAT_SWEEP_MAX, now_ms: None, list_only: std::sync::Arc::new(|| true) }
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct SweepReport {
    pub removed: Vec<PathBuf>,
    pub kept: Vec<(PathBuf, &'static str)>,
}

/// Some file outside `.git`/`node_modules` changed after `since`.
fn changed_since(dir: &Path, since: f64) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if entry.file_type().is_ok_and(|t| t.is_dir()) && (name == ".git" || name == "node_modules") {
            continue;
        }
        let path = entry.path();
        // Gone meanwhile: nothing to judge.
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        let modified = meta.modified().ok().and_then(|m| m.duration_since(UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_secs_f64() * 1000.0);
        if modified > since || (meta.is_dir() && changed_since(&path, since)) {
            return true;
        }
    }
    false
}

/// `(^|\/)node_modules\/?$`
fn is_node_modules(path: &str) -> bool {
    let path = path.strip_suffix('/').unwrap_or(path);
    path == "node_modules" || path.ends_with("/node_modules")
}

/// Why the checkout must stay, or `None` when it can go. `refreshed` keeps the
/// one fetch per repository of a run.
pub fn reason_to_keep(git: &dyn Checkouts, path: &Path, since: f64, repo: &Path, refreshed: &mut HashMap<PathBuf, bool>) -> Option<&'static str> {
    if changed_since(path, since) {
        return Some("recent");
    }
    let status = git.git(path, &["status", "--porcelain", "--ignored"]);
    if status.code != 0 {
        return Some("status-failed");
    }
    let dirty = status.stdout.split('\n').any(|line| {
        !js_trim(line).is_empty() && !is_node_modules(js_trim(&line.chars().skip(3).collect::<String>()))
    });
    if dirty {
        return Some("dirty");
    }
    if !*refreshed.entry(repo.to_path_buf()).or_insert_with(|| git.git(repo, &["fetch", "--prune", "--quiet", "origin"]).code == 0) {
        return Some("fetch-failed");
    }
    let contains = git.git(path, &["branch", "-r", "--contains", "HEAD"]);
    if contains.code != 0 || js_trim(&contains.stdout).is_empty() {
        return Some("not-on-remote");
    }
    None
}

pub fn sweep_native_chat_checkouts(git: &dyn Checkouts, locks: &NativeChatLocks, live_session_keys: &dyn Fn() -> Vec<String>, options: SweepOptions) -> SweepReport {
    let run_start = now_ms() as f64;
    let since = options.now_ms.unwrap_or(run_start) - options.idle_ms;
    let dir = git.scratch_dir();
    let live: HashSet<String> = live_session_keys().iter().map(|k| git.scratch_id(k)).collect();
    let mut report = SweepReport::default();
    let mut refreshed = HashMap::new();
    let Ok(entries) = std::fs::read_dir(&dir) else { return report };
    let mut names: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    for name in names {
        if report.removed.len() >= options.max_per_run {
            break;
        }
        let path = dir.join(&name);
        if live.contains(&name) {
            report.kept.push((path, "live"));
            continue;
        }
        let Some(repo) = git.worktree_repo_of(&path) else {
            report.kept.push((path, "not-a-worktree"));
            continue;
        };
        if let Some(why) = reason_to_keep(git, &path, since, &repo, &mut refreshed) {
            report.kept.push((path, why));
            continue;
        }
        // The judgement took a while: a turn may have started. Decide again under the lock.
        let outcome = locks.with_lock(&name, || {
            if (options.list_only)() {
                return Some("list-only");
            }
            if git.salvage(&path, &repo).is_some() {
                return Some("commits-not-archived");
            }
            if locks.last_claim(&name) >= run_start {
                return Some("claimed");
            }
            if live_session_keys().iter().any(|k| git.scratch_id(k) == name) {
                return Some("live");
            }
            // No --force: git refuses a tree that became dirty meanwhile.
            let target = path.to_string_lossy();
            (git.git(&repo, &["worktree", "remove", &target]).code != 0).then_some("remove-refused")
        });
        match outcome {
            Some(why) => report.kept.push((path, why)),
            None => report.removed.push(path),
        }
    }
    report
}

/// The sweep as a timer calls it: at most once per `every_ms`, one run at a time.
pub struct NativeChatSweeper {
    every_ms: f64,
    last: std::sync::Mutex<f64>,
}

impl NativeChatSweeper {
    pub fn new(every_ms: f64) -> Self {
        Self { every_ms, last: std::sync::Mutex::new(f64::NEG_INFINITY) }
    }

    /// `None` when it is not yet time, or a run is going.
    pub fn maybe_sweep(&self, git: &dyn Checkouts, locks: &NativeChatLocks, live: &dyn Fn() -> Vec<String>, options: SweepOptions) -> Option<SweepReport> {
        // Before the clock: the first round after the switch goes to `remove` does not wait an hour.
        if (options.list_only)() {
            return None;
        }
        let now = options.now_ms.unwrap_or_else(|| now_ms() as f64);
        // Held for the whole run: a second caller finds it taken.
        let mut last = self.last.try_lock().ok()?;
        if now - *last < self.every_ms {
            return None;
        }
        *last = now;
        let report = sweep_native_chat_checkouts(git, locks, live, options);
        if !report.removed.is_empty() {
            eprintln!("[native-chat-sweep] removed {} idle checkout(s)", report.removed.len());
        }
        Some(report)
    }
}
