//! Weighs folders by what they take on disk.
//!
//! Two numbers per node. `bytes` is the weight with shared data counted ONCE:
//! an APFS clone or a hard link met a second time adds only what is its own.
//! `reclaim` is what removing the node gives back for certain: data another file
//! also holds is left out of it.
//!
//! A `Round` weighs the roots of a plan one after the other, so they never count
//! the same data twice. A disk holds millions of folders, so none is kept in
//! memory: the walk goes depth first, and what each folder held is written to a
//! state file as it is met. The next round reads that file alongside the walk and
//! opens only the folders the system says changed (`Watch`, `Marks`). The state
//! file and the walk list sub folders in the same order, so both are read once.
//!
//! The walk stops between two folders when its slice is over, so the caller can
//! stop or wait.
//!
//! What is not seen: blocks shared by Linux reflinks, and clones that were
//! modified after cloning and got a data stream of their own. And in a round that
//! reuses a folder: a clone made elsewhere changes how much of an old file is its
//! own without any event there, so read everything from time to time.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

mod platform;
mod seen;
mod state;
mod watch;

pub use platform::lower_priority;
pub use seen::Seen;
pub use watch::{Marks, Watch};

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
    pub name: OsString,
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

/// A file whose data another name may hold: who is charged for it is decided at each round.
#[derive(Debug, PartialEq)]
pub(crate) struct Shared {
    pub name: Option<OsString>,
    pub id: (u64, u64),
    pub bytes: u64,
    pub reclaim: u64,
    pub own: u64,
    pub links: u64,
}

/// A name and its weight: a heavy file, or a sub folder with its own blocks.
#[derive(Debug, PartialEq)]
pub(crate) struct Item {
    pub name: OsString,
    pub bytes: u64,
    pub reclaim: u64,
}

/// What a folder held when it was read, as small as a later round allows.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Listing {
    /// The files that are nobody else's, added up.
    pub bytes: u64,
    pub reclaim: u64,
    pub files: u64,
    /// The heaviest of them by name, and how many were asked for: zero keeps no name.
    pub heaviest: Vec<Item>,
    pub named: usize,
    pub shared: Vec<Shared>,
    pub dirs: Vec<Item>,
}

impl Listing {
    fn new(entries: Vec<Entry>, named: usize) -> Self {
        let mut listing = Listing { named, ..Listing::default() };
        for entry in entries {
            if entry.skip {
            } else if entry.dir {
                listing.dirs.push(Item { name: entry.name, bytes: entry.bytes, reclaim: entry.reclaim });
            } else if let Some(id) = entry.shared {
                let name = (named > 0).then_some(entry.name);
                listing.shared.push(Shared { name, id, bytes: entry.bytes, reclaim: entry.reclaim, own: entry.own, links: entry.links });
            } else {
                listing.bytes += entry.bytes;
                listing.reclaim += entry.reclaim;
                listing.files += 1;
                if named > 0 {
                    listing.heaviest.push(Item { name: entry.name, bytes: entry.bytes, reclaim: entry.reclaim });
                }
            }
        }
        listing.heaviest.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
        listing.heaviest.truncate(named);
        // The order decides who is charged for shared data: the same on every round.
        listing.shared.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
        // The order of the walk, and of the records in the state file.
        listing.dirs.sort_by(|a, b| a.name.cmp(&b.name));
        listing
    }
}

/// One tree to weigh.
#[derive(Clone, Debug, Default)]
pub struct Root {
    pub path: PathBuf,
    /// Folders weighed on their own, skipped here so nothing is counted twice.
    pub exclude: Vec<PathBuf>,
    /// Whether an earlier round's state can stand for the folders with no mark:
    /// true only where every change since then was watched.
    pub reuse: bool,
}

