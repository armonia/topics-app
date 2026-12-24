//! `lib/file-tree-cache.ts`: the project tree, served from memory while a
//! watcher keeps it honest. The walk itself (`lib/native-file-tree.ts`) is
//! already the one of `topics_server_files` (slice S3).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};


const FALLBACK_TTL_MS: i64 = 5_000;
const WATCHED_MAX_AGE_MS: i64 = 60_000;
const MAX_ENTRIES: usize = 200;

type Key = (String, u32);

struct Round<T> {
    id: u64,
    result: Arc<OnceLock<Result<Arc<T>, String>>>,
}

struct State<T> {
    /// Tree, walk time and place in insertion order (kept when rewalked, as a JavaScript Map).
    cache: HashMap<Key, (Arc<T>, i64, u64)>,
    in_flight: HashMap<Key, Round<T>>,
    watched: HashSet<String>,
}

/// Walks are shared: callers of the same folder and depth wait for one walk.
pub struct FileTreeCache<T> {
    state: Mutex<State<T>>,
    next: AtomicU64,
}

impl<T> Default for FileTreeCache<T> {
    fn default() -> Self {
        Self { state: Mutex::new(State { cache: HashMap::new(), in_flight: HashMap::new(), watched: HashSet::new() }), next: AtomicU64::new(0) }
    }
}

impl<T> FileTreeCache<T> {
    fn lock(&self) -> std::sync::MutexGuard<'_, State<T>> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Served from memory for 60 s while the folder is watched, 5 s without.
    pub fn get(&self, root: &str, depth: u32, walk: impl FnOnce() -> Result<T, String>, now: impl Fn() -> i64) -> Result<Arc<T>, String> {
        let key = (root.to_owned(), depth);
        let (id, result, mine) = {
            let mut state = self.lock();
            let max_age = if state.watched.contains(root) { WATCHED_MAX_AGE_MS } else { FALLBACK_TTL_MS };
            if let Some((tree, at, _)) = state.cache.get(&key) {
                if now() - at < max_age {
                    return Ok(tree.clone());
                }
            }
            match state.in_flight.get(&key) {
                Some(round) => (round.id, round.result.clone(), false),
                None => {
                    let id = self.next.fetch_add(1, Ordering::Relaxed);
                    let result = Arc::new(OnceLock::new());
                    state.in_flight.insert(key.clone(), Round { id, result: result.clone() });
                    (id, result, true)
                }
            }
        };
        if !mine {
            return result.wait().clone();
        }
        let walked = walk().map(Arc::new);
        let mut state = self.lock();
        // A watcher may have invalidated this walk: then it is not cached.
        if state.in_flight.get(&key).is_some_and(|r| r.id == id) {
            state.in_flight.remove(&key);
            if let Ok(tree) = &walked {
                if state.cache.len() >= MAX_ENTRIES && !state.cache.contains_key(&key) {
                    if let Some(oldest) = state.cache.iter().min_by_key(|(_, (_, at, place))| (*at, *place)).map(|(k, _)| k.clone()) {
                        state.cache.remove(&oldest);
                    }
                }
                let place = state.cache.get(&key).map_or(id, |held| held.2);
                state.cache.insert(key, (tree.clone(), now(), place));
            }
        }
        drop(state);
        let _ = result.set(walked.clone());
        walked
    }

    pub fn invalidate(&self, root: &str) {
        let mut state = self.lock();
        state.cache.retain(|k, _| k.0 != root);
        state.in_flight.retain(|k, _| k.0 != root);
    }

    pub fn set_watched(&self, root: &str, active: bool) {
        let mut state = self.lock();
        if active {
            state.watched.insert(root.to_owned());
        } else {
            state.watched.remove(root);
        }
    }
}

