//! The worktree root (`services/worktree-root.ts`): the environment, then the
//! Settings value when it passes `pathRefusal`, then `<topics home>/worktrees`.

use std::path::{Path, PathBuf};

use rusqlite::Connection;
use topics_server_files::paths;

use crate::Env;

pub fn worktree_root(env: &Env, db: &Connection) -> String {
    if let Some(dir) = env.worktrees_dir.as_deref().filter(|d| !d.is_empty()) {
        return dir.to_owned();
    }
    let chosen = db
        .query_row("SELECT worktree_root FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0))
        .ok()
        .flatten()
        .and_then(|raw| normalize(&raw, &env.home));
    chosen.unwrap_or_else(|| paths::text(&env.topics_home.join("worktrees")))
}

/// `normalizeWorktreeRoot`: the canonical form of a typed root, or `None` when it is refused.
fn normalize(raw: &str, home: &Path) -> Option<String> {
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }
    let expanded: PathBuf = if value == "~" {
        home.to_path_buf()
    } else if let Some(rest) = value.strip_prefix("~/").or_else(|| value.strip_prefix("~\\")) {
        home.join(rest)
    } else {
        PathBuf::from(value)
    };
    if !expanded.is_absolute() {
        return None;
    }
    let abs = paths::resolve(&expanded);
    let home = paths::resolve(home);
    let refused = abs.parent().is_none()
        || same(&abs, &home)
        || within(&home, &abs)
        || temp_areas().iter().any(|t| within(&abs, t))
        || system_folders().iter().any(|s| within(&abs, s))
        || shared_parents().iter().any(|s| same(&abs, s));
    (!refused).then(|| paths::text(&abs))
}

fn fold(p: &Path) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(paths::text(p).to_lowercase())
    } else {
        p.to_path_buf()
    }
}

fn same(a: &Path, b: &Path) -> bool {
    fold(a) == fold(b)
}

/// `a` equals `b` or sits under it.
fn within(a: &Path, b: &Path) -> bool {
    fold(a).starts_with(fold(b))
}

fn temp_areas() -> Vec<PathBuf> {
    let os = paths::resolve(std::env::temp_dir());
    let mut out = vec![paths::real_or_same(&os), os];
    if !cfg!(windows) {
        out.extend(["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"].map(PathBuf::from));
    }
    out
}

fn system_folders() -> Vec<PathBuf> {
    if cfg!(windows) {
        ["SystemRoot", "windir", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]
            .iter()
            .filter_map(|name| std::env::var_os(name).filter(|v| !v.is_empty()))
            .map(paths::resolve)
            .collect()
    } else {
        ["/System", "/Library", "/usr", "/bin", "/sbin", "/etc", "/dev", "/proc", "/sys", "/boot", "/private", "/var", "/Applications", "/cores"]
            .map(PathBuf::from)
            .to_vec()
    }
}

fn shared_parents() -> Vec<PathBuf> {
    if cfg!(windows) {
        Vec::new()
    } else {
        ["/Users", "/home", "/Volumes", "/mnt", "/media", "/opt", "/srv", "/root"].map(PathBuf::from).to_vec()
    }
}
