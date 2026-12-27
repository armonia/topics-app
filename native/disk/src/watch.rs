//! What changed since the last round, as the system reports it.
//!
//! One watcher per watched folder: FSEvents on macOS, `ReadDirectoryChangesW` on
//! Windows. The watcher lives in a long-running process and must stay small
//! there: each mark goes to a journal on disk, and the round, a process of its
//! own, reads it back. Nothing about a folder is held here.

use std::collections::HashSet;
use std::fs::{File, OpenOptions};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use notify::event::{EventKind, ModifyKind};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};

use crate::record;

/// Past this, naming each folder costs more than reading everything again.
const MOST_MARKS: usize = 100_000;
/// Marks remembered so as not to write one twice in a row.
const RECENT: usize = 2_000;

/// A file or folder was written to.
const WRITTEN: u64 = 0;
/// A name appeared, left or moved: what was known under it may now be something else.
const REPLACED: u64 = 1;
const EVERYTHING: u64 = 2;

#[derive(Default)]
pub(crate) struct Changes {
    /// Folders to list again.
    folders: HashSet<PathBuf>,
    /// Folders to forget with everything under them.
    trees: HashSet<PathBuf>,
    all: bool,
}

impl Changes {
    pub(crate) fn mark(&mut self, kind: u64, path: PathBuf) {
        if self.all {
            return;
        }
        if kind == EVERYTHING {
            *self = Changes { all: true, ..Changes::default() };
            return;
        }
        self.folders.extend(path.parent().map(Path::to_path_buf));
        if kind == REPLACED {
            self.trees.insert(path);
        } else {
            self.folders.insert(path);
        }
        if self.folders.len() + self.trees.len() > MOST_MARKS {
            self.mark(EVERYTHING, PathBuf::new());
        }
    }

    /// The marks of a journal. One that cannot be read says nothing can be trusted.
    pub(crate) fn load(journal: &Path) -> Changes {
        let mut changes = Changes::default();
        let from = match File::open(journal) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return changes,
            Err(_) => {
                changes.mark(EVERYTHING, PathBuf::new());
                return changes;
            }
        };
        let mut from = BufReader::new(from);
        while !changes.all {
            let kind = match record::get(&mut from) {
                Ok(kind) => kind,
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => break,
                Err(_) => EVERYTHING,
            };
            match record::get_name(&mut from) {
                Ok(name) => changes.mark(kind, name.into()),
                Err(_) => changes.mark(EVERYTHING, PathBuf::new()),
            }
        }
        changes
    }

    /// True when what was known of this folder can no longer be trusted.
    pub(crate) fn stale(&self, path: &Path) -> bool {
        self.all || self.folders.contains(path) || (!self.trees.is_empty() && path.ancestors().any(|a| self.trees.contains(a)))
    }
}

/// The journal being written.
#[derive(Default)]
struct Journal {
    path: PathBuf,
    out: Option<File>,
    recent: HashSet<(u64, PathBuf)>,
    written: usize,
    /// A mark could not be written, or there were too many: nothing is trusted.
    lost: bool,
}

impl Journal {
    fn mark(&mut self, kind: u64, path: &Path) {
        if self.lost || self.recent.contains(&(kind, path.to_path_buf())) {
            return;
        }
        if kind == EVERYTHING || self.written >= MOST_MARKS {
            self.lost = true;
            return;
        }
        if self.append(kind, path).is_err() {
            self.lost = true;
            return;
        }
        self.written += 1;
        if self.recent.len() >= RECENT {
            self.recent.clear();
        }
        self.recent.insert((kind, path.to_path_buf()));
    }

    fn append(&mut self, kind: u64, path: &Path) -> io::Result<()> {
        if self.out.is_none() {
            self.out = Some(OpenOptions::new().create(true).append(true).open(&self.path)?);
        }
        let mut mark = Vec::new();
        record::put(&mut mark, kind)?;
        record::put_name(&mut mark, path.as_os_str())?;
        self.out.as_mut().map_or(Ok(()), |out| out.write_all(&mark))
    }

    fn take_in(&mut self, event: notify::Result<notify::Event>) {
        let Ok(event) = event else { return self.mark(EVERYTHING, Path::new("")) };
        if event.need_rescan() {
            if event.paths.is_empty() {
                return self.mark(EVERYTHING, Path::new(""));
            }
            // Events were dropped somewhere under these.
            event.paths.iter().for_each(|p| self.mark(REPLACED, p));
            return;
        }
        for path in &event.paths {
            match event.kind {
                EventKind::Access(_) => {}
                // Windows says "modified" of a folder for each change inside it: its tree stays.
                EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Metadata(_) | ModifyKind::Any) => self.mark(WRITTEN, path),
                _ => self.mark(REPLACED, path),
            }
        }
    }
}

