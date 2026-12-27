//! Weighs a folder by what it takes on disk.
//!
//! Two numbers per node. `bytes` is the weight with shared data counted ONCE:
//! an APFS clone or a hard link met a second time adds only what is its own.
//! `reclaim` is what removing the node gives back for certain: data another file
//! also holds is left out of it.
//!
//! One `Session` keeps what it has already met, so folders weighed one after the
//! other never count the same data twice. A round starts with `begin_round`.
//!
//! A disk has millions of folders, so none of them stays in memory: a round may
//! keep what each held in a file (`record`), and the next one reads it front to
//! back, taking from the disk only the folders a `Watch` marked.
//!
//! A tree of millions of files takes minutes: `read` walks it in short slices, so
//! the caller can stop or wait between two, and `scan` then only hands it over.
//!
//! What is not seen: blocks shared by Linux reflinks, and clones that were
//! modified after cloning and got a data stream of their own. And in a round that
//! reuses a folder: a clone made elsewhere changes how much of an old file is its
//! own without any event there, so `forget` from time to time.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use roaring::RoaringTreemap;

mod platform;
mod record;
mod watch;

pub use platform::lower_priority;
pub use watch::Watch;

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
pub struct Entry {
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

/// Where a session reads folders from: the disk, or a tree made up by a test.
pub trait Source: Send {
    fn volume_of(&self, path: &Path) -> Option<u64>;
    fn read_dir(&self, path: &Path, volume: u64) -> std::io::Result<Vec<Entry>>;
}

struct Disk;

impl Source for Disk {
    fn volume_of(&self, path: &Path) -> Option<u64> {
        platform::volume_of(path)
    }

    fn read_dir(&self, path: &Path, volume: u64) -> std::io::Result<Vec<Entry>> {
        platform::read_dir(path, volume)
    }
}

/// The shared data already charged: a compressed set of ids for each volume, a
/// couple of bytes each at worst and a bit where ids run together.
#[derive(Default)]
struct Seen(HashMap<u64, RoaringTreemap>);

impl Seen {
    /// True the first time.
    fn insert(&mut self, (volume, id): (u64, u64)) -> bool {
        self.0.entry(volume).or_default().insert(id)
    }
}

/// What a round keeps for the next one, and what of an earlier one it may trust.
#[derive(Clone, Debug, Default)]
pub struct Keep {
    /// Where the folders of each root are written.
    pub dir: PathBuf,
    /// The marks of what changed since those files were written, from `Watch::hand_over`.
    pub changes: PathBuf,
    /// The folders that were watched all along: only what is under them is taken from a file.
    pub watched: Vec<PathBuf>,
}

pub struct Session {
    source: Box<dyn Source>,
    seen: Seen,
    keep: Option<Keep>,
    changes: watch::Changes,
    round: Round,
    /// The root being walked, or walked and not yet taken by `scan`.
    walk: Option<Walk>,
}

impl Default for Session {
    fn default() -> Self {
        Session::reading(Box::new(Disk))
    }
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

/// A folder whose own files are weighed and whose folders are being walked.
struct Frame {
    path: PathBuf,
    node: Node,
    /// The folder's own blocks, as its parent listed them.
    own: (u64, u64),
    /// Files and folders under this one, shown or not.
    entries: u64,
    dirs: std::vec::IntoIter<Sub>,
}

struct Walk {
    root: PathBuf,
    volume: u64,
    /// The folders from the root down to where the walk is.
    stack: Vec<Frame>,
    earlier: Option<record::Reader>,
    later: Option<record::Writer>,
    /// Files with more names than have been met under this root.
    linked: HashMap<(u64, u64), Linked>,
    /// Data whose every name is under the root.
    whole_links: u64,
    node: Option<Node>,
}

/// The children of one folder held before the lightest are let go.
const CHILDREN_HELD: usize = 8;

fn rank(children: &mut Vec<Node>, top: usize) {
    children.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
    children.truncate(top);
}

/// Adds a child to its folder. Only the heaviest are kept, the totals hold them all.
fn hold(children: &mut Vec<Node>, child: Node, top: usize) {
    children.push(child);
    if children.len() > top.saturating_mul(CHILDREN_HELD).max(CHILDREN_HELD) {
        rank(children, top);
    }
}

impl Session {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reading(source: Box<dyn Source>) -> Self {
        Session { source, seen: Seen::default(), keep: None, changes: watch::Changes::default(), round: Round::default(), walk: None }
    }

