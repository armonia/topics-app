//! `server/git-watcher.ts`, and the door to the watcher of the project tree
//! (`server/file-watcher.ts`, ported by another crate), for the server that runs
//! without Bun. A front never builds one: Bun watches.

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::{Duration, Instant};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::{json, Value};

use crate::{git, invalidate_file_tree, paths, Watch};

const DEBOUNCE: Duration = Duration::from_millis(500);

/// A window that shows a project asks for its status once a minute at least, frames or no
/// frames (`useGitStatus.ts`): not asked for this long, no window shows it.
const SHOWN_FOR: Duration = Duration::from_secs(90);
/// The status of a project nobody looks at reads the whole repository too: once in this long.
const UNSHOWN_EVERY: Duration = Duration::from_secs(60);

/// The watcher of the project tree. It pushes `files:changed` and asks for a
/// status refresh through [`Watchers::refresh`].
pub trait TreeWatch: Send + Sync {
    /// Idempotent; called on every listing of the folder.
    fn watch(&self, path: &str);
    fn unwatch(&self, path: &str);
    /// How many folders are watched, and the latest failure (`{projectPath, message, at}`).
    fn health(&self) -> (usize, Option<Value>);
    /// The folders watched right now.
    fn watched(&self) -> Vec<String>;
}

#[derive(Default)]
struct Git {
    watched: HashMap<PathBuf, RecommendedWatcher>,
    /// Version of the tree the next status round must read.
    generations: HashMap<PathBuf, u64>,
    /// What the last `git:status` frame of each folder said.
    told: HashMap<PathBuf, u64>,
    /// The last status computed of each folder.
    known: HashMap<PathBuf, Value>,
    /// When a window last asked for the status of each folder.
    asked: HashMap<PathBuf, Instant>,
    /// When a change last had the status of each folder computed.
    computed: HashMap<PathBuf, Instant>,
    /// Folders nobody shows that changed, waiting for their minute.
    waiting: HashSet<PathBuf>,
}

pub struct Watchers {
    publish: Box<dyn Fn(Value) + Send + Sync>,
    state: Mutex<Git>,
    trees: OnceLock<Box<dyn TreeWatch>>,
    unshown_every: Duration,
}

/// The age of the commit stays out: it moves with the clock, not with the tree.
fn fingerprint(status: &Value) -> u64 {
    let mut status = status.clone();
    if let Some(commit) = status.get_mut("lastCommit").and_then(Value::as_object_mut) {
        commit.remove("ago");
    }
    let mut hasher = DefaultHasher::new();
    status.to_string().hash(&mut hasher);
    hasher.finish()
}

/// `.git/` of a repository, or the folder a worktree's `.git` file points at.
pub(crate) fn git_dir(dir: &Path) -> Option<PathBuf> {
    let dot = dir.join(".git");
    if dot.is_dir() {
        return Some(dot);
    }
    let pointer = std::fs::read_to_string(&dot).ok()?;
    let target = pointer.trim().strip_prefix("gitdir:")?.trim();
    Some(paths::resolve(dir.join(target))).filter(|found| found.exists())
}

/// The git folder as the watcher will name it: macOS reports events under the
/// real path (`/var` is a link to `/private/var`), so it is watched as that.
fn watched_git_dir(dir: &Path) -> Option<PathBuf> {
    let found = git_dir(dir)?;
    if cfg!(windows) {
        return Some(found);
    }
    Some(std::fs::canonicalize(&found).unwrap_or(found))
}

/// Does this event inside the git folder change the status?
fn affects(git_dir: &Path, path: &Path) -> bool {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let refs = git_dir.join("refs");
    if path.starts_with(&refs) && path != refs {
        // A fetch that moves nothing still rewrites `refs/remotes/<r>/HEAD`.
        return !name.ends_with(".lock") && name != "HEAD";
    }
    path.parent() == Some(git_dir) && matches!(name.as_str(), "HEAD" | "index" | "packed-refs")
}

impl Watchers {
    /// `publish` sends a frame to every client.
    pub fn new(publish: impl Fn(Value) + Send + Sync + 'static) -> Arc<Self> {
        Self::paced(publish, UNSHOWN_EVERY)
    }

