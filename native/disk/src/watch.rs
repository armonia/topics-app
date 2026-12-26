//! What changed since the last round, as the system reports it.
//!
//! One watcher per watched folder: FSEvents on macOS, `ReadDirectoryChangesW` on
//! Windows. Events only mark folders; nothing is read until the next round.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use notify::event::{EventKind, ModifyKind};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};

/// Past this, naming each folder costs more than reading everything again.
const MOST_MARKS: usize = 100_000;

#[derive(Default)]
pub(crate) struct Changes {
    /// Folders to list again.
    folders: HashSet<PathBuf>,
    /// Folders to forget with everything under them.
    trees: HashSet<PathBuf>,
    all: bool,
}

impl Changes {
    /// A file or folder was written to.
    pub(crate) fn written(&mut self, path: &Path) {
        self.folders.insert(path.to_path_buf());
        self.folders.extend(path.parent().map(Path::to_path_buf));
        self.bound();
    }

    /// A name appeared, left or moved: what was known under it may now be something else.
    pub(crate) fn replaced(&mut self, path: &Path) {
        self.trees.insert(path.to_path_buf());
        self.folders.extend(path.parent().map(Path::to_path_buf));
        self.bound();
    }

    pub(crate) fn everything(&mut self) {
        *self = Changes { all: true, ..Changes::default() };
    }

    fn bound(&mut self) {
        if self.all || self.folders.len() + self.trees.len() > MOST_MARKS {
            self.everything();
        }
    }

    /// Drops from `cache` what can no longer be trusted.
    pub(crate) fn apply<T>(self, cache: &mut std::collections::HashMap<PathBuf, T>) {
        if self.all {
            cache.clear();
        } else if !self.folders.is_empty() || !self.trees.is_empty() {
            cache.retain(|path, _| !self.folders.contains(path) && !path.ancestors().any(|a| self.trees.contains(a)));
        }
    }

    fn take_in(&mut self, event: notify::Result<notify::Event>) {
        let Ok(event) = event else { return self.everything() };
        if event.need_rescan() {
            if event.paths.is_empty() {
                return self.everything();
            }
            // Events were dropped somewhere under these.
            event.paths.iter().for_each(|p| self.replaced(p));
            return;
        }
        for path in &event.paths {
            match event.kind {
                EventKind::Access(_) => {}
                // Windows says "modified" of a folder for each change inside it: its tree stays.
                EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Metadata(_) | ModifyKind::Any) => self.written(path),
                _ => self.replaced(path),
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct Watchers {
    pub(crate) changes: Arc<Mutex<Changes>>,
    live: Vec<(PathBuf, RecommendedWatcher)>,
}

impl Watchers {
    pub(crate) fn covers(&self, path: &Path) -> bool {
        self.live.iter().any(|(root, _)| path.starts_with(root))
    }

    /// Watches these folders and no other. Returns the ones newly watched: what is
    /// known under them predates the watch.
    pub(crate) fn follow(&mut self, roots: &[PathBuf]) -> Vec<PathBuf> {
        let outermost: Vec<&PathBuf> = roots.iter().filter(|r| !roots.iter().any(|o| o != *r && r.starts_with(o))).collect();
        let mut added = Vec::new();
        for root in &outermost {
            if self.live.iter().any(|(watched, _)| watched == *root) {
                continue;
            }
            let changes = self.changes.clone();
            let handler = move |event| changes.lock().unwrap_or_else(|e| e.into_inner()).take_in(event);
            let Ok(mut watcher) = notify::recommended_watcher(handler) else { continue };
            // A folder that cannot be watched is read whole at every round.
            if watcher.watch(root, RecursiveMode::Recursive).is_ok() {
                self.live.push(((*root).clone(), watcher));
                added.push((*root).clone());
            }
        }
        self.live.retain(|(watched, _)| outermost.contains(&watched));
        added
    }

    pub(crate) fn count(&self) -> usize {
        self.live.len()
    }
}
