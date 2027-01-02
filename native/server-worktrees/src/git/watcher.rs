//! `git-watcher.ts`: a change under `.git` becomes one `git:status` event. The
//! status itself is computed by the route of `server-files`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use topics_server_files::{paths, Body, Host, Request};

use super::status_cache::StatusCache;
use crate::ports::{GitPorts, WatchHandle};

const DEBOUNCE: Duration = Duration::from_millis(500);

/// The folder git writes in for this checkout: a worktree has a `.git` FILE that
/// points at `.git/worktrees/<name>` of its repository.
pub fn resolve_git_dir(project: &Path) -> Option<PathBuf> {
    let dot_git = project.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git);
    }
    let text = std::fs::read_to_string(&dot_git).ok()?;
    let target = text.trim().strip_prefix("gitdir:").map(str::trim).filter(|t| !t.is_empty() && !t.contains('\n'))?;
    Some(project.join(target)).filter(|dir| dir.exists())
}

pub fn git_path_affects_status(name: Option<&str>) -> bool {
    matches!(name, Some("HEAD" | "index" | "packed-refs"))
}

/// Under `refs/` a lock file is not a change, nor is the remote `HEAD`, which a
/// fetch rewrites with the same bytes. No name is a change: better a round too
/// many than a missed one.
pub fn ref_path_affects_status(name: Option<&str>) -> bool {
    name.is_none_or(|name| !name.ends_with(".lock") && name.rsplit(['/', '\\']).next() != Some("HEAD"))
}

/// A host that knows one folder: enough for the status route.
struct OneFolder(PathBuf);

impl Host for OneFolder {
    fn project_dirs(&self, _fresh: bool) -> Vec<PathBuf> {
        vec![self.0.clone()]
    }
    fn backups_dir(&self) -> PathBuf {
        PathBuf::new()
    }
    fn uploads_dir(&self) -> PathBuf {
        PathBuf::new()
    }
    fn app_data_dir(&self) -> PathBuf {
        PathBuf::new()
    }
    fn media_dirs(&self) -> Vec<PathBuf> {
        Vec::new()
    }
}

/// The status of a folder as `/api/git/status` answers it, read again from git.
/// `None` when it is not in a repository.
pub fn compute_git_status(dir: &Path) -> Result<Option<Value>, String> {
    // The route keeps its own short cache: a push must not repeat an old answer.
    topics_server_files::invalidate_status(&paths::resolve(dir));
    let request = Request {
        method: "GET".into(),
        path: "/api/git/status".into(),
        query: vec![("path".into(), paths::text(dir))],
        headers: Vec::new(),
        body: Body::Bytes(Vec::new()),
    };
    let answer = topics_server_files::handle(&OneFolder(paths::real_or_same(dir)), &request).ok_or("no status route")?;
    let status: Value = serde_json::from_slice(&answer.body).map_err(|error| error.to_string())?;
    if answer.status != 200 {
        return Err(status["error"].as_str().unwrap_or("git status failed").to_owned());
    }
    Ok((status["notGit"] != true).then_some(status))
}

/// One burst of events, one refresh, for the generation of the last event.
struct Debouncer {
    generation: u64,
    due: Option<Instant>,
    /// A thread is already waiting for `due`.
    waiting: bool,
}

struct Watched {
    debouncer: Arc<Mutex<Debouncer>>,
    /// Dropping them stops the events.
    _handles: Vec<WatchHandle>,
}

