//! `server/lib/worktree-root-setting.ts`: a root is a folder whose subfolders the
//! cleanup may judge, so it must hold nothing but Topics' worktrees. The rules
//! of Unix paths; on Windows the judge is not ported and says so.

use std::path::{Path, PathBuf};

use topics_server_core::paths;
use topics_server_prefs::js::trim;

const TEMP_AREAS: [&str; 4] = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"];
const SYSTEM: [&str; 13] = ["/System", "/Library", "/usr", "/bin", "/sbin", "/etc", "/dev", "/proc", "/sys", "/boot", "/private", "/var", "/Applications"];
const SHARED_PARENTS: [&str; 8] = ["/Users", "/home", "/Volumes", "/mnt", "/media", "/opt", "/srv", "/root"];

fn real(path: &Path) -> PathBuf {
    topics_server_core::paths::real(path).unwrap_or_else(|_| path.to_path_buf())
}

/// `~` expanded and made absolute; `None` when empty or relative.
fn expand(raw: &str, home: &Path) -> Option<PathBuf> {
    let value = trim(raw);
    let expanded = if value == "~" {
        home.to_path_buf()
    } else if let Some(rest) = value.strip_prefix("~/") {
        home.join(rest.trim_start_matches('/'))
    } else {
        PathBuf::from(value)
    };
    (!value.is_empty() && expanded.is_absolute()).then(|| paths::resolve(&expanded))
}

fn path_refusal(abs: &Path, home: &Path) -> Option<&'static str> {
    let home = paths::resolve(home);
    if abs.parent().is_none() {
        return Some("filesystem-root");
    }
    if abs == home {
        return Some("home");
    }
    if home.starts_with(abs) {
        return Some("home-ancestor");
    }
    let temp = paths::resolve(std::env::temp_dir());
    if TEMP_AREAS.iter().map(PathBuf::from).chain([real(&temp), temp]).any(|t| abs.starts_with(t)) {
        return Some("temp");
    }
    if SYSTEM.iter().chain(&["/cores"]).any(|s| abs.starts_with(s)) || SHARED_PARENTS.iter().any(|s| abs == Path::new(s)) {
        return Some("system");
    }
    None
}

/// The canonical form of a typed root, `None` when refused by its path alone.
pub fn normalize(raw: &str, home: &Path) -> Option<String> {
    let abs = expand(raw, home)?;
    path_refusal(&abs, home).is_none().then(|| abs.to_string_lossy().into_owned())
}

fn words(code: &str) -> &'static str {
    match code {
        "relative" => "the folder must be an absolute path",
        "temp" => "a temp folder: the system cleans it under live checkouts",
        "filesystem-root" => "the root of a disk",
        "home" => "the home folder",
        "home-ancestor" => "a folder that contains the home folder",
        "system" => "a system folder",
        "inside-project" => "inside a project's repository",
        "contains-project" => "it contains a project",
        _ => "it already holds files that are not Topics' worktrees",
    }
}

type Judged = Result<String, (&'static str, &'static str)>;

/// The root to store, or the reason it is refused.
pub fn judge(raw: &str, home: &Path, projects: &[String], default_root: &Path) -> Result<Judged, &'static str> {
    if cfg!(windows) {
        return Err("server-worktrees::worktree_root_refusal (Windows paths)");
    }
    let refused = |code| Ok(Err((code, words(code))));
    let Some(abs) = expand(raw, home) else { return refused("relative") };
    if let Some(code) = path_refusal(&abs, home) {
        return refused(code);
    }
    let real_root = real(&abs);
    for project in projects.iter().filter(|p| !p.is_empty()) {
        let project = paths::resolve(project);
        let real_project = real(&project);
        if abs.starts_with(&project) || real_root.starts_with(&real_project) {
            return refused("inside-project");
        }
        if project.starts_with(&abs) || real_project.starts_with(&real_root) {
            return refused("contains-project");
        }
    }
    let holds_something = std::fs::read_dir(&abs).is_ok_and(|entries| entries.flatten().any(|e| e.file_name() != ".DS_Store"));
    let ours = std::fs::symlink_metadata(abs.join(".topics-worktree-root")).is_ok_and(|m| m.is_file()) || abs == paths::resolve(default_root);
    if holds_something && !ours {
        return refused("not-empty");
    }
    Ok(Ok(abs.to_string_lossy().into_owned()))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn home_temp_and_projects_are_refused_by_reason() {
        let home = Path::new("/home/somebody");
        let code = |raw: &str| judge(raw, home, &["/data/work/app".into()], Path::new("/data/wt")).unwrap().map_err(|e| e.0);
        for (raw, want) in [("rel", "relative"), ("~", "home"), ("/home", "home-ancestor"), ("/", "filesystem-root"), ("/tmp/x", "temp"), ("/usr/local", "system"), ("/data/work/app/w", "inside-project"), ("/data/work", "contains-project")] {
            assert_eq!(code(raw), Err(want), "{raw}");
        }
        assert_eq!(code("~/trees"), Ok("/home/somebody/trees".to_string()));
    }
}