#[derive(Clone, Debug, Default)]
pub struct Plan {
    pub roots: Vec<Root>,
    /// Folders not to be entered, said as unreadable: a path, or `*suffix` of a name in lower case.
    pub closed: Vec<String>,
    /// How many levels of children are kept.
    pub depth: usize,
    /// How many children each node keeps.
    pub top: usize,
    /// Where each root's folders are written for the next round. `None` keeps nothing.
    pub state: Option<PathBuf>,
    /// What changed since the state was written.
    pub marks: Marks,
    /// When the round this one takes up again began: what it had read stands, and is
    /// not read again. The marks of a watch born later must not be given with it.
    pub since: Option<SystemTime>,
}

/// Folders read from the disk, and folders taken from an earlier round.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Counts {
    pub listed: u64,
    pub reused: u64,
}

/// A folder being walked: what it has added up, and what is left to open.
struct Frame {
    path: PathBuf,
    node: Node,
    dirs: std::vec::IntoIter<Item>,
    /// The folder's own blocks, as its parent listed them.
    own: (u64, u64),
    /// Files and folders directly under this one, shown or not.
    entries: u64,
    /// The old state holds this folder, and the reader stands among its sub folders.
    old: bool,
    /// Under a folder that was replaced: nothing known about it stands.
    replaced: bool,
}

struct Linked {
    met: u64,
    links: u64,
    bytes: u64,
}

struct Walking {
    root: PathBuf,
    stack: Vec<Frame>,
    old: Option<state::Reader>,
    new: Option<state::Writer>,
    reuse: bool,
    volume: u64,
    /// Files with other names still to be met. Only the root can tell.
    linked: HashMap<(u64, u64), Linked>,
    /// What goes with the root because every name of it is under the root.
    freed: u64,
}

pub struct Round {
    plan: Plan,
    next: usize,
    walking: Option<Walking>,
    seen: Seen,
    counts: Counts,
}

/// What a slice ended: the roots read whole in it, by their place in the plan.
#[derive(Debug, Default)]
pub struct Step {
    /// `None` when the root itself cannot be read: not measured, never zero.
    pub finished: Vec<(usize, Option<Node>)>,
    pub done: bool,
}

impl Round {
    pub fn new(mut plan: Plan) -> Self {
        if let Some(dir) = &plan.state {
            if let Some(since) = plan.since {
                for root in &mut plan.roots {
                    root.reuse |= state::resume(dir, &root.path, since);
                }
            }
            state::prune(dir, plan.roots.iter().map(|r| r.path.as_path()));
        }
        Round { plan, next: 0, walking: None, seen: Seen::default(), counts: Counts::default() }
    }

    pub fn counts(&self) -> Counts {
        self.counts
    }

    /// Walks for about `slice`. At least one folder is opened or closed by each call.
    pub fn step(&mut self, slice: Duration) -> Step {
        let started = Instant::now();
        let mut step = Step::default();
        loop {
            if self.walking.is_none() {
                if self.next == self.plan.roots.len() {
                    step.done = true;
                    return step;
                }
                self.walking = self.start();
                if self.walking.is_none() {
                    step.finished.push((self.next, None));
                    self.next += 1;
                }
            } else if let Some(node) = self.advance() {
                step.finished.push((self.next, Some(node)));
                self.next += 1;
            }
            if started.elapsed() >= slice {
                step.done = self.walking.is_none() && self.next == self.plan.roots.len();
                return step;
            }
        }
    }

    /// Every root at once.
    pub fn finish(&mut self) -> Vec<Option<Node>> {
        self.step(Duration::MAX).finished.into_iter().map(|(_, node)| node).collect()
    }

    fn start(&mut self) -> Option<Walking> {
        let root = &self.plan.roots[self.next];
        let volume = platform::volume_of(&root.path)?;
        let path = root.path.clone();
        let reuse = root.reuse;
        let mut old = self.plan.state.as_deref().and_then(|dir| state::Reader::open(dir, &path));
        let new = self.plan.state.as_deref().and_then(|dir| state::Writer::create(dir, &path).map_err(|e| state::lost(dir, &path, &e)).ok());
        let has_old = old.as_mut().is_some_and(state::Reader::enter_root);
        let replaced = path.ancestors().any(|a| self.plan.marks.replaced(a));
        let mut walking = Walking { root: path.clone(), stack: Vec::new(), old, new, reuse, volume, linked: HashMap::new(), freed: 0 };
        let name = path.file_name().unwrap_or(path.as_os_str()).to_os_string();
        let frame = match self.enter(&mut walking, path, &name, (0, 0), has_old, replaced, 0) {
            Ok(frame) => frame,
            Err(e) => {
                if let Some(dir) = &self.plan.state {
                    state::lost(dir, &walking.root, &e);
                }
                return None;
            }
        };
        walking.stack.push(frame);
        Some(walking)
    }

