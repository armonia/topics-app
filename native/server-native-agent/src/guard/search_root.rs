//! `search-root.ts`: where a native search may start. Links are followed one
//! component at a time with `lstat` and `readlink`, and every prefix is checked
//! against the protected areas BEFORE it is touched: on macOS opening another
//! app's folder raises a prompt, so `realpath` is not used on the target.

use std::collections::VecDeque;
use std::io::ErrorKind;

use super::js;
use crate::ports::ProtectedRoots;

/// Links followed at most, as the kernel does: past this a chain is a loop.
const MAX_LINKS: u32 = 32;
/// macOS reaches the data volume under a second spelling too.
const DATA_VOLUME: &str = "/System/Volumes/Data";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SearchRoot {
    Ok { root: String, home: String },
    Refused { reason: String, missing: bool },
}

enum Followed {
    Path(String),
    Refused,
    Missing,
    Unreadable,
}

fn without_data_volume(p: &str) -> Option<&str> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    p.strip_prefix(DATA_VOLUME).filter(|rest| rest.starts_with('/'))
}

fn follow_links(p: &str, stop: &dyn Fn(&str) -> bool) -> Followed {
    let abs = js::resolve(&[p]);
    let mut cur = "/".to_string();
    let mut rest: VecDeque<String> = abs.split('/').filter(|s| !s.is_empty()).map(str::to_string).collect();
    let mut hops = 0;
    // Components walked in all: a link's target may be long, and links repeat.
    let mut steps = 0u32;
    while let Some(part) = rest.pop_front() {
        steps += 1;
        if steps > 100_000 {
            return Followed::Unreadable;
        }
        if part == "." {
            continue;
        }
        // `cur` holds no links any more, so its parent is the real one.
        if part == ".." {
            cur = js::dirname(&cur);
            continue;
        }
        let next = js::join(&[&cur, &part]);
        if stop(&next) || without_data_volume(&next).is_some_and(stop) {
            return Followed::Refused;
        }
        let link = match std::fs::symlink_metadata(&next) {
            Ok(meta) => meta.file_type().is_symlink(),
            Err(error) => return if error.kind() == ErrorKind::NotFound { Followed::Missing } else { Followed::Unreadable },
        };
        if !link {
            cur = next;
            continue;
        }
        hops += 1;
        if hops > MAX_LINKS {
            return Followed::Unreadable;
        }
        let Ok(target) = std::fs::read_link(&next) else { return Followed::Unreadable };
        let target = target.to_string_lossy().into_owned();
        if target.is_empty() {
            return Followed::Missing;
        }
        // A relative target continues from the folder that holds the link.
        if js::is_absolute(&target) {
            cur = "/".to_string();
        }
        for component in target.split('/').filter(|s| !s.is_empty()).rev() {
            rest.push_front(component.to_string());
        }
    }
    Followed::Path(cur)
}

fn real_or_self(p: &str) -> String {
    js::realpath(p).unwrap_or_else(|| js::resolve(&[p]))
}

fn is_inside_dir(candidate: &str, dir: &str) -> bool {
    let rel = js::relative(dir, candidate);
    rel.is_empty() || (rel != ".." && !rel.starts_with("../"))
}

pub fn resolve_search_root(workspace: &str, root: &str, protected: &dyn ProtectedRoots) -> SearchRoot {
    let refused = |reason: String| SearchRoot::Refused { reason, missing: false };
    let ws = real_or_self(workspace);
    // `homeDir()`: `process.env.HOME || homedir()`.
    let home = std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(std::env::home_dir)
        .map(|h| real_or_self(&h.to_string_lossy()))
        .unwrap_or_default();
    match follow_links(root, &|prefix| protected.is_protected_root(prefix, &ws, &home)) {
        Followed::Refused => refused(format!("another app's private data, not searched: {root}")),
        Followed::Missing => SearchRoot::Refused { reason: format!("no such folder: {root}"), missing: true },
        Followed::Unreadable => refused(format!("cannot read: {root}")),
        Followed::Path(path) if !is_inside_dir(&path, &ws) => refused(format!("outside the workspace once its links are followed: {root}")),
        Followed::Path(path) => SearchRoot::Ok { root: path, home },
    }
}
