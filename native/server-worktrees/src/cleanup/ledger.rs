//! `server/services/worktree-root-ledger.ts`: what Topics writes in its own root,
//! that is the sentinel, the marker of each folder it made, and the quarantine.

use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;
use serde_json::{json, Map, Value};
use topics_server_core::js;
use topics_server_files::paths;

use super::disk::{parse_date, surely_absent, DAY_MS};

pub const ROOT_SENTINEL_FILE: &str = ".topics-worktree-root";
const OWNED_DIR: &str = ".topics-owned";
const QUARANTINE_DIR: &str = ".quarantine";

fn is_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
}

pub fn has_root_sentinel(root: &Path) -> bool {
    is_file(&root.join(ROOT_SENTINEL_FILE))
}

/// Marks a folder as a worktree root; false when it could not be written.
pub fn write_root_sentinel(root: &Path, now_ms: i64) -> bool {
    let file = root.join(ROOT_SENTINEL_FILE);
    let write = || {
        fs::create_dir_all(root)?;
        if file.exists() { Ok(()) } else { fs::write(&file, format!("{}\n", json!({ "createdAt": js::iso_time(now_ms) }))) }
    };
    write().is_ok()
}

/// `{root}/{slug}/{name}`, or `None` for anything that is not two levels down.
pub fn slug_and_name(root: &Path, path: &Path) -> Option<(String, String)> {
    let below = paths::below(path, root)?;
    let mut parts = below.components().map(|c| match c {
        Component::Normal(part) => Some(part.to_string_lossy().into_owned()).filter(|p| !p.starts_with(['.', '_'])),
        _ => None,
    });
    let found = (parts.next()??, parts.next()??);
    parts.next().is_none().then_some(found)
}

fn marker_path(root: &Path, path: &Path) -> Option<PathBuf> {
    let (slug, name) = slug_and_name(root, path)?;
    Some(root.join(OWNED_DIR).join(slug).join(name))
}

pub fn mark_folder_owned(root: &Path, path: &Path, worktree_id: Option<&str>, project_id: Option<&str>, now_ms: i64) -> bool {
    let Some(file) = marker_path(root, path) else { return false };
    if file.exists() {
        return true;
    }
    let mut info = Map::new();
    for (key, value) in [("worktreeId", worktree_id), ("projectId", project_id)] {
        if let Some(value) = value {
            info.insert(key.into(), json!(value));
        }
    }
    info.insert("createdAt".into(), json!(js::iso_time(now_ms)));
    let folder = file.parent().unwrap_or(root);
    fs::create_dir_all(folder).and_then(|()| fs::write(&file, format!("{}\n", Value::Object(info)))).is_ok()
}

pub fn folder_owned(root: &Path, path: &Path) -> bool {
    marker_path(root, path).is_some_and(|file| is_file(&file))
}

pub fn forget_folder_owned(root: &Path, path: &Path) {
    if let Some(file) = marker_path(root, path) {
        let _ = fs::remove_file(file);
    }
}

/// Moves a folder aside under the root; `None` when nothing moved.
pub fn quarantine_folder(root: &Path, path: &Path, now_ms: i64) -> Option<PathBuf> {
    let (slug, name) = slug_and_name(root, path)?;
    let day = js::iso_time(now_ms);
    let target = root.join(QUARANTINE_DIR).join(format!("{}-{now_ms}", day.get(..10)?)).join(slug).join(name);
    if !surely_absent(&target) {
        return None;
    }
    fs::create_dir_all(target.parent()?).ok()?;
    fs::rename(path, &target).ok()?;
    forget_folder_owned(root, path);
    Some(target)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuarantinedFolder {
    pub path: String,
    pub from: String,
    pub since_ms: i64,
}

/// When a quarantine folder was filled; an old one, named by the day alone, counts
/// from the end of that day.
fn moved_at(dir: &str) -> Option<i64> {
    let day = dir.get(..10)?;
    let bytes = day.as_bytes();
    let shaped = bytes.iter().enumerate().all(|(i, b)| if i == 4 || i == 7 { *b == b'-' } else { b.is_ascii_digit() });
    if !shaped {
        return None;
    }
    if dir.len() == 10 {
        return Some(parse_date(day)? + DAY_MS);
    }
    let stamp = dir[10..].strip_prefix('-')?;
    (stamp.len() >= 10 && stamp.bytes().all(|b| b.is_ascii_digit())).then(|| stamp.parse().ok())?
}

pub fn list_quarantine(root: &Path) -> Vec<QuarantinedFolder> {
    let base = root.join(QUARANTINE_DIR);
    let names = |dir: &Path| super::disk::names_in(dir).unwrap_or_default();
    let mut out = Vec::new();
    for day in names(&base) {
        let Some(since_ms) = moved_at(&day) else { continue };
        for slug in names(&base.join(&day)) {
            for name in names(&base.join(&day).join(&slug)) {
                out.push(QuarantinedFolder {
                    path: paths::text(&base.join(&day).join(&slug).join(&name)),
                    from: paths::text(&root.join(&slug).join(&name)),
                    since_ms,
                });
            }
        }
    }
    out
}

/// Deletes what has been in quarantine for `days`. Links and files are left alone.
pub fn purge_quarantine(root: &Path, days: i64, now_ms: i64) -> Result<usize, String> {
    purge_quarantine_unless(root, days, now_ms, &|_| false)
}

/// The same, keeping a folder somebody holds: a process that worked in it when it
/// was moved followed it here.
pub fn purge_quarantine_unless(root: &Path, days: i64, now_ms: i64, held: &dyn Fn(&Path) -> bool) -> Result<usize, String> {
    let mut purged = 0;
    for folder in list_quarantine(root) {
        let path = Path::new(&folder.path);
        if now_ms - folder.since_ms < days * DAY_MS || !fs::symlink_metadata(path).is_ok_and(|m| m.is_dir()) || held(path) {
            continue;
        }
        fs::remove_dir_all(path).map_err(|error| error.to_string())?;
        purged += 1;
        // Only empty folders go.
        for dir in path.ancestors().skip(1).take(2) {
            let _ = fs::remove_dir(dir);
        }
    }
    Ok(purged)
}

pub fn find_quarantined(root: &Path, path: &str) -> Option<QuarantinedFolder> {
    list_quarantine(root).into_iter().find(|q| q.path == path)
}

/// Puts a folder back where it was, never over something.
pub fn restore_quarantined(root: &Path, path: &str) -> Option<String> {
    let held = find_quarantined(root, path)?;
    let from = Path::new(&held.from);
    if !surely_absent(from) {
        return None;
    }
    fs::create_dir_all(from.parent()?).ok()?;
    fs::rename(&held.path, from).ok()?;
    Some(held.from)
}

/// Earlier roots, proven by the rows and by a sentinel on disk.
pub fn past_roots_from_rows(rows: &[String], project_slugs: &HashSet<String>) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for row in rows {
        let Some(parent) = Path::new(row).parent() else { continue };
        if !parent.file_name().is_some_and(|slug| project_slugs.contains(slug.to_string_lossy().as_ref())) {
            continue;
        }
        let Some(root) = parent.parent() else { continue };
        if !out.iter().any(|known| known == root) && has_root_sentinel(root) {
            out.push(root.to_path_buf());
        }
    }
    out
}
