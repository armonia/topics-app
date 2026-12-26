//! `git-own-root.ts`, `worktree-registration.ts`, `shared/git-conflict.ts`.

use std::path::{Component, Path};

use topics_server_files::paths;

use crate::api::git;

/// Is this porcelain code a conflict?
pub fn is_conflicted(status: &str) -> bool {
    let mut chars = status.chars();
    let (first, second) = (chars.next(), chars.next());
    status == "AA" || status == "DD" || first == Some('U') || second == Some('U')
}

/// Is `dir` the root of a repository of its own? A write from a folder that is
/// not one would land in whatever repository sits above it.
pub fn is_own_git_root(dir: &Path, strict: bool) -> bool {
    let out = git(dir, &["rev-parse", "--show-toplevel"]);
    if !out.ok() {
        return false;
    }
    let top = paths::real_or_same(Path::new(out.stdout.trim()));
    let real = paths::real_or_same(dir);
    if top == real {
        return true;
    }
    if strict || real.components().any(|c| c == Component::Normal("worktrees".as_ref())) {
        return false;
    }
    let home = paths::real_or_same(&topics_server_files::exec::home_dir());
    !(home.starts_with(&top) || top.parent().is_none())
}

/// The checkout points at a `.git/worktrees/<name>` that is gone.
pub fn worktree_registration_lost(path: &Path) -> bool {
    let dot_git = path.join(".git");
    if !dot_git.is_file() {
        return false;
    }
    let Ok(text) = std::fs::read_to_string(&dot_git) else { return false };
    let Some(target) = text.lines().find_map(|line| line.strip_prefix("gitdir:")).map(str::trim).filter(|t| !t.is_empty()) else { return false };
    !path.join(target).exists()
}

/// The folder is there and has no `.git` at all.
pub fn worktree_has_no_git(path: &Path) -> bool {
    path.exists() && !path.join(".git").exists()
}
