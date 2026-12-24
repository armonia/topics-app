//! The path boundary of `utils.ts`, on top of `topics_server_core::paths`.
//!
//! Kept as Bun has it: `is_path_allowed` checks the containment on the path as
//! written, so a symlink inside an allowed folder that points outside it passes.
//! `resolveSafePath` has no caller and is not translated.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::Value;
use topics_server_core::paths;

use super::Roots;
use crate::ports::ProjectDirPorts;

/// `~` at the start stands for the home folder; `None` when there is none.
fn expand(input: &str, home: &Path) -> Option<PathBuf> {
    match input.strip_prefix('~') {
        _ if input.is_empty() => None,
        Some(_) if home.as_os_str().is_empty() => None,
        Some(rest) => Some(PathBuf::from(format!("{}{rest}", home.display()))),
        None => Some(PathBuf::from(input)),
    }
}

fn secret(path: &Path) -> bool {
    paths::is_secret(&paths::text(path))
}

/// The resolved path and its real one, both outside the secrets folder.
fn resolved_and_real(path: &Path) -> Option<(PathBuf, PathBuf)> {
    let resolved = paths::resolve(path);
    if secret(&resolved) {
        return None;
    }
    let real = paths::real_for_new_entry(&resolved)?;
    (!secret(&real)).then_some((resolved, real))
}

const KNOWN_DIRS_TTL_MS: i64 = 5_000;
/// The list is computed again to disprove a refusal at most this often.
const DENY_REFRESH_MIN_MS: i64 = 500;

struct Known {
    at: i64,
    dirs: Vec<PathBuf>,
    inputs: HashSet<String>,
}

/// The project allowlist with its window of validity. One per server.
#[derive(Default)]
pub struct KnownDirs {
    cache: Option<Known>,
    last_deny_refresh: i64,
}

impl KnownDirs {
    fn dirs(&mut self, ports: &dyn ProjectDirPorts, now_ms: i64) -> &[PathBuf] {
        if self.cache.as_ref().is_some_and(|k| now_ms - k.at >= KNOWN_DIRS_TTL_MS) {
            self.cache = None;
        }
        &self
            .cache
            .get_or_insert_with(|| {
                let (dirs, inputs) = ports.known_project_dirs();
                Known { at: now_ms, dirs, inputs: inputs.into_iter().collect() }
            })
            .dirs
    }

    /// A project was created: the next question computes the list again.
    pub fn forget(&mut self) {
        self.cache = None;
    }

    /// A topic was saved: only a folder the sources had not given empties the list.
    pub fn topic_saved(&mut self, project_path: &str) {
        if !project_path.is_empty() && self.cache.as_ref().is_some_and(|k| !k.inputs.contains(project_path)) {
            self.cache = None;
        }
    }

    /// `resolveProjectPath`.
    pub fn resolve_project_path(&mut self, ports: &dyn ProjectDirPorts, input: &str, home: &Path, now_ms: i64) -> Option<PathBuf> {
        let (resolved, real) = resolved_and_real(&expand(input, home)?)?;
        let inside = |dirs: &[PathBuf]| dirs.iter().any(|base| paths::is_inside(&real, base));
        if inside(self.dirs(ports, now_ms)) {
            return Some(resolved);
        }
        if now_ms - self.last_deny_refresh >= DENY_REFRESH_MIN_MS {
            self.last_deny_refresh = now_ms;
            self.cache = None;
            if inside(self.dirs(ports, now_ms)) {
                return Some(resolved);
            }
        }
        eprintln!("[Security] Project path denied: {input} -> {}", real.display());
        None
    }

    /// `resolveTopicCwd`: the ready worktree, else the project folder.
    pub fn resolve_topic_cwd(&mut self, ports: &dyn ProjectDirPorts, topic: Option<&Value>, home: &Path, now_ms: i64) -> Option<PathBuf> {
        let topic = topic.filter(|t| super::truthy(t))?;
        if let Some(path) = topic["worktreeId"].as_str().filter(|id| !id.is_empty()).and_then(|id| ports.ready_worktree_path(id)) {
            return Some(PathBuf::from(path));
        }
        self.resolve_project_path(ports, topic["projectPath"].as_str()?, home, now_ms)
    }
}

