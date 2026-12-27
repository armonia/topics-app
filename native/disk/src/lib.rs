//! Weighs a folder by what it takes on disk.
//!
//! Two numbers per node. `bytes` is the weight with shared data counted ONCE:
//! an APFS clone or a hard link met a second time adds only what is its own.
//! `reclaim` is what removing the node gives back for certain: data another file
//! also holds is left out of it.
//!
//! One `Session` keeps what it has already met, so folders weighed one after the
//! other never count the same data twice.
//!
//! After `watch`, a session keeps what each folder held and the next round reads
//! only the folders the system says changed. A round starts with `begin_round`.
//!
//! A tree of millions of files takes minutes: `read` walks it in short slices, so
//! the caller can stop or wait between two, and `scan` then only adds up.
//!
//! What is not seen: blocks shared by Linux reflinks, and clones that were
//! modified after cloning and got a data stream of their own. And in a round that
//! reuses a folder: a clone made elsewhere changes how much of an old file is its
//! own without any event there, so `forget` from time to time.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

mod platform;
mod watch;

pub use platform::lower_priority;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Node {
    pub name: String,
    pub dir: bool,
    pub bytes: u64,
    pub reclaim: u64,
    pub files: u64,
    /// Folders or files under here that could not be read: the weight is a floor.
    pub unreadable: u64,
    /// The heaviest children, down to the asked depth. The rest is in the totals only.
    pub children: Vec<Node>,
    /// How many files and folders are not among `children`, and what they weigh.
    pub rest_count: u64,
    pub rest_bytes: u64,
}

/// One file or folder as the platform reports it.
pub(crate) struct Entry {
    pub name: std::ffi::OsString,
    pub dir: bool,
    /// A link, or a mount of another volume: never followed, never weighed.
    pub skip: bool,
    pub bytes: u64,
    pub reclaim: u64,
    /// Identity of data more than one name may hold; `None` when it is this file's alone.
    pub shared: Option<(u64, u64)>,
    /// What a second holder of the same data still adds.
    pub own: u64,
    /// How many names the file has; 1 when the system does not say.
    pub links: u64,
}

struct Linked {
    met: u64,
    links: u64,
    bytes: u64,
}

/// A file whose data another name may hold: who is charged for it is decided at each round.
struct Shared {
    name: Option<OsString>,
    id: (u64, u64),
    bytes: u64,
    reclaim: u64,
    own: u64,
    links: u64,
}

struct Sub {
    name: OsString,
    bytes: u64,
    reclaim: u64,
}

/// What a folder held when it was read, as small as a later round allows.
#[derive(Default)]
struct Listing {
    /// The files that are nobody else's, added up.
    bytes: u64,
    reclaim: u64,
    files: u64,
    /// The heaviest of them by name, and how many were asked for: zero keeps no name.
    heaviest: Vec<(OsString, u64, u64)>,
    named: usize,
    shared: Vec<Shared>,
    dirs: Vec<Sub>,
    /// Read for the round under way by `read`: not one taken from an earlier round.
    fresh: bool,
}

impl Listing {
    fn new(entries: Vec<Entry>, named: usize) -> Self {
        let mut listing = Listing { named, ..Listing::default() };
        for entry in entries {
            if entry.skip {
            } else if entry.dir {
                listing.dirs.push(Sub { name: entry.name, bytes: entry.bytes, reclaim: entry.reclaim });
            } else if let Some(id) = entry.shared {
                let name = (named > 0).then_some(entry.name);
                listing.shared.push(Shared { name, id, bytes: entry.bytes, reclaim: entry.reclaim, own: entry.own, links: entry.links });
            } else {
                listing.bytes += entry.bytes;
                listing.reclaim += entry.reclaim;
                listing.files += 1;
                if named > 0 {
                    listing.heaviest.push((entry.name, entry.bytes, entry.reclaim));
                }
            }
        }
        listing.heaviest.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        listing.heaviest.truncate(named);
        listing.heaviest.shrink_to_fit();
        // The order decides who is charged for shared data: the same on every round.
        listing.shared.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
        listing.dirs.sort_by(|a, b| a.name.cmp(&b.name));
        listing
    }
}

/// Folders read from the disk, and folders taken from an earlier round.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Round {
    pub listed: u64,
    pub reused: u64,
}