    /// Opens a folder: takes its listing, charges it its shared data and records it.
    /// On failure the old record, if any, has been passed over.
    #[allow(clippy::too_many_arguments)]
    fn enter(&mut self, walking: &mut Walking, path: PathBuf, name: &std::ffi::OsStr, own: (u64, u64), has_old: bool, replaced: bool, level: usize) -> std::io::Result<Frame> {
        let keep = level < self.plan.depth;
        let named = if keep { self.plan.top } else { 0 };
        let replaced = replaced || self.plan.marks.replaced(&path);
        let kept = if has_old { walking.old.as_mut().and_then(state::Reader::listing) } else { None };
        // A state that stops making sense is dropped whole: the rest is read from the disk.
        let mut has_old = has_old;
        if has_old && kept.is_none() {
            walking.old = None;
            has_old = false;
        }
        let stands = walking.reuse && !replaced && !self.plan.marks.written(&path);
        let listing = match kept.filter(|k| stands && k.named >= named) {
            Some(kept) => {
                self.counts.reused += 1;
                kept
            }
            None => match platform::read_dir(&path, walking.volume) {
                Ok(entries) => {
                    self.counts.listed += 1;
                    Listing::new(entries, named)
                }
                Err(e) => {
                    if has_old {
                        walking.pass_over();
                    }
                    return Err(e);
                }
            },
        };
        let recorded = walking.new.as_mut().map(|w| w.enter(if level == 0 { "".as_ref() } else { name }, &listing));
        if let Some(Err(e)) = recorded {
            walking.lose(self.plan.state.as_deref(), &e);
        }

        let mut node = Node { name: name.to_string_lossy().into_owned(), dir: true, bytes: listing.bytes, reclaim: listing.reclaim, files: listing.files, ..Node::default() };
        if keep {
            node.children.extend(listing.heaviest.iter().map(|file| Node {
                name: file.name.to_string_lossy().into_owned(),
                bytes: file.bytes,
                reclaim: file.reclaim,
                files: 1,
                ..Node::default()
            }));
        }
        let mut entries = listing.files;
        for file in &listing.shared {
            let first = self.seen.insert(file.id);
            if file.links > 1 {
                let linked = walking.linked.entry(file.id).or_insert(Linked { met: 0, links: file.links, bytes: file.bytes });
                linked.met += 1;
                // Forgotten once every name was met: a store of hard links does not stay in memory.
                if linked.met == linked.links {
                    walking.freed += linked.bytes;
                    walking.linked.remove(&file.id);
                }
            }
            let bytes = if first { file.bytes } else { file.own };
            node.bytes += bytes;
            node.reclaim += file.reclaim;
            node.files += 1;
            entries += 1;
            if keep {
                let name = file.name.as_ref().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
                node.children.push(Node { name, bytes, reclaim: file.reclaim, files: 1, ..Node::default() });
                // A folder of many shared files must not hold them all to show a few.
                if node.children.len() > 2 * self.plan.top + 16 {
                    heaviest_first(&mut node.children, self.plan.top);
                }
            }
        }
        Ok(Frame { path, node, dirs: listing.dirs.into_iter(), own, entries, old: has_old, replaced })
    }