/// `path.extname`, without the dot and in lower case.
fn extension(path: &str) -> String {
    let name = path.trim_end_matches('/').rsplit('/').next().unwrap_or_default();
    match name.rfind('.') {
        Some(i) if i > 0 && name != ".." => name[i + 1..].to_lowercase(),
        _ => String::new(),
    }
}

/// `getMimeType`.
pub fn mime_type(path: &str) -> String {
    let kind = match extension(path).as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "opus" => "audio/opus",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "txt" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "html" => "text/html",
        "css" => "text/css",
        "js" => "application/javascript",
        "zip" => "application/zip",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => "application/octet-stream",
    };
    if kind.starts_with("text/") || kind == "application/json" || kind == "application/javascript" {
        format!("{kind}; charset=utf-8")
    } else {
        kind.to_owned()
    }
}

/// `ALLOWED_MEDIA_BASES`.
fn media_bases(roots: &Roots) -> impl Iterator<Item = PathBuf> + '_ {
    roots.app_data.iter().flat_map(|root| [paths::join(root, "media"), paths::join(root, "workspace")])
}

/// `isPathAllowed`: what may be served.
pub fn is_path_allowed(file: &str, roots: &Roots) -> bool {
    let resolved = paths::resolve(file);
    if secret(&resolved) {
        return false;
    }
    let allowed = paths::is_inside(&resolved, &roots.uploads)
        || paths::is_inside(&resolved, &roots.context)
        || media_bases(roots).any(|base| paths::is_inside(&resolved, &base));
    allowed && resolved_and_real(&resolved).is_some()
}

const MEDIA_EXTENSIONS: [&str; 15] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "mp3", "wav", "ogg", "m4a", "aac", "opus", "webm", "mp4", "pdf"];

/// `findNewMediaFiles`: media changed since `since_ms`. Blocking.
pub fn find_new_media_files(since_ms: f64, roots: &Roots) -> Vec<String> {
    let mut results = Vec::new();
    let mut seen = HashSet::new();
    for dir in roots.app_data.iter().flat_map(|root| [paths::join(root, "media/browser"), paths::join(root, "media")]) {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            // A link is not a directory here, as in a `Dirent`.
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                continue;
            }
            if !MEDIA_EXTENSIONS.contains(&extension(&entry.file_name().to_string_lossy()).as_str()) {
                continue;
            }
            let full = paths::text(&dir.join(entry.file_name()));
            if !seen.insert(full.clone()) {
                continue;
            }
            let modified = std::fs::metadata(&full).and_then(|m| m.modified());
            let Ok(Ok(age)) = modified.map(|t| t.duration_since(UNIX_EPOCH)) else { continue };
            if age.as_secs_f64() * 1000.0 >= since_ms {
                results.push(full);
            }
        }
    }
    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct Dirs(RefCell<Vec<PathBuf>>);

    impl ProjectDirPorts for Dirs {
        fn known_project_dirs(&self) -> (Vec<PathBuf>, Vec<String>) {
            (self.0.borrow().clone(), Vec::new())
        }
        fn ready_worktree_path(&self, _: &str) -> Option<String> {
            None
        }
    }

    #[test]
    fn a_refusal_is_disproved_at_most_twice_a_second() {
        let root = paths::real(&std::env::temp_dir()).unwrap();
        let ports = Dirs(RefCell::new(Vec::new()));
        let mut known = KnownDirs::default();
        let ask = |known: &mut KnownDirs, at| known.resolve_project_path(&ports, &paths::text(&root), Path::new(""), at).is_some();
        assert!(!ask(&mut known, 10_000));
        ports.0.borrow_mut().push(root.clone());
        assert!(!ask(&mut known, 10_100));
        assert!(ask(&mut known, 10_600));
        ports.0.borrow_mut().clear();
        assert!(ask(&mut known, 15_500));
        assert!(!ask(&mut known, 15_700));
        ports.0.borrow_mut().push(root.clone());
        known.forget();
        assert!(ask(&mut known, 15_800));
    }
}
