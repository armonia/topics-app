//! `server/lib/worktree-root-setting.ts`: which folder may hold the worktrees.
//! The cleanup judges every subfolder of it, so nothing else may live there.

use std::path::{Path, PathBuf};

use serde::Serialize;
use topics_server_files::{exec, paths};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RootRefusal {
    Relative,
    Temp,
    FilesystemRoot,
    Home,
    HomeAncestor,
    System,
    InsideProject,
    ContainsProject,
    NotEmpty,
}

const UNIX_TEMP_AREAS: [&str; 4] = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"];
const UNIX_SYSTEM: [&str; 14] = [
    "/System", "/Library", "/usr", "/bin", "/sbin", "/etc", "/dev", "/proc", "/sys", "/boot", "/private", "/var", "/Applications", "/cores",
];
/// Refused as the root itself, not what is below them.
const UNIX_SHARED_PARENTS: [&str; 8] = ["/Users", "/home", "/Volumes", "/mnt", "/media", "/opt", "/srv", "/root"];
const WINDOWS_SYSTEM: [&str; 5] = ["SystemRoot", "windir", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"];

/// The machine a path is judged on.
#[derive(Debug, Clone)]
pub struct Machine {
    pub home: PathBuf,
    pub temp: PathBuf,
}

impl Machine {
    pub fn this() -> Self {
        Machine { home: exec::home_dir(), temp: std::env::temp_dir() }
    }
}

fn unix_list(list: &[&str]) -> Vec<PathBuf> {
    if cfg!(windows) { Vec::new() } else { list.iter().map(PathBuf::from).collect() }
}

/// What the path alone refuses. `path` is absolute.
pub fn path_refusal(path: &Path, machine: &Machine) -> Option<RootRefusal> {
    let home = paths::resolve(&machine.home);
    let same = |other: &Path| paths::is_inside(path, other) && paths::is_inside(other, path);
    let within = |list: Vec<PathBuf>| list.iter().any(|dir| paths::is_inside(path, dir));
    if path.parent().is_none() {
        return Some(RootRefusal::FilesystemRoot);
    }
    if same(&home) {
        return Some(RootRefusal::Home);
    }
    if paths::is_inside(&home, path) {
        return Some(RootRefusal::HomeAncestor);
    }
    let mut temp = unix_list(&UNIX_TEMP_AREAS);
    temp.extend([paths::resolve(&machine.temp), paths::real_or_same(&machine.temp)]);
    if within(temp) {
        return Some(RootRefusal::Temp);
    }
    let system = if cfg!(windows) {
        WINDOWS_SYSTEM.iter().filter_map(std::env::var_os).filter(|v| !v.is_empty()).map(paths::resolve).collect()
    } else {
        unix_list(&UNIX_SYSTEM)
    };
    if within(system) || unix_list(&UNIX_SHARED_PARENTS).iter().any(|dir| same(dir)) {
        return Some(RootRefusal::System);
    }
    None
}

/// `~` expanded, absolute, no trailing slash; `None` when empty or relative.
fn expand(raw: &str, home: &Path) -> Option<PathBuf> {
    let value = raw.trim();
    if value == "~" {
        return Some(paths::resolve(home));
    }
    if let Some(rest) = value.strip_prefix("~/").or_else(|| value.strip_prefix("~\\")) {
        return Some(paths::join(home, rest));
    }
    // On Windows `\folder` is absolute for Node and only rooted for Rust.
    let path = Path::new(value);
    (path.is_absolute() || (cfg!(windows) && path.has_root())).then(|| paths::resolve(path))
}

/// The root as it is stored; `None` when it is refused by its path.
pub fn normalize_worktree_root(raw: &str, machine: &Machine) -> Option<PathBuf> {
    expand(raw, &machine.home).filter(|path| path_refusal(path, machine).is_none())
}

/// Every reason to refuse a typed root, the disk and the projects included.
/// `is_topics_root`: the folder has the sentinel, or is the default root.
pub fn worktree_root_refusal(
    raw: &str,
    project_paths: &[String],
    is_topics_root: impl FnOnce(&Path) -> bool,
    machine: &Machine,
) -> Result<PathBuf, RootRefusal> {
    let path = expand(raw, &machine.home).ok_or(RootRefusal::Relative)?;
    if let Some(refusal) = path_refusal(&path, machine) {
        return Err(refusal);
    }
    let real = paths::real_or_same(&path);
    for project in project_paths.iter().filter(|p| !p.is_empty()).map(paths::resolve) {
        let project_real = paths::real_or_same(&project);
        if paths::is_inside(&path, &project) || paths::is_inside(&real, &project_real) {
            return Err(RootRefusal::InsideProject);
        }
        if paths::is_inside(&project, &path) || paths::is_inside(&project_real, &real) {
            return Err(RootRefusal::ContainsProject);
        }
    }
    // `folderHoldsSomething` of `routes/app-settings.ts`: what the Finder leaves does not count.
    let holds_something = std::fs::read_dir(&path).is_ok_and(|entries| entries.flatten().any(|entry| entry.file_name() != ".DS_Store"));
    if holds_something && !is_topics_root(&path) {
        return Err(RootRefusal::NotEmpty);
    }
    Ok(path)
}
