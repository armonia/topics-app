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
//! What is not seen: blocks shared by Linux reflinks, and clones that were
//! modified after cloning and got a data stream of their own.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

mod platform;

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

#[derive(Default)]
pub struct Session {
    seen: HashSet<(u64, u64)>,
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

    /// `None` when `root` itself cannot be read: not measured, never zero.
    pub fn scan(&mut self, root: &Path, options: &Options) -> Option<Node> {
        let volume = platform::volume_of(root)?;
        let entries = platform::read_dir(root, volume).ok()?;
        let name = root.file_name().unwrap_or(root.as_os_str()).to_string_lossy().into_owned();
        let mut linked = HashMap::new();
        let mut node = self.weigh(root, name, entries, volume, options, &mut linked, 0);
        // A file whose every name is under the root does go with it. Only the root can tell.
        node.reclaim += linked.values().filter(|l: &&Linked| l.met == l.links).map(|l| l.bytes).sum::<u64>();
        Some(node)
    }

    #[allow(clippy::too_many_arguments)]
    fn weigh(&mut self, path: &Path, name: String, mut entries: Vec<Entry>, volume: u64, options: &Options, linked: &mut HashMap<(u64, u64), Linked>, level: usize) -> Node {
        let mut node = Node { name, dir: true, ..Node::default() };
        // The order decides who is charged for shared data: the same on every round.
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        for entry in entries {
            if entry.skip {
                continue;
            }
            let child = if entry.dir {
                let child_path = path.join(&entry.name);
                if options.exclude.contains(&child_path) {
                    continue;
                }
                let child_name = entry.name.to_string_lossy().into_owned();
                let listed = if is_closed(&child_path, &child_name, options.closed) {
                    Err(std::io::ErrorKind::PermissionDenied.into())
                } else {
                    platform::read_dir(&child_path, volume)
                };
                match listed {
                    Ok(inside) => {
                        let mut child = self.weigh(&child_path, child_name, inside, volume, options, linked, level + 1);
                        // The folder's own blocks: a tree of many small folders holds many of them.
                        child.bytes += entry.bytes;
                        child.reclaim += entry.reclaim;
                        child
                    }
                    // Gone between the listing and now: nothing to report.
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(_) => Node { name: child_name, dir: true, unreadable: 1, ..Node::default() },
                }
            } else {
                let first = entry.shared.map_or(true, |id| self.seen.insert(id));
                if let (Some(id), true) = (entry.shared, entry.links > 1) {
                    linked.entry(id).or_insert(Linked { met: 0, links: entry.links, bytes: entry.bytes }).met += 1;
                }
                Node {
                    name: if level < options.depth { entry.name.to_string_lossy().into_owned() } else { String::new() },
                    bytes: if first { entry.bytes } else { entry.own },
                    reclaim: entry.reclaim,
                    files: 1,
                    ..Node::default()
                }
            };
            node.bytes += child.bytes;
            node.reclaim += child.reclaim;
            node.files += child.files;
            node.unreadable += child.unreadable;
            if level < options.depth {
                node.children.push(child);
            }
        }
        node.children.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
        node.children.truncate(options.top);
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