    /// Before the first folder of a round. With `keep`, the round writes what each
    /// folder held, and takes from the earlier files what no mark says changed.
    pub fn begin_round(&mut self, keep: Option<Keep>) {
        self.changes = keep.as_ref().map(|k| watch::Changes::load(&k.changes)).unwrap_or_default();
        self.keep = keep;
        self.seen = Seen::default();
        self.walk = None;
        self.round = Round::default();
    }

    pub fn round(&self) -> Round {
        self.round
    }

    /// Walks the folders under `root` for about `slice`. True once there is nothing
    /// left to open; call again otherwise.
    pub fn read(&mut self, root: &Path, options: &Options, slice: Duration) -> bool {
        let started = Instant::now();
        // Looked at after one folder, so every call gets further; starting opens the root.
        let (mut walk, mut opened) = match self.walk.take() {
            Some(walk) if walk.root == root => (walk, false),
            _ => match self.start(root, options) {
                Some(walk) => (walk, true),
                // What cannot be read is said by `scan`.
                None => return true,
            },
        };
        while walk.node.is_none() {
            if opened && started.elapsed() >= slice {
                self.walk = Some(walk);
                return false;
            }
            self.step(&mut walk, options);
            opened = true;
        }
        self.walk = Some(walk);
        true
    }

    /// `None` when `root` itself cannot be read: not measured, never zero.
    pub fn scan(&mut self, root: &Path, options: &Options) -> Option<Node> {
        while !self.read(root, options, Duration::MAX) {}
        let walk = self.walk.take().filter(|w| w.root == root)?;
        walk.node
    }

    fn start(&mut self, root: &Path, options: &Options) -> Option<Walk> {
        let volume = self.source.volume_of(root)?;
        let trusted = |keep: &&Keep| keep.watched.iter().any(|w| root.starts_with(w));
        let mut walk = Walk {
            root: root.to_path_buf(),
            volume,
            stack: Vec::new(),
            earlier: self.keep.as_ref().filter(trusted).and_then(|k| record::Reader::open(&k.dir, root)),
            later: self.keep.as_ref().and_then(|k| record::Writer::create(&k.dir, root)),
            linked: HashMap::new(),
            whole_links: 0,
            node: None,
        };
        let name = root.file_name().unwrap_or(root.as_os_str()).to_string_lossy().into_owned();
        let frame = self.open(&mut walk, root.to_path_buf(), OsStr::new(""), name, (0, 0), options).ok()?;
        walk.stack.push(frame);
        self.close_finished(&mut walk, options);
        Some(walk)
    }

