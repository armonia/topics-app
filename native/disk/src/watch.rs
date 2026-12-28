//! What changed since the last round, as the system reports it.
//!
//! One watcher per watched folder: FSEvents on macOS, `ReadDirectoryChangesW` on
//! Windows. Events only mark folders; nothing is read until the next round. The
//! process that watches lives as long as the server, so a mark is eight bytes
//! (the hash of a path) and their number is bounded. A round runs in a process of
//! its own and is given the marks in a file.

use std::collections::HashSet;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use notify::event::{EventKind, ModifyKind};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};

use crate::state::hash;

/// Past this, naming each folder costs more than reading everything again.
const MOST_MARKS: usize = 100_000;

#[derive(Clone, Debug, Default)]
pub struct Marks {
    /// Folders to list again.
    folders: HashSet<u64>,
    /// Folders to forget with everything under them.
    trees: HashSet<u64>,
    all: bool,
}

impl Marks {
    /// A file or folder was written to.
    pub fn mark_written(&mut self, path: &Path) {
        self.folders.insert(hash(path));
        self.folders.extend(path.parent().map(hash));
        self.bound();
    }

    /// A name appeared, left or moved: what was known under it may now be something else.
    pub fn mark_replaced(&mut self, path: &Path) {
        self.trees.insert(hash(path));
        self.folders.extend(path.parent().map(hash));
        self.bound();
    }

    pub fn mark_everything(&mut self) {
        *self = Marks { all: true, ..Marks::default() };
    }

    fn bound(&mut self) {
        if self.all || self.folders.len() + self.trees.len() > MOST_MARKS {
            self.mark_everything();
        }
    }

    pub(crate) fn written(&self, path: &Path) -> bool {
        self.all || self.folders.contains(&hash(path))
    }

    pub(crate) fn replaced(&self, path: &Path) -> bool {
        self.all || self.trees.contains(&hash(path))
    }

    fn merge(&mut self, other: Marks) {
        if other.all {
            return self.mark_everything();
        }
        self.folders.extend(other.folders);
        self.trees.extend(other.trees);
        self.bound();
    }

    pub fn save(&self, file: &Path) -> io::Result<()> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut out = io::BufWriter::new(std::fs::File::create(file)?);
        out.write_all(&[u8::from(self.all)])?;
        out.write_all(&(self.folders.len() as u64).to_le_bytes())?;
        for mark in self.folders.iter().chain(&self.trees) {
            out.write_all(&mark.to_le_bytes())?;
        }
        out.flush()
    }

    /// A file that cannot be read says nothing, so everything is marked.
    pub fn load(file: &Path) -> Self {
        let everything = Marks { all: true, ..Marks::default() };
        let Ok(bytes) = std::fs::read(file) else { return everything };
        if bytes.len() < 9 || (bytes.len() - 9) % 8 != 0 || bytes[0] != 0 {
            return everything;
        }
        let folders = u64::from_le_bytes(bytes[1..9].try_into().expect("eight bytes")) as usize;
        let mut marks = bytes[9..].as_chunks::<8>().0.iter().map(|m| u64::from_le_bytes(*m));
        Marks { folders: marks.by_ref().take(folders).collect(), trees: marks.collect(), all: false }
    }

    fn take_in(&mut self, event: notify::Result<notify::Event>) {
        let Ok(event) = event else { return self.mark_everything() };
        if event.need_rescan() {
            if event.paths.is_empty() {
                return self.mark_everything();
            }
            // Events were dropped somewhere under these.
            event.paths.iter().for_each(|p| self.mark_replaced(p));
            return;
        }
        for path in &event.paths {
            match event.kind {
                EventKind::Access(_) => {}
                // Windows says "modified" of a folder for each change inside it: its tree stays.
                EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Metadata(_) | ModifyKind::Any) => self.mark_written(path),
                _ => self.mark_replaced(path),
            }
        }
    }
}

#[derive(Default)]
pub struct Watch {
    changes: Arc<Mutex<Marks>>,
    /// Given to a round that has not said it finished.
    taken: Marks,
    live: Vec<(PathBuf, RecommendedWatcher)>,
}

impl Watch {
    pub fn covers(&self, path: &Path) -> bool {
        self.live.iter().any(|(root, _)| path.starts_with(root))
    }

    /// Watches these folders and no other. What is under a newly watched one
    /// predates the watch, and is marked. Returns how many trees are watched.
    pub fn follow(&mut self, roots: &[PathBuf]) -> usize {
        let outermost: Vec<&PathBuf> = roots.iter().filter(|r| !roots.iter().any(|o| o != *r && r.starts_with(o))).collect();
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
                self.changes.lock().unwrap_or_else(|e| e.into_inner()).mark_replaced(root);
            }
        }
        self.live.retain(|(watched, _)| outermost.contains(&watched));
        self.live.len()
    }

    /// The marks a round starting now must honour: the new ones, and those of
    /// every earlier round that never said `done`.
    pub fn take(&mut self) -> &Marks {
        let new = std::mem::take(&mut *self.changes.lock().unwrap_or_else(|e| e.into_inner()));
        self.taken.merge(new);
        &self.taken
    }

    /// The round that took the marks read everything they named.
    pub fn done(&mut self) {
        self.taken = Marks::default();
    }
}