    fn paced(publish: impl Fn(Value) + Send + Sync + 'static, unshown_every: Duration) -> Arc<Self> {
        Arc::new(Self { publish: Box::new(publish), state: Mutex::default(), trees: OnceLock::new(), unshown_every })
    }

    /// Once, at wiring time.
    pub fn set_tree_watch(&self, trees: Box<dyn TreeWatch>) {
        let _ = self.trees.set(trees);
    }

    /// [`TreeWatch::health`] of the project trees.
    pub fn tree_health(&self) -> (usize, Option<Value>) {
        self.trees.get().map(|trees| trees.health()).unwrap_or_default()
    }

    pub fn publish(&self, frame: Value) {
        (self.publish)(frame);
    }

    fn lock(&self) -> MutexGuard<'_, Git> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// What a route asked for; `body` is its answer.
    pub fn observe(self: &Arc<Self>, watch: &Watch, body: &[u8]) {
        match watch {
            Watch::GitDir(dir) => {
                self.lock().asked.insert(dir.clone(), Instant::now());
                // A window may read a state from the route without any frame: if the
                // tree then goes back to the state last told, that is news for it.
                if let Ok(status) = serde_json::from_slice::<Value>(body) {
                    let seen = fingerprint(&status);
                    let mut state = self.lock();
                    state.known.insert(dir.clone(), status);
                    if state.told.get(dir).is_some_and(|told| *told != seen) {
                        state.told.remove(dir);
                    }
                }
                self.watch_git(dir);
            }
            Watch::ProjectFiles(dir) => {
                if let Some(trees) = self.trees.get() {
                    trees.watch(&paths::text(dir));
                }
            }
        }
    }

    /// What is already known of every repository under both watchers, by
    /// folder (`/api/git/known`). Reading starts nothing.
    pub fn known(&self) -> serde_json::Map<String, Value> {
        let trees: Vec<String> = self.trees.get().map(|trees| trees.watched()).unwrap_or_default();
        let state = self.lock();
        state
            .known
            .iter()
            .filter(|(dir, _)| state.watched.contains_key(*dir))
            .map(|(dir, status)| (paths::text(dir), status.clone()))
            .filter(|(dir, _)| trees.contains(dir))
            .collect()
    }

    /// Drops both caches of the folder and returns the new generation.
    pub fn invalidate(&self, dir: &Path) -> u64 {
        git::invalidate_status(dir);
        invalidate_file_tree(dir);
        let mut state = self.lock();
        let generation = state.generations.entry(dir.to_path_buf()).or_default();
        *generation += 1;
        *generation
    }

    fn generation(&self, dir: &Path) -> u64 {
        self.lock().generations.get(dir).copied().unwrap_or(0)
    }

    /// How long the status of `dir` can wait: nothing when a window shows it, or when its
    /// minute has passed.
    fn can_wait(&self, dir: &Path) -> Option<Duration> {
        let state = self.lock();
        if state.asked.get(dir).is_some_and(|at| at.elapsed() < SHOWN_FOR) {
            return None;
        }
        state.computed.get(dir).and_then(|at| self.unshown_every.checked_sub(at.elapsed())).filter(|left| !left.is_zero())
    }

    /// One round when the minute of `dir` is over, however many changes come before.
    fn refresh_later(self: &Arc<Self>, dir: &Path, left: Duration) {
        if !self.lock().waiting.insert(dir.to_path_buf()) {
            return;
        }
        let (weak, root) = (Arc::downgrade(self), dir.to_path_buf());
        let started = std::thread::Builder::new().name("git-later".into()).spawn(move || {
            std::thread::sleep(left);
            let Some(watchers) = weak.upgrade() else { return };
            // False: the folder is watched no more.
            if watchers.lock().waiting.remove(&root) {
                watchers.refresh(&root, 0);
            }
        });
        if let Err(error) = started {
            self.lock().waiting.remove(dir);
            eprintln!("[GitWatcher] {}: the status waits for the next change: {error}", dir.display());
        }
    }

