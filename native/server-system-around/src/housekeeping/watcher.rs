//! `file-change-debouncer.ts` and `file-watcher.ts`: the project tree stops
//! being a snapshot.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use notify::{RecursiveMode, Watcher};
use serde_json::{json, Value};
use topics_server_core::js::{iso_time, now_ms};

use super::ports::ProjectWatchHost;

pub const SETTLE_MS: u64 = 50;
pub const DEBOUNCE_MS: u64 = 300;
/// A memory cap: past it a slot is freed.
pub const MAX_WATCHERS: usize = 24;

/// After a status round the tree rests this many times what the round took: a tree
/// that never stops changing keeps at most a fifth of one core busy.
const REST_TIMES: u32 = 4;
/// ...and never longer than this: the panel must still follow.
const MAX_REST: Duration = Duration::from_secs(15);

const NOISY: [&str; 15] = [
    ".git", "node_modules", "dist", "build", ".next", "target", "coverage", ".turbo", ".vercel", ".output", ".cache", ".nyc_output", ".parcel-cache",
    "__pycache__", ".DS_Store",
];

pub fn is_noisy(relative: &str) -> bool {
    relative.split(['\\', '/']).any(|segment| NOISY.contains(&segment))
}

/// Is every path of an event inside a noisy folder of the project? macOS reports
/// the real path (`real`) of a project opened through a link (`root`): what is
/// above the project must not count, whatever its folders are called.
fn only_noise(paths: &[PathBuf], real: &Path, root: &Path) -> bool {
    !paths.is_empty()
        && paths.iter().all(|p| is_noisy(&p.strip_prefix(real).or_else(|_| p.strip_prefix(root)).unwrap_or(p).to_string_lossy()))
}

/// One early refresh, and one final one when the burst goes on past it. Pure:
/// the caller passes the clock and fires what is due.
#[derive(Debug)]
pub struct Debouncer {
    settle_ms: u64,
    debounce_ms: u64,
    generation: u64,
    changed: bool,
    active: bool,
    settle: Option<u64>,
    quiet: Option<u64>,
}

impl Debouncer {
    pub fn new(settle_ms: u64, debounce_ms: u64) -> Self {
        Self { settle_ms, debounce_ms, generation: 0, changed: false, active: false, settle: None, quiet: None }
    }

    /// `generation` is what the cache invalidation of this event returned.
    pub fn change(&mut self, now: u64, generation: u64) {
        self.generation = generation;
        self.changed = true;
        if !self.active {
            self.active = true;
            self.settle = Some(now + self.settle_ms);
        }
        self.quiet = Some(now + self.debounce_ms);
    }

    pub fn next_due(&self) -> Option<u64> {
        [self.settle, self.quiet].into_iter().flatten().min()
    }

    /// The generations to refresh with, for the timers due at `now`, in order.
    pub fn fire(&mut self, now: u64) -> Vec<u64> {
        let mut out = Vec::new();
        while let Some(due) = self.next_due().filter(|due| *due <= now) {
            if self.settle == Some(due) {
                self.settle = None;
                self.changed = false;
                out.push(self.generation);
            } else {
                self.quiet = None;
                self.active = false;
                if std::mem::take(&mut self.changed) {
                    out.push(self.generation);
                }
            }
        }
        out
    }
}

struct Watched {
    path: String,
    // Dropping the watcher and the sender ends the debounce thread.
    _watcher: notify::RecommendedWatcher,
}

#[derive(Default)]
struct Registry {
    /// Eviction order: the one listed longest ago first.
    watched: Vec<Watched>,
    errors: HashMap<String, (String, String)>,
}

pub struct ProjectWatchers<H: ProjectWatchHost + 'static> {
    host: Arc<H>,
    on_invalidate: Arc<dyn Fn(&str, Option<bool>) + Send + Sync>,
    registry: Arc<Mutex<Registry>>,
}

enum Signal {
    Change(Vec<PathBuf>),
}

