//! `server/services/worktree-root-ledger.ts`: what Topics made under a worktree
//! root, and the quarantine a folder waits in before it is deleted.

use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde_json::json;
use topics_server_core::js;
use topics_server_files::paths;

use super::owner::{canonical_path, iso_ms, now_ms};

pub const ROOT_SENTINEL_FILE: &str = ".topics-worktree-root";
pub const OWNED_DIR: &str = ".topics-owned";
pub const QUARANTINE_DIR: &str = ".quarantine";

const DAY_MS: i64 = 24 * 3_600_000;

/// `false` when it exists OR when nobody can tell.
pub fn surely_absent(path: &Path) -> bool {
    matches!(path.symlink_metadata(), Err(error) if error.kind() == ErrorKind::NotFound)
}

pub fn has_root_sentinel(root: &Path) -> bool {
    root.join(ROOT_SENTINEL_FILE).symlink_metadata().is_ok_and(|m| m.is_file())
}

pub fn write_root_sentinel(root: &Path) -> bool {
    let file = root.join(ROOT_SENTINEL_FILE);
    let line = format!("{}\n", json!({ "createdAt": js::iso_time(now_ms()) }));
    std::fs::create_dir_all(root).is_ok() && (file.exists() || std::fs::write(file, line).is_ok())
}

/// The two names of a folder exactly two levels under the root.
pub fn slug_and_name(root: &Path, path: &Path) -> Option<(String, String)> {
    let below = paths::below(path, root)?;
    let parts: Vec<String> = below.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
    let [slug, name] = parts.as_slice() else { return None };
    let plain = |part: &String| !part.is_empty() && !part.starts_with(['.', '_']);
    (plain(slug) && plain(name)).then(|| (slug.clone(), name.clone()))
}

fn marker_path(root: &Path, path: &Path) -> Option<PathBuf> {
    let (slug, name) = slug_and_name(root, path)?;
    Some(root.join(OWNED_DIR).join(slug).join(name))
}

/// Records that Topics made the folder. Best effort.
pub fn mark_folder_owned(root: &Path, path: &Path, worktree_id: &str, project_id: &str) -> bool {
    let Some(file) = marker_path(root, path) else { return false };
    if file.exists() {
        return true;
    }
    let line = format!("{}\n", json!({ "worktreeId": worktree_id, "projectId": project_id, "createdAt": js::iso_time(now_ms()) }));
    file.parent().is_some_and(|dir| std::fs::create_dir_all(dir).is_ok()) && std::fs::write(file, line).is_ok()
}

/// Any doubt is "no".
pub fn folder_owned(root: &Path, path: &Path) -> bool {
    marker_path(root, path).is_some_and(|file| file.symlink_metadata().is_ok_and(|m| m.is_file()))
}

pub fn forget_folder_owned(root: &Path, path: &Path) {
    if let Some(file) = marker_path(root, path) {
        // Nothing to forget is the common case.
        let _ = std::fs::remove_file(file);
    }
}