/// Follows the changes under some folders and writes them down in `dir`.
pub struct Watch {
    dir: PathBuf,
    journal: Arc<Mutex<Journal>>,
    live: Vec<(PathBuf, RecommendedWatcher)>,
}

impl Watch {
    /// What an earlier watch wrote is dropped: nothing was watched in between.
    pub fn new(dir: &Path) -> Watch {
        let _ = std::fs::create_dir_all(dir);
        let path = dir.join("changes");
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(dir.join("changes.round"));
        Watch { dir: dir.to_path_buf(), journal: Arc::new(Mutex::new(Journal { path, ..Journal::default() })), live: Vec::new() }
    }

    fn journal(&self) -> std::sync::MutexGuard<'_, Journal> {
        self.journal.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Watches these folders and no other, and returns those it covers. What was
    /// kept of a folder that was not watched until now predates the watch.
    pub fn follow(&mut self, roots: &[PathBuf]) -> Vec<PathBuf> {
        let outermost: Vec<&PathBuf> = roots.iter().filter(|r| !roots.iter().any(|o| o != *r && r.starts_with(o))).collect();
        let mut added = Vec::new();
        for root in &outermost {
            if self.live.iter().any(|(watched, _)| watched == *root) {
                continue;
            }
            let journal = self.journal.clone();
            let handler = move |event| journal.lock().unwrap_or_else(|e| e.into_inner()).take_in(event);
            let Ok(mut watcher) = notify::recommended_watcher(handler) else { continue };
            // A folder that cannot be watched is read whole at every round.
            if watcher.watch(root, RecursiveMode::Recursive).is_ok() {
                self.live.push(((*root).clone(), watcher));
                added.push((*root).clone());
            }
        }
        self.live.retain(|(watched, _)| outermost.contains(&watched));
        for root in roots.iter().filter(|r| added.iter().any(|a| r.starts_with(a))) {
            let _ = std::fs::remove_file(record::file_of(&self.dir, root));
        }
        roots.iter().filter(|r| self.live.iter().any(|(w, _)| r.starts_with(w))).cloned().collect()
    }

    /// Hands the marks written so far to a round, and returns their file. Marks of
    /// a round that did not finish are still there, and these join them.
    pub fn hand_over(&mut self) -> PathBuf {
        let round = self.dir.join("changes.round");
        let mut journal = self.journal();
        journal.out = None;
        journal.recent.clear();
        journal.written = 0;
        let lost = std::mem::take(&mut journal.lost);
        let moved = (|| -> io::Result<()> {
            let mut out = OpenOptions::new().create(true).append(true).open(&round)?;
            match File::open(&journal.path) {
                Ok(from) => {
                    io::copy(&mut from.take(u64::MAX), &mut out)?;
                    std::fs::remove_file(&journal.path)?;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
            if lost {
                record::put(&mut out, EVERYTHING)?;
                record::put_name(&mut out, Path::new("").as_os_str())?;
            }
            Ok(())
        })();
        if moved.is_err() {
            journal.lost = true;
            // With no marks to read, the round must trust nothing.
            drop(journal);
            self.forget();
        }
        round
    }

    /// The round finished: its marks are used up.
    pub fn used_up(&self) {
        let _ = std::fs::remove_file(self.dir.join("changes.round"));
    }

    /// Drops what was kept of every folder.
    pub fn forget(&self) {
        let Ok(entries) = std::fs::read_dir(&self.dir) else { return };
        for entry in entries.flatten() {
            if entry.path().extension().is_some_and(|e| e == "folders") {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stale(changes: &Changes) -> Vec<&'static str> {
        ["/a", "/a/b", "/a/b/c", "/a/d"].into_iter().filter(|p| changes.stale(Path::new(p))).collect()
    }

    #[test]
    fn a_mark_forgets_the_folder_or_the_tree() {
        let dir = std::env::temp_dir().join(format!("topics-disk-journal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut watch = Watch::new(&dir);

        watch.journal().mark(WRITTEN, Path::new("/a/b/file"));
        let round = watch.hand_over();
        // The file itself and its folder; `/a` above it is as it was.
        assert_eq!(stale(&Changes::load(&round)), ["/a/b"]);

        // The round did not finish: its marks are still there beside the new ones.
        watch.journal().mark(REPLACED, Path::new("/a/d"));
        watch.hand_over();
        assert_eq!(stale(&Changes::load(&round)), ["/a", "/a/b", "/a/d"]);

        watch.used_up();
        watch.journal().mark(EVERYTHING, Path::new(""));
        watch.hand_over();
        assert_eq!(stale(&Changes::load(&round)).len(), 4);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