    /// Opens a folder: what it held, from the earlier round or the disk, and its own files weighed.
    fn open(&mut self, walk: &mut Walk, path: PathBuf, key: &OsStr, name: String, own: (u64, u64), options: &Options) -> std::io::Result<Frame> {
        let level = walk.stack.len();
        let keep = level < options.depth;
        let named = if keep { options.top } else { 0 };
        let kept = walk.earlier.as_mut().and_then(|r| r.take(level, key));
        let listing = match kept {
            Some(kept) if kept.named >= named && !self.changes.stale(&path) => {
                self.round.reused += 1;
                kept
            }
            _ => {
                let entries = self.source.read_dir(&path, walk.volume)?;
                self.round.listed += 1;
                Listing::new(entries, named)
            }
        };
        if let Some(later) = walk.later.as_mut() {
            later.folder(level, key, &listing);
        }

        let mut node = Node { name, dir: true, bytes: listing.bytes, reclaim: listing.reclaim, files: listing.files, ..Node::default() };
        if keep {
            node.children.extend(listing.heaviest.into_iter().map(|(name, bytes, reclaim)| Node {
                name: name.to_string_lossy().into_owned(),
                bytes,
                reclaim,
                files: 1,
                ..Node::default()
            }));
        }
        let mut entries = listing.files;
        for file in listing.shared {
            let first = self.seen.insert(file.id);
            if file.links > 1 {
                let linked = walk.linked.entry(file.id).or_insert(Linked { met: 0, links: file.links, bytes: file.bytes });
                linked.met += 1;
                // A file whose every name is under the root does go with it.
                if linked.met == linked.links {
                    walk.whole_links += linked.bytes;
                    walk.linked.remove(&file.id);
                }
            }
            let bytes = if first { file.bytes } else { file.own };
            node.bytes += bytes;
            node.reclaim += file.reclaim;
            node.files += 1;
            entries += 1;
            if keep {
                let name = file.name.map_or_else(String::new, |n| n.to_string_lossy().into_owned());
                hold(&mut node.children, Node { name, bytes, reclaim: file.reclaim, files: 1, ..Node::default() }, options.top);
            }
        }
        let mut dirs = listing.dirs;
        if !options.exclude.is_empty() {
            dirs.retain(|sub| !options.exclude.contains(&path.join(&sub.name)));
        }
        Ok(Frame { path, node, own, entries, dirs: dirs.into_iter() })
    }

    /// Opens the next folder of the walk, then closes those with nothing left.
    fn step(&mut self, walk: &mut Walk, options: &Options) {
        let Some(sub) = walk.stack.last_mut().and_then(|f| f.dirs.next()) else { return self.close_finished(walk, options) };
        let level = walk.stack.len() - 1;
        let path = walk.stack[level].path.join(&sub.name);
        let name = sub.name.to_string_lossy().into_owned();
        let opened = if is_closed(&path, &name, options.closed) {
            Err(std::io::ErrorKind::PermissionDenied.into())
        } else {
            self.open(walk, path, &sub.name, name.clone(), (sub.bytes, sub.reclaim), options)
        };
        match opened {
            Ok(frame) => walk.stack.push(frame),
            // Gone between the listing and now: nothing to report.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => add(&mut walk.stack[level], Node { name, dir: true, unreadable: 1, ..Node::default() }, level < options.depth, options.top),
        }
        self.close_finished(walk, options);
    }

    fn close_finished(&mut self, walk: &mut Walk, options: &Options) {
        while walk.stack.last().is_some_and(|f| f.dirs.len() == 0) {
            let Some(Frame { mut node, own, entries, .. }) = walk.stack.pop() else { return };
            let level = walk.stack.len();
            rank(&mut node.children, options.top);
            if level < options.depth {
                node.rest_count = entries - node.children.len() as u64;
                node.rest_bytes = node.bytes - node.children.iter().map(|c| c.bytes).sum::<u64>();
            }
            match walk.stack.last_mut() {
                Some(parent) => {
                    // The folder's own blocks: a tree of many small folders holds many of them.
                    node.bytes += own.0;
                    node.reclaim += own.1;
                    add(parent, node, level - 1 < options.depth, options.top);
                }
                None => {
                    node.reclaim += walk.whole_links;
                    walk.node = Some(node);
                    walk.earlier = None;
                    if let Some(later) = walk.later.take() {
                        later.finish();
                    }
                }
            }
        }
    }
}

fn add(parent: &mut Frame, child: Node, keep: bool, top: usize) {
    parent.node.bytes += child.bytes;
    parent.node.reclaim += child.reclaim;
    parent.node.files += child.files;
    parent.node.unreadable += child.unreadable;
    parent.entries += 1;
    if keep {
        hold(&mut parent.node.children, child, top);
    }
}

fn is_closed(path: &Path, name: &str, closed: &[String]) -> bool {
    let name = name.to_lowercase();
    closed.iter().any(|c| match c.strip_prefix('*') {
        Some(suffix) => name.ends_with(suffix),
        None => path == Path::new(c),
    })
}