    /// Computes the status and tells it, unless the tree moved on meanwhile or
    /// nothing changed since the last frame. A project no window shows waits for its
    /// minute. Blocks: not on an async thread.
    pub fn refresh(self: &Arc<Self>, dir: &Path, requested: u64) {
        if let Some(left) = self.can_wait(dir) {
            return self.refresh_later(dir, left);
        }
        self.lock().computed.insert(dir.to_path_buf(), Instant::now());
        let target = requested.max(self.generation(dir));
        let Some(status) = git::refresh_status(dir).and_then(|body| serde_json::from_str::<Value>(&body).ok()) else { return };
        if target != self.generation(dir) {
            return;
        }
        let seen = fingerprint(&status);
        self.lock().known.insert(dir.to_path_buf(), status.clone());
        if self.lock().told.insert(dir.to_path_buf(), seen) == Some(seen) {
            return;
        }
        self.publish(json!({ "type": "git:status", "projectPath": paths::text(dir), "status": status }));
    }

    /// Idempotent.
    fn watch_git(self: &Arc<Self>, dir: &Path) {
        if self.lock().watched.contains_key(dir) {
            return;
        }
        let Some(inside) = watched_git_dir(dir) else { return };
        let (send, changes) = mpsc::channel::<u64>();
        let weak = Arc::downgrade(self);
        let (root, watched) = (dir.to_path_buf(), inside.clone());
        let started = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
            let Ok(event) = event else { return };
            if event.kind.is_access() || !(event.paths.is_empty() || event.paths.iter().any(|p| affects(&watched, p))) {
                return;
            }
            if let Some(watchers) = weak.upgrade() {
                let _ = send.send(watchers.invalidate(&root));
            }
        })
        .and_then(|mut watcher| {
            watcher.watch(&inside, RecursiveMode::NonRecursive)?;
            let refs = inside.join("refs");
            if refs.exists() {
                if let Err(error) = watcher.watch(&refs, RecursiveMode::Recursive) {
                    eprintln!("[GitWatcher] Could not watch {}: {error}", refs.display());
                }
            }
            Ok(watcher)
        });
        match started {
            Ok(watcher) => {
                let weak = Arc::downgrade(self);
                let root = dir.to_path_buf();
                std::thread::Builder::new().name("git-changes".into()).spawn(move || debounce(&weak, &root, &changes)).expect("a thread starts");
                let unused = self.lock().watched.insert(dir.to_path_buf(), watcher);
                // Outside the lock: a watcher's callback takes it.
                drop(unused);
            }
            Err(error) => eprintln!("[GitWatcher] Could not watch {}: {error}", inside.display()),
        }
    }

    /// The folder is gone or no longer a project's (`unwatchGitDir`, `unwatchProjectFiles`).
    pub fn unwatch(&self, dir: &Path) {
        let removed = {
            let mut state = self.lock();
            state.told.remove(dir);
            state.asked.remove(dir);
            state.computed.remove(dir);
            state.waiting.remove(dir);
            state.watched.remove(dir)
        };
        drop(removed);
        if let Some(trees) = self.trees.get() {
            trees.unwatch(&paths::text(dir));
        }
    }
}

