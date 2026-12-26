//! `server/services/native-chat-sweep.ts`: removes the checkouts of native
//! chats that are idle, clean and pushed.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use topics_server_core::js::now_ms;

use super::{js_trim, native_chat_lock::NativeChatLocks};
use crate::ports::Checkouts;

pub const NATIVE_CHAT_IDLE_MS: f64 = (12 * 60 * 60_000) as f64;
pub const NATIVE_CHAT_SWEEP_EVERY_MS: f64 = (60 * 60_000) as f64;
pub const NATIVE_CHAT_SWEEP_MAX: usize = 150;

/// The cleanup gate of this road (`cleanup-gate.ts`), wired by the server: it
/// says whether a checkout is saved in full and takes it away itself, to the
/// Trash.
pub trait SweepGate: Send + Sync {
    fn begin(&self);
    /// Why the checkout stays, or `None` when it may go.
    fn unsaved(&self, path: &Path, repo: &Path, branch: Option<&str>) -> Option<String>;
    /// `None` when the folder is gone, else why it stayed.
    fn remove(&self, path: &Path, repo: &Path, branch: Option<&str>) -> Option<String>;
    /// Closes the round with what stayed and why.
    fn report(&self, kept: &[(PathBuf, Cow<'static, str>)]);
}

#[derive(Clone)]
pub struct SweepOptions {
    pub idle_ms: f64,
    pub max_per_run: usize,
    /// `None`: the clock.
    pub now_ms: Option<f64>,
    /// `worktree_gc_mode` is `list`: nothing goes. Asked at every run and again
    /// before each removal; a caller that says nothing gets the harmless answer.
    pub list_only: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
    /// Asked under the lock, right before the removal.
    pub gate: Option<std::sync::Arc<dyn SweepGate>>,
}

impl Default for SweepOptions {
    fn default() -> Self {
        Self { idle_ms: NATIVE_CHAT_IDLE_MS, max_per_run: NATIVE_CHAT_SWEEP_MAX, now_ms: None, list_only: std::sync::Arc::new(|| true), gate: None }
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct SweepReport {
    pub removed: Vec<PathBuf>,
    pub kept: Vec<(PathBuf, Cow<'static, str>)>,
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
    if let Some(gate) = &options.gate {
        gate.begin();
    }
    let mut names: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    for name in names {
        if report.removed.len() >= options.max_per_run {
            break;
        }
        let path = dir.join(&name);
        if live.contains(&name) {
            report.kept.push((path, "live".into()));
            continue;
        }
        let Some(repo) = git.worktree_repo_of(&path) else {
            report.kept.push((path, "not-a-worktree".into()));
            continue;
        };
        if let Some(why) = reason_to_keep(git, &path, since, &repo, &mut refreshed) {
            report.kept.push((path, why.into()));
            continue;
        }
        // The judgement took a while: a turn may have started. Decide again under the lock.
        let outcome: Option<Cow<'static, str>> = locks.with_lock(&name, || {
            if (options.list_only)() {
                return Some("list-only".into());
            }
            let head = git.git(&path, &["symbolic-ref", "--short", "--quiet", "HEAD"]);
            let branch = Some(js_trim(&head.stdout)).filter(|b| head.code == 0 && !b.is_empty());
            if let Some(why) = options.gate.as_ref().and_then(|gate| gate.unsaved(&path, &repo, branch)) {
                return Some(why.into());
            }
            if git.salvage(&path, &repo).is_some() {
                return Some("commits-not-archived".into());
            }
            if locks.last_claim(&name) >= run_start {
                return Some("claimed".into());
            }
            if live_session_keys().iter().any(|k| git.scratch_id(k) == name) {
                return Some("live".into());
            }
            // No --force: git refuses a tree that became dirty meanwhile.
            if let Some(gate) = &options.gate {
                return gate.remove(&path, &repo, branch).map(Cow::Owned);
            }
            let target = path.to_string_lossy();
            (git.git(&repo, &["worktree", "remove", &target]).code != 0).then_some("remove-refused".into())
        });
        match outcome {
            Some(why) => report.kept.push((path, why)),
            None => report.removed.push(path),
        }
    }
    if let Some(gate) = &options.gate {
        gate.report(&report.kept);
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

#[cfg(test)]
mod tests {
    use std::process::Command;
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::ports::GitOut;

    struct Repo(PathBuf);

    fn sh(dir: &Path, args: &[&str]) -> GitOut {
        let out = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@localhost"]).args(args).current_dir(dir).output().expect("git");
        GitOut { code: out.status.code().unwrap_or(-1), stdout: String::from_utf8_lossy(&out.stdout).into_owned() }
    }

    impl Checkouts for Repo {
        fn salvage(&self, _: &Path, _: &Path) -> Option<String> {
            None
        }
        fn git(&self, cwd: &Path, args: &[&str]) -> GitOut {
            sh(cwd, args)
        }
        fn scratch_dir(&self) -> PathBuf {
            self.0.join("chats")
        }
        fn scratch_id(&self, session_key: &str) -> String {
            session_key.into()
        }
        fn worktree_repo_of(&self, _: &Path) -> Option<PathBuf> {
            Some(self.0.join("repo"))
        }
    }

    /// Refuses, or answers for the removal without touching the folder.
    struct Gate(Option<&'static str>, Mutex<Vec<String>>);

    impl SweepGate for Gate {
        fn begin(&self) {
            self.1.lock().expect("lock").push("begin".into());
        }
        fn unsaved(&self, _: &Path, _: &Path, branch: Option<&str>) -> Option<String> {
            self.1.lock().expect("lock").push(format!("unsaved {}", branch.unwrap_or("-")));
            self.0.map(str::to_owned)
        }
        fn remove(&self, _: &Path, _: &Path, _: Option<&str>) -> Option<String> {
            self.1.lock().expect("lock").push("remove".into());
            Some("Cestino: disk".into())
        }
        fn report(&self, kept: &[(PathBuf, Cow<'static, str>)]) {
            self.1.lock().expect("lock").push(format!("report {}", kept.iter().map(|(_, why)| why.as_ref()).collect::<Vec<_>>().join(",")));
        }
    }

    #[test]
    fn the_gate_is_asked_and_it_takes_the_folder_itself_never_git() {
        let base = std::env::temp_dir().join(format!("native-chat-gate-{}", std::process::id()));
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).expect("mkdir");
        std::fs::create_dir_all(base.join("chats")).expect("mkdir");
        sh(&base, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
        sh(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "a").expect("write");
        sh(&repo, &["add", "-A"]);
        sh(&repo, &["commit", "-qm", "a"]);
        sh(&repo, &["remote", "add", "origin", &base.join("origin.git").to_string_lossy()]);
        sh(&repo, &["push", "-q", "origin", "main"]);
        let chat = base.join("chats").join("one");
        sh(&repo, &["worktree", "add", "-q", "-b", "chat", &chat.to_string_lossy()]);

        for (refusal, said) in [
            (Some("commit non pubblicati: 1"), ["begin", "unsaved chat", "report commit non pubblicati: 1"].as_slice()),
            (None, ["begin", "unsaved chat", "remove", "report Cestino: disk"].as_slice()),
        ] {
            let gate = Arc::new(Gate(refusal, Mutex::default()));
            let options = SweepOptions { idle_ms: -60_000.0, list_only: Arc::new(|| false), gate: Some(gate.clone()), ..SweepOptions::default() };
            let report = sweep_native_chat_checkouts(&Repo(base.clone()), &NativeChatLocks::default(), &Vec::new, options);
            assert_eq!(*gate.1.lock().expect("lock"), said);
            assert!(report.removed.is_empty() && chat.join("a.txt").exists(), "{report:?}");
        }
        std::fs::remove_dir_all(&base).expect("clean");
    }
}
