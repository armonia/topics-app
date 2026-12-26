//! `git-status-cache.ts`: the last status of each folder, in front of the route
//! `/api/git/status` of `server-files`, and what windows were last told.

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::Value;
use topics_server_files::paths;

/// Counted from the write, never renewed by a read.
const TTL: Duration = Duration::from_secs(5);
/// With both watchers live a change drops the entry: this only covers a lost event.
const WATCHED_MAX_AGE: Duration = Duration::from_secs(5 * 60);
/// The key comes from the caller: without a cap the map only grows.
const MAX_ENTRIES: usize = 500;

#[derive(Debug, Clone, PartialEq, Eq)]
struct Told {
    status: u64,
    worktree_id: Option<String>,
}

#[derive(Default)]
struct State {
    entries: HashMap<PathBuf, (Value, Instant)>,
    git_watched: HashSet<PathBuf>,
    files_watched: HashSet<PathBuf>,
    generations: HashMap<PathBuf, u64>,
    last_broadcast: HashMap<PathBuf, Told>,
}

pub struct StatusCache {
    ttl: Duration,
    state: Mutex<State>,
}

impl Default for StatusCache {
    fn default() -> Self {
        StatusCache { ttl: TTL, state: Mutex::default() }
    }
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

impl StatusCache {
    /// Every read a miss: the route bench wants each request to pay for git.
    pub fn disabled() -> Self {
        StatusCache { ttl: Duration::ZERO, ..Self::default() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The version of the tree the next status must read.
    pub fn generation(&self, project: &Path) -> u64 {
        self.state().generations.get(project).copied().unwrap_or(0)
    }

    pub(super) fn set_git_watcher(&self, project: &Path, live: bool) {
        mark(&mut self.state().git_watched, project, live);
    }

    /// Whoever watches the files of the project says so here.
    pub fn set_file_watcher(&self, project: &Path, live: bool) {
        mark(&mut self.state().files_watched, project, live);
    }

    pub fn read(&self, project: &Path) -> Option<Value> {
        self.read_at(project, Instant::now())
    }

    pub fn read_at(&self, project: &Path, now: Instant) -> Option<Value> {
        let state = self.state();
        let (status, written) = state.entries.get(project)?;
        let watched = state.git_watched.contains(project) && state.files_watched.contains(project);
        let max_age = if watched && !self.ttl.is_zero() { WATCHED_MAX_AGE } else { self.ttl };
        (now.saturating_duration_since(*written) < max_age).then(|| status.clone())
    }

    pub fn write(&self, project: &Path, status: &Value) {
        self.write_at(project, status, Instant::now());
    }

    pub fn write_at(&self, project: &Path, status: &Value, now: Instant) {
        let mut state = self.state();
        if state.entries.len() >= MAX_ENTRIES && !state.entries.contains_key(project) {
            let oldest = state.entries.iter().min_by_key(|(_, (_, written))| *written).map(|(key, _)| key.clone());
            oldest.map(|key| state.entries.remove(&key));
        }
        state.entries.insert(project.to_owned(), (status.clone(), now));
        // A window may read this state without any broadcast: going back to the
        // last one broadcast is then news for it.
        if state.last_broadcast.get(project).is_some_and(|told| told.status != fingerprint(status)) {
            state.last_broadcast.remove(project);
        }
    }

    /// Drops the entry, here and in the route, and answers the new generation.
    pub fn invalidate(&self, project: &Path) -> u64 {
        topics_server_files::invalidate_status(&paths::resolve(project));
        let mut state = self.state();
        state.entries.remove(project);
        let generation = state.generations.entry(project.to_owned()).or_default();
        *generation += 1;
        *generation
    }

    /// True when this is not what was last broadcast for the folder; it now is.
    pub fn claim_broadcast(&self, project: &Path, status: &Value, worktree_id: Option<&str>) -> bool {
        let told = Told { status: fingerprint(status), worktree_id: worktree_id.map(str::to_owned) };
        let mut state = self.state();
        if state.last_broadcast.get(project) == Some(&told) {
            return false;
        }
        state.last_broadcast.insert(project.to_owned(), told);
        true
    }

    /// The next status of the folder is broadcast whatever it says.
    pub fn forget_broadcast(&self, project: &Path) {
        self.state().last_broadcast.remove(project);
    }
}

fn mark(set: &mut HashSet<PathBuf>, project: &Path, live: bool) {
    if live {
        set.insert(project.to_owned());
    } else {
        set.remove(project);
    }
}