/// The status rounds of one tree, apart from its `files:changed` frames, which are
/// never late. Bun runs a round in git's own processes; here it is this server's work,
/// and on a big tree under constant change one round started as the last one ended.
/// What changes during a round or its rest is one round, for the latest generation.
fn status_thread<H: ProjectWatchHost + 'static>(path: String, host: Arc<H>, wanted: mpsc::Receiver<u64>) {
    let mut next = None;
    loop {
        let Some(mut generation) = next.take().or_else(|| wanted.recv().ok()) else { return };
        while let Ok(later) = wanted.try_recv() {
            generation = later;
        }
        let began = Instant::now();
        host.refresh_git_status(&path, generation);
        let rested = Instant::now() + (began.elapsed() * REST_TIMES).min(MAX_REST);
        loop {
            match wanted.recv_timeout(rested.saturating_duration_since(Instant::now())) {
                Ok(later) => next = Some(later),
                Err(RecvTimeoutError::Timeout) => break,
                // Closed: a pending round is cancelled.
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    }
}

fn debounce_thread<H: ProjectWatchHost + 'static>(path: String, host: Arc<H>, signals: mpsc::Receiver<Signal>) {
    let (rounds, wanted) = mpsc::channel();
    let (tree, teller) = (path.clone(), host.clone());
    std::thread::Builder::new().name("tree-status".into()).spawn(move || status_thread(tree, teller, wanted)).expect("a thread starts");
    let start = Instant::now();
    let now = move || start.elapsed().as_millis() as u64;
    let mut debouncer = Debouncer::new(SETTLE_MS, DEBOUNCE_MS);
    // What git ignores still moves the tree of the files, never the status: a round for
    // it read the whole repository to answer the same.
    let (mut latest, mut status_moved) = (0, false);
    loop {
        let wait = debouncer.next_due().map(|due| Duration::from_millis(due.saturating_sub(now())));
        let received = match wait {
            Some(wait) => signals.recv_timeout(wait),
            None => signals.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        match received {
            Ok(Signal::Change(changed)) => {
                // Asked until the answer is known: a burst of tracked files asks once per round.
                if status_moved || !host.git_ignores(&path, &changed) {
                    latest = host.invalidate_git_cache(&path);
                    status_moved = true;
                }
                debouncer.change(now(), latest);
            }
            Err(RecvTimeoutError::Timeout) => {}
            // Closed: pending refreshes are cancelled.
            Err(RecvTimeoutError::Disconnected) => return,
        }
        for generation in debouncer.fire(now()) {
            host.broadcast(json!({ "type": "files:changed", "projectPath": path }));
            if std::mem::take(&mut status_moved) {
                let _ = rounds.send(generation);
            }
        }
    }
}

impl<H: ProjectWatchHost + 'static> ProjectWatchers<H> {
    /// `on_tree(path, None)` drops the cached tree; `Some(active)` tells whether it is watched.
    pub fn new(host: Arc<H>, on_tree: impl Fn(&str, Option<bool>) + Send + Sync + 'static) -> Self {
        Self { host, on_invalidate: Arc::new(on_tree), registry: Arc::default() }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Registry> {
        self.registry.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn start(&self, path: &str) -> notify::Result<notify::RecommendedWatcher> {
        let (send, receive): (Sender<Signal>, _) = mpsc::channel();
        let (on_tree, root) = (self.on_invalidate.clone(), path.to_owned());
        let registry = Arc::downgrade(&self.registry);
        let real = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
        let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| match event {
            Ok(event) => {
                if event.kind.is_access() {
                    return;
                }
                if only_noise(&event.paths, &real, Path::new(&root)) {
                    return;
                }
                on_tree(&root, None);
                let _ = send.send(Signal::Change(event.paths));
            }
            Err(error) => {
                if let Some(registry) = registry.upgrade() {
                    let mut registry = registry.lock().unwrap_or_else(PoisonError::into_inner);
                    registry.errors.insert(root.clone(), (error.to_string(), iso_time(now_ms())));
                }
            }
        })?;
        watcher.watch(Path::new(path), RecursiveMode::Recursive)?;
        let (host, root) = (self.host.clone(), path.to_owned());
        std::thread::Builder::new().name("tree-changes".into()).spawn(move || debounce_thread(root, host, receive)).expect("a thread starts");
        Ok(watcher)
    }

    /// Idempotent: called on every listing of a project's files.
    pub fn watch(&self, path: &str) {
        {
            let mut registry = self.lock();
            if let Some(i) = registry.watched.iter().position(|w| w.path == path) {
                let entry = registry.watched.remove(i);
                registry.watched.push(entry);
                return;
            }
        }
        if self.host.reaches_protected_app_data(path) {
            return;
        }
        self.make_room();
        match self.start(path) {
            Ok(watcher) => {
                let mut registry = self.lock();
                registry.watched.push(Watched { path: path.to_owned(), _watcher: watcher });
                registry.errors.remove(path);
                drop(registry);
                (self.on_invalidate)(path, Some(true));
                self.host.set_git_status_watcher(path, true);
            }
            // No watcher: no `files:changed`; the refresh button stays.
            Err(error) => {
                self.lock().errors.insert(path.to_owned(), (error.to_string(), iso_time(now_ms())));
            }
        }
    }

    /// Folders that are gone first, then the one listed longest ago.
    fn make_room(&self) {
        if self.lock().watched.len() < MAX_WATCHERS {
            return;
        }
        for path in self.watched_paths() {
            if !Path::new(&path).exists() {
                self.unwatch(&path);
            }
        }
        if self.lock().watched.len() < MAX_WATCHERS {
            return;
        }
        if let Some(oldest) = self.watched_paths().first() {
            self.unwatch(oldest);
        }
    }

    pub fn unwatch(&self, path: &str) {
        let removed = {
            let mut registry = self.lock();
            registry.errors.remove(path);
            registry.watched.iter().position(|w| w.path == path).map(|i| registry.watched.remove(i))
        };
        (self.on_invalidate)(path, Some(false));
        self.host.set_git_status_watcher(path, false);
        // Outside the lock: the watcher's thread may be reporting an error.
        drop(removed);
    }

    pub fn watched_paths(&self) -> Vec<String> {
        self.lock().watched.iter().map(|w| w.path.clone()).collect()
    }

    /// Plants an error without a failing filesystem, for tests.
    #[doc(hidden)]
    pub fn set_error_for_tests(&self, path: &str, message: &str, at: &str) {
        self.lock().errors.insert(path.to_owned(), (message.to_owned(), at.to_owned()));
    }

    /// The latest failure, `{projectPath, message, at}`.
    pub fn last_error(&self) -> Option<Value> {
        let registry = self.lock();
        registry.errors.iter().max_by(|a, b| a.1 .1.cmp(&b.1 .1)).map(|(path, (message, at))| json!({ "projectPath": path, "message": message, "at": at }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folders_above_a_linked_project_are_not_its_noise() {
        let (real, root) = (Path::new("/disk/build/p"), Path::new("/home/p"));
        let noise = |path: &str| only_noise(&[PathBuf::from(path)], real, root);
        assert!(!noise("/disk/build/p/src/a.rs"));
        assert!(!noise("/home/p/src/a.rs"));
        assert!(noise("/disk/build/p/node_modules/x"));
        assert!(noise("/home/p/target/x"));
    }
}