/// One burst of events, one refresh, for the generation of the last one. Ends,
/// dropping what is pending, when the watcher is dropped.
fn debounce(watchers: &Weak<Watchers>, dir: &Path, changes: &mpsc::Receiver<u64>) {
    while let Ok(mut generation) = changes.recv() {
        loop {
            match changes.recv_timeout(DEBOUNCE) {
                Ok(next) => generation = next,
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
        let Some(watchers) = watchers.upgrade() else { return };
        watchers.refresh(dir, generation);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) {
        assert!(std::process::Command::new("git").args(args).current_dir(dir).output().expect("git runs").status.success(), "{args:?}");
    }

    #[test]
    fn only_the_files_that_move_the_status_count() {
        let git_dir = Path::new("/r/.git");
        for (path, counts) in [
            ("/r/.git/index", true),
            ("/r/.git/HEAD", true),
            ("/r/.git/index.lock", false),
            ("/r/.git/refs", false),
            ("/r/.git/refs/heads/main", true),
            ("/r/.git/refs/remotes/origin/HEAD", false),
            ("/r/.git/refs/heads/main.lock", false),
        ] {
            assert_eq!(affects(git_dir, Path::new(path)), counts, "{path}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_reached_through_a_link_counts_events_under_its_real_path() {
        let base = std::env::temp_dir().join(format!("topics-watch-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("repo/.git")).expect("temp folder");
        std::os::unix::fs::symlink(base.join("repo"), base.join("link")).expect("symlink");
        let watched = watched_git_dir(&base.join("link")).expect("git folder");
        let reported = std::fs::canonicalize(base.join("repo/.git")).expect("real path").join("index");
        assert!(affects(&watched, &reported), "{watched:?} {reported:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    struct Listed(Vec<String>);

    impl TreeWatch for Listed {
        fn watch(&self, _: &str) {}
        fn unwatch(&self, _: &str) {}
        fn health(&self) -> (usize, Option<Value>) {
            (self.0.len(), None)
        }
        fn watched(&self) -> Vec<String> {
            self.0.clone()
        }
    }

    #[test]
    fn only_repositories_under_both_watchers_are_known() {
        let base = std::env::temp_dir().join(format!("topics-watch-known-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (both, half) = (base.join("both"), base.join("half"));
        for dir in [&both, &half] {
            std::fs::create_dir_all(dir).expect("temp folder");
            git(dir, &["init", "-q"]);
        }
        let watchers = Watchers::new(|_| {});
        watchers.set_tree_watch(Box::new(Listed(vec![paths::text(&both)])));
        for dir in [&both, &half] {
            watchers.observe(&Watch::GitDir(dir.clone()), br#"{"branch":"main","files":[]}"#);
        }
        let known = watchers.known();
        assert_eq!(known.keys().collect::<Vec<_>>(), [&paths::text(&both)]);
        assert_eq!(known[&paths::text(&both)]["branch"], "main");

        watchers.unwatch(&both);
        assert!(watchers.known().is_empty());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// @covers PERF-ROUNDS-02
    #[test]
    fn a_project_no_window_shows_is_read_once_in_its_time_and_at_once_when_shown() {
        let dir = std::env::temp_dir().join(format!("topics-watch-unshown-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp folder");
        git(&dir, &["init", "-q"]);
        let (send, frames) = mpsc::channel::<Value>();
        let send = Mutex::new(send);
        let pace = Duration::from_secs(3);
        let watchers = Watchers::paced(move |frame| drop(send.lock().unwrap_or_else(PoisonError::into_inner).send(frame)), pace);
        // As the watcher of the tree does at every change.
        let change = |name: &str| {
            std::fs::write(dir.join(name), name).expect("write");
            watchers.refresh(&dir, watchers.invalidate(&dir));
        };
        let files = |frame: &Value| frame["status"]["files"].as_array().map_or(0, Vec::len);

        let began = Instant::now();
        change("a");
        assert_eq!(files(&frames.try_recv().expect("the first change is told at once")), 1);
        change("b");
        change("c");
        assert!(frames.try_recv().is_err(), "nobody looks: the next round waits");
        let later = frames.recv_timeout(Duration::from_secs(20)).expect("and comes by itself");
        assert_eq!((files(&later), began.elapsed() >= pace), (3, true), "one round for both");
        assert!(frames.try_recv().is_err());

        // A window asks: from now on every change is told at once.
        watchers.observe(&Watch::GitDir(dir.clone()), later["status"].to_string().as_bytes());
        change("d");
        assert_eq!(files(&frames.try_recv().expect("shown, told at once")), 4);
        watchers.unwatch(&dir);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_stage_outside_the_app_is_told_once() {
        let dir = std::env::temp_dir().join(format!("topics-watch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp folder");
        git(&dir, &["init", "-q"]);
        std::fs::write(dir.join("a.txt"), "a").expect("write");

        let (send, frames) = mpsc::channel::<Value>();
        let send = Mutex::new(send);
        let watchers = Watchers::new(move |frame| {
            let _ = send.lock().unwrap_or_else(PoisonError::into_inner).send(frame);
        });
        watchers.observe(&Watch::GitDir(dir.clone()), b"{}");
        git(&dir, &["add", "a.txt"]);
        let frame = frames.recv_timeout(Duration::from_secs(10)).expect("a frame");
        assert_eq!(frame["type"], "git:status");
        assert_eq!(frame["status"]["files"][0]["status"], "A ");

        // The same state again is not news.
        let started = Instant::now();
        watchers.refresh(&dir, 0);
        assert!(frames.try_recv().is_err(), "{:?}", started.elapsed());

        watchers.unwatch(&dir);
        git(&dir, &["rm", "-q", "--cached", "a.txt"]);
        assert!(frames.recv_timeout(Duration::from_millis(1200)).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