#[derive(Default)]
pub struct Session {
    seen: HashSet<(u64, u64)>,
    /// What watched folders held, kept from one round to the next.
    cache: HashMap<PathBuf, Listing>,
    watchers: watch::Watchers,
    round: Round,
    /// Where `read` stopped: the tree, and the folders still to open with their level.
    pending: Option<(PathBuf, Vec<(PathBuf, usize)>)>,
}

pub struct Options<'a> {
    /// Folders weighed on their own, skipped here so nothing is counted twice.
    pub exclude: &'a [PathBuf],
    /// Folders not to be entered, said as unreadable: a path, or `*suffix` of a name in lower case.
    pub closed: &'a [String],
    /// How many levels of children are kept.
    pub depth: usize,
    /// How many children each node keeps.
    pub top: usize,
}

impl Session {
    pub fn new() -> Self {
        Self::default()
    }

    /// Follows changes under these folders, and no other, so that the next round
    /// reads only what changed there. Returns how many trees are watched.
    pub fn watch(&mut self, roots: &[PathBuf]) -> usize {
        let added = self.watchers.follow(roots);
        let watchers = &self.watchers;
        self.cache.retain(|path, _| watchers.covers(path) && !added.iter().any(|root| path.starts_with(root)));
        watchers.count()
    }

    /// Before the first folder of a round: takes in what changed since the last one.
    pub fn begin_round(&mut self) {
        let changes = std::mem::take(&mut *self.watchers.changes.lock().unwrap_or_else(|e| e.into_inner()));
        changes.apply(&mut self.cache);
        self.seen.clear();
        self.pending = None;
        self.round = Round::default();
    }

    /// The next round reads everything again.
    pub fn forget(&mut self) {
        self.cache.clear();
        self.pending = None;
    }

    pub fn round(&self) -> Round {
        self.round
    }

    /// Reads the folders under `root` for about `slice`, and keeps what it read.
    /// True once there is nothing left to open; call again otherwise.
    pub fn read(&mut self, root: &Path, options: &Options, slice: Duration) -> bool {
        let Some(volume) = platform::volume_of(root) else { return true };
        let started = Instant::now();
        let mut stack = match self.pending.take() {
            Some((at, stack)) if at == root => stack,
            _ => vec![(root.to_path_buf(), 0)],
        };
        while let Some((path, level)) = stack.pop() {
            let named = if level < options.depth { options.top } else { 0 };
            if self.cache.get(&path).is_none_or(|kept| kept.named < named) {
                // What cannot be read is left for `scan`, which says it.
                if let Ok(entries) = platform::read_dir(&path, volume) {
                    self.round.listed += 1;
                    let mut listing = Listing::new(entries, named);
                    listing.fresh = true;
                    self.cache.insert(path.clone(), listing);
                }
            }
            if let Some(listing) = self.cache.get(&path) {
                for sub in &listing.dirs {
                    let child = path.join(&sub.name);
                    if !options.exclude.contains(&child) && !is_closed(&child, &sub.name.to_string_lossy(), options.closed) {
                        stack.push((child, level + 1));
                    }
                }
            }
            // Looked at after one folder, so every call gets further.
            if started.elapsed() >= slice && !stack.is_empty() {
                self.pending = Some((root.to_path_buf(), stack));
                return false;
            }
        }
        true
    }

    /// `None` when `root` itself cannot be read: not measured, never zero.
    pub fn scan(&mut self, root: &Path, options: &Options) -> Option<Node> {
        let volume = platform::volume_of(root)?;
        let listing = self.listing(root, volume, options.depth > 0, options.top).ok()?;
        let name = root.file_name().unwrap_or(root.as_os_str()).to_string_lossy().into_owned();
        let mut linked = HashMap::new();
        let mut node = self.weigh(root, name, listing, volume, options, &mut linked, 0);
        // A file whose every name is under the root does go with it. Only the root can tell.
        node.reclaim += linked.values().filter(|l: &&Linked| l.met == l.links).map(|l| l.bytes).sum::<u64>();
        Some(node)
    }