pub struct GitWatchers {
    ports: Arc<dyn GitPorts>,
    cache: Arc<StatusCache>,
    delay: Duration,
    /// By folder: two worktrees of a project do not collide.
    watched: Mutex<HashMap<PathBuf, Watched>>,
    worktree_ids: Mutex<HashMap<PathBuf, String>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl GitWatchers {
    pub fn new(ports: Arc<dyn GitPorts>, cache: Arc<StatusCache>) -> Arc<Self> {
        Self::with_delay(ports, cache, DEBOUNCE)
    }

    pub fn with_delay(ports: Arc<dyn GitPorts>, cache: Arc<StatusCache>, delay: Duration) -> Arc<Self> {
        Arc::new(GitWatchers { ports, cache, delay, watched: Mutex::default(), worktree_ids: Mutex::default() })
    }

    pub fn cache(&self) -> &StatusCache {
        &self.cache
    }

    /// Computes the status and broadcasts it when it is news. Without a
    /// `generation` the call is itself a change (a file saved, a route that wrote).
    pub fn refresh(&self, project: &Path, generation: Option<u64>) {
        let asked = generation.unwrap_or_else(|| self.cache.invalidate(project));
        let target = asked.max(self.cache.generation(project));
        let Ok(Some(status)) = compute_git_status(project) else { return };
        if target != self.cache.generation(project) {
            // The tree changed meanwhile: that change has a refresh of its own.
            return;
        }
        self.cache.write(project, &status);
        let worktree_id = lock(&self.worktree_ids).get(project).cloned();
        if !self.cache.claim_broadcast(project, &status, worktree_id.as_deref()) {
            return;
        }
        let mut event = json!({ "type": "git:status", "projectPath": paths::text(project), "status": status });
        if let Some(id) = worktree_id {
            event["worktreeId"] = id.into();
        }
        self.ports.broadcast(event);
    }

    /// Starts watching a checkout, once. `worktree_id` travels in its events.
    pub fn watch(self: &Arc<Self>, project: &Path, worktree_id: Option<&str>) {
        let mut watched = lock(&self.watched);
        if watched.contains_key(project) {
            return;
        }
        let Some(git_dir) = resolve_git_dir(project) else { return };
        if let Some(id) = worktree_id {
            lock(&self.worktree_ids).insert(project.to_owned(), id.to_owned());
        }
        let generation = self.cache.generation(project);
        let debouncer = Arc::new(Mutex::new(Debouncer { generation, due: None, waiting: false }));
        let on_event = |affects: fn(Option<&str>) -> bool| {
            let (watchers, debouncer, project) = (Arc::downgrade(self), debouncer.clone(), project.to_owned());
            Box::new(move |name: Option<&str>| {
                if affects(name) {
                    changed(&watchers, &debouncer, &project);
                }
            })
        };
        let mut handles = match self.ports.watch(&git_dir, false, on_event(git_path_affects_status)) {
            Ok(handle) => vec![handle],
            Err(error) => {
                self.ports.log(&format!("[GitWatcher] Could not watch {}: {error}", git_dir.display()));
                return;
            }
        };
        let refs = git_dir.join("refs");
        if refs.exists() {
            // Not every platform can watch a whole tree.
            handles.extend(self.ports.watch(&refs, true, on_event(ref_path_affects_status)).ok());
        }
        watched.insert(project.to_owned(), Watched { debouncer, _handles: handles });
        drop(watched);
        self.cache.set_git_watcher(project, true);
    }

    pub fn unwatch(&self, project: &Path) {
        lock(&self.worktree_ids).remove(project);
        self.cache.forget_broadcast(project);
        self.cache.set_git_watcher(project, false);
        let stopped = lock(&self.watched).remove(project);
        if let Some(stopped) = stopped {
            lock(&stopped.debouncer).due = None;
        }
    }
}

/// The cached status is dropped at once, the new one is computed when the burst ends.
fn changed(watchers: &Weak<GitWatchers>, debouncer: &Arc<Mutex<Debouncer>>, project: &Path) {
    let Some(owner) = watchers.upgrade() else { return };
    let mut state = lock(debouncer);
    state.generation = owner.cache.invalidate(project);
    state.due = Some(Instant::now() + owner.delay);
    if std::mem::replace(&mut state.waiting, true) {
        return;
    }
    drop(state);
    let (watchers, debouncer, project) = (watchers.clone(), debouncer.clone(), project.to_owned());
    std::thread::Builder::new().name("git-watch".into()).spawn(move || loop {
        let mut state = lock(&debouncer);
        let left = state.due.map(|due| due.saturating_duration_since(Instant::now()));
        if let Some(left) = left.filter(|left| !left.is_zero()) {
            drop(state);
            std::thread::sleep(left);
            continue;
        }
        state.waiting = false;
        let generation = state.due.take().map(|_| state.generation);
        drop(state);
        if let (Some(generation), Some(owner)) = (generation, watchers.upgrade()) {
            owner.refresh(&project, Some(generation));
        }
        return;
    }).expect("a thread starts");
}