/// Moves a folder into the quarantine of its root. `None`: nothing happened.
pub fn quarantine_folder(root: &Path, path: &Path, now: i64) -> Option<PathBuf> {
    let (slug, name) = slug_and_name(root, path)?;
    let day = js::iso_time(now).get(..10)?.to_owned();
    let target = root.join(QUARANTINE_DIR).join(format!("{day}-{now}")).join(slug).join(name);
    if !surely_absent(&target) {
        return None;
    }
    std::fs::create_dir_all(target.parent()?).ok()?;
    std::fs::rename(path, &target).ok()?;
    forget_folder_owned(root, path);
    Some(target)
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuarantinedFolder {
    pub path: PathBuf,
    /// Where it came from.
    pub from: PathBuf,
    pub since_ms: i64,
}

/// `{day}-{ms}` is the moment; a bare `{day}` counts from the end of that day.
fn moved_at(dir: &str) -> Option<i64> {
    let day = dir.get(..10)?;
    let start = iso_ms(&format!("{day}T00:00:00.000Z"))?;
    let rest = &dir[10..];
    if rest.is_empty() {
        return Some(start + DAY_MS);
    }
    let stamp = rest.strip_prefix('-')?;
    (stamp.len() >= 10 && stamp.bytes().all(|b| b.is_ascii_digit())).then(|| stamp.parse().ok()).flatten()
}

fn names_in(dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect()
}

pub fn list_quarantine(root: &Path) -> Vec<QuarantinedFolder> {
    let base = root.join(QUARANTINE_DIR);
    let mut out = Vec::new();
    for day in names_in(&base) {
        let Some(since_ms) = moved_at(&day) else { continue };
        for slug in names_in(&base.join(&day)) {
            for name in names_in(&base.join(&day).join(&slug)) {
                out.push(QuarantinedFolder { path: base.join(&day).join(&slug).join(&name), from: root.join(&slug).join(&name), since_ms });
            }
        }
    }
    out
}

/// Deletes what has waited `days` days. A link is never followed nor deleted.
pub fn purge_quarantine(root: &Path, days: i64, now: i64) -> usize {
    let mut purged = 0;
    for folder in list_quarantine(root) {
        if now - folder.since_ms < days * DAY_MS || !folder.path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            continue;
        }
        if std::fs::remove_dir_all(&folder.path).is_err() {
            continue;
        }
        purged += 1;
        // Only an empty folder goes: `remove_dir` refuses the others.
        for dir in folder.path.ancestors().skip(1).take(2) {
            let _ = std::fs::remove_dir(dir);
        }
    }
    purged
}

pub fn find_quarantined(root: &Path, path: &Path) -> Option<QuarantinedFolder> {
    list_quarantine(root).into_iter().find(|q| q.path == path)
}

/// Back where it came from, unless that place is taken again.
pub fn restore_quarantined(root: &Path, path: &Path) -> Option<PathBuf> {
    let found = find_quarantined(root, path)?;
    if !surely_absent(&found.from) {
        return None;
    }
    std::fs::create_dir_all(found.from.parent()?).ok()?;
    std::fs::rename(&found.path, &found.from).ok()?;
    Some(found.from)
}

/// `quarantineGhostFolder`: a real folder with no `.git`, exactly two levels under
/// the root. `by_hand`: the person asking stands for the marker.
pub fn quarantine_ghost_folder(root: &Path, path: &Path, now: i64, by_hand: bool) -> Option<PathBuf> {
    let real_root = canonical_path(root);
    let real = canonical_path(path);
    slug_and_name(&real_root, &real)?;
    let plain_folder = path.symlink_metadata().is_ok_and(|m| m.is_dir());
    let parent_has_no_git = path.parent().is_some_and(|p| surely_absent(&p.join(".git")));
    if !plain_folder || !surely_absent(&path.join(".git")) || !parent_has_no_git || paths::real(path).ok()? != real {
        return None;
    }
    if !by_hand && !folder_owned(&real_root, &real) {
        return None;
    }
    quarantine_folder(&real_root, &real, now)
}

/// The roots Topics used before: read off its rows, each proven by its sentinel.
pub fn past_roots_from_rows<'a>(rows: impl IntoIterator<Item = &'a str>, slugs: &HashSet<String>) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for path in rows {
        let Some(slug_dir) = Path::new(path).parent() else { continue };
        let known = slug_dir.file_name().is_some_and(|slug| slugs.contains(slug.to_string_lossy().as_ref()));
        let Some(root) = slug_dir.parent().filter(|_| known) else { continue };
        if !out.iter().any(|r| r == root) && has_root_sentinel(root) {
            out.push(root.to_path_buf());
        }
    }
    out
}

/// `ownedWorktreeRoots`: the current root first, then the default one and the past ones.
pub fn owned_worktree_roots(current: &Path, default: &Path, past: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for root in [current.to_path_buf(), default.to_path_buf()].into_iter().chain(past).map(paths::resolve) {
        if !out.contains(&root) {
            out.push(root);
        }
    }
    out
}