    /// One folder opened or closed. The root's node once it is closed.
    fn advance(&mut self) -> Option<Node> {
        let mut walking = self.walking.take()?;
        let level = walking.stack.len();
        let frame = walking.stack.last_mut().expect("a walk has its root");
        match frame.dirs.next() {
            Some(sub) => {
                let path = frame.path.join(&sub.name);
                if !self.plan.roots[self.next].exclude.contains(&path) {
                    let has_old = frame.old && walking.old.as_mut().is_some_and(|r| r.child(&sub.name));
                    let replaced = frame.replaced;
                    let listed = if is_closed(&path, &sub.name.to_string_lossy(), &self.plan.closed) {
                        if has_old {
                            if walking.old.as_mut().and_then(state::Reader::listing).is_some() {
                                walking.pass_over();
                            } else {
                                walking.old = None;
                            }
                        }
                        Err(std::io::ErrorKind::PermissionDenied.into())
                    } else {
                        self.enter(&mut walking, path, &sub.name, (sub.bytes, sub.reclaim), has_old, replaced, level)
                    };
                    match listed {
                        Ok(child) => walking.stack.push(child),
                        // Gone between the listing and now: nothing to report.
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(_) => {
                            let name = sub.name.to_string_lossy().into_owned();
                            let parent = walking.stack.last_mut().expect("the parent");
                            self.fold(parent, Node { name, dir: true, unreadable: 1, ..Node::default() }, level - 1);
                        }
                    }
                }
                self.walking = Some(walking);
                None
            }
            None => {
                let mut frame = walking.stack.pop().expect("a walk has its root");
                if let Some(Err(e)) = walking.new.as_mut().map(state::Writer::leave) {
                    walking.lose(self.plan.state.as_deref(), &e);
                }
                if frame.old && walking.old.as_mut().is_some_and(|r| !r.leave()) {
                    walking.old = None;
                }
                let level = walking.stack.len();
                heaviest_first(&mut frame.node.children, self.plan.top);
                if level < self.plan.depth {
                    frame.node.rest_count = frame.entries - frame.node.children.len() as u64;
                    frame.node.rest_bytes = frame.node.bytes - frame.node.children.iter().map(|c| c.bytes).sum::<u64>();
                }
                match walking.stack.last_mut() {
                    Some(parent) => {
                        // The folder's own blocks: a tree of many small folders holds many of them.
                        frame.node.bytes += frame.own.0;
                        frame.node.reclaim += frame.own.1;
                        self.fold(parent, frame.node, level - 1);
                        self.walking = Some(walking);
                        None
                    }
                    None => {
                        // A file whose every name is under the root does go with it.
                        frame.node.reclaim += walking.freed;
                        // Closed first: not every system replaces a file that is open.
                        walking.old = None;
                        if let Some(Err(e)) = walking.new.take().map(state::Writer::commit) {
                            walking.lose(self.plan.state.as_deref(), &e);
                        }
                        Some(frame.node)
                    }
                }
            }
        }
    }

    fn fold(&self, parent: &mut Frame, child: Node, level: usize) {
        parent.node.bytes += child.bytes;
        parent.node.reclaim += child.reclaim;
        parent.node.files += child.files;
        parent.node.unreadable += child.unreadable;
        parent.entries += 1;
        if level < self.plan.depth {
            parent.node.children.push(child);
            if parent.node.children.len() > 2 * self.plan.top + 16 {
                heaviest_first(&mut parent.node.children, self.plan.top);
            }
        }
    }
}

impl Walking {
    /// The new state cannot be written, so the old one must not stand for it.
    fn lose(&mut self, state: Option<&Path>, error: &std::io::Error) {
        self.new = None;
        if let Some(dir) = state {
            state::lost(dir, &self.root, error);
        }
    }

    /// Leaves behind the old record whose listing was just taken, with all under it.
    fn pass_over(&mut self) {
        if self.old.as_mut().is_some_and(|r| !r.leave()) {
            self.old = None;
        }
    }
}

fn heaviest_first(nodes: &mut Vec<Node>, top: usize) {
    nodes.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
    nodes.truncate(top);
}

fn is_closed(path: &Path, name: &str, closed: &[String]) -> bool {
    let name = name.to_lowercase();
    closed.iter().any(|c| match c.strip_prefix('*') {
        Some(suffix) => name.ends_with(suffix),
        None => path == Path::new(c),
    })
}