    /// Taken out of the cache while it is weighed; `weigh` puts it back.
    fn listing(&mut self, path: &Path, volume: u64, names: bool, top: usize) -> std::io::Result<Listing> {
        let named = if names { top } else { 0 };
        if let Some(mut kept) = self.cache.remove(path) {
            if kept.named >= named {
                if !std::mem::take(&mut kept.fresh) {
                    self.round.reused += 1;
                }
                return Ok(kept);
            }
        }
        let entries = platform::read_dir(path, volume)?;
        self.round.listed += 1;
        Ok(Listing::new(entries, named))
    }

    #[allow(clippy::too_many_arguments)]
    fn weigh(&mut self, path: &Path, name: String, listing: Listing, volume: u64, options: &Options, linked: &mut HashMap<(u64, u64), Linked>, level: usize) -> Node {
        let keep = level < options.depth;
        let mut node = Node { name, dir: true, bytes: listing.bytes, reclaim: listing.reclaim, files: listing.files, ..Node::default() };
        if keep {
            node.children.extend(listing.heaviest.iter().map(|(name, bytes, reclaim)| Node {
                name: name.to_string_lossy().into_owned(),
                bytes: *bytes,
                reclaim: *reclaim,
                files: 1,
                ..Node::default()
            }));
        }
        // Files and folders under this one, shown or not.
        let mut entries = listing.files;
        for file in &listing.shared {
            let first = self.seen.insert(file.id);
            if file.links > 1 {
                linked.entry(file.id).or_insert(Linked { met: 0, links: file.links, bytes: file.bytes }).met += 1;
            }
            let bytes = if first { file.bytes } else { file.own };
            node.bytes += bytes;
            node.reclaim += file.reclaim;
            node.files += 1;
            entries += 1;
            if keep {
                let name = file.name.as_ref().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
                node.children.push(Node { name, bytes, reclaim: file.reclaim, files: 1, ..Node::default() });
            }
        }
        for sub in &listing.dirs {
            let child_path = path.join(&sub.name);
            if options.exclude.contains(&child_path) {
                continue;
            }
            let child_name = sub.name.to_string_lossy().into_owned();
            let listed = if is_closed(&child_path, &child_name, options.closed) {
                Err(std::io::ErrorKind::PermissionDenied.into())
            } else {
                self.listing(&child_path, volume, level + 1 < options.depth, options.top)
            };
            let child = match listed {
                Ok(inside) => {
                    let mut child = self.weigh(&child_path, child_name, inside, volume, options, linked, level + 1);
                    // The folder's own blocks: a tree of many small folders holds many of them.
                    child.bytes += sub.bytes;
                    child.reclaim += sub.reclaim;
                    child
                }
                // Gone between the listing and now: nothing to report.
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => Node { name: child_name, dir: true, unreadable: 1, ..Node::default() },
            };
            node.bytes += child.bytes;
            node.reclaim += child.reclaim;
            node.files += child.files;
            node.unreadable += child.unreadable;
            entries += 1;
            if keep {
                node.children.push(child);
            }
        }
        node.children.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
        node.children.truncate(options.top);
        if keep {
            node.rest_count = entries - node.children.len() as u64;
            node.rest_bytes = node.bytes - node.children.iter().map(|c| c.bytes).sum::<u64>();
        }
        if self.watchers.covers(path) {
            self.cache.insert(path.to_path_buf(), listing);
        }
        node
    }
}

fn is_closed(path: &Path, name: &str, closed: &[String]) -> bool {
    let name = name.to_lowercase();
    closed.iter().any(|c| match c.strip_prefix('*') {
        Some(suffix) => name.ends_with(suffix),
        None => path == Path::new(c),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mark_forgets_the_folder_or_the_tree() {
        let cache = || ["/a", "/a/b", "/a/b/c", "/a/d"].iter().map(|p| (PathBuf::from(p), ())).collect::<HashMap<_, _>>();
        let left = |changes: watch::Changes| {
            let mut cache = cache();
            changes.apply(&mut cache);
            let mut left: Vec<String> = cache.keys().map(|p| p.to_string_lossy().into_owned()).collect();
            left.sort();
            left
        };
        let mut written = watch::Changes::default();
        written.written(Path::new("/a/b/file"));
        assert_eq!(left(written), ["/a", "/a/b/c", "/a/d"]);
        let mut moved = watch::Changes::default();
        moved.replaced(Path::new("/a/b"));
        assert_eq!(left(moved), ["/a/d"]);
        let mut lost = watch::Changes::default();
        lost.everything();
        assert!(left(lost).is_empty());
    }
}
