//! `checked-out-branch.ts`.

use std::path::Path;

use super::re;

/// The branch checked out in a folder, also in a worktree, where `.git` is a file.
pub fn checked_out_branch(cwd: &str) -> Option<String> {
    let dot_git = Path::new(cwd).join(".git");
    let git_dir = if std::fs::metadata(&dot_git).ok()?.is_dir() {
        dot_git
    } else {
        let pointer = std::fs::read_to_string(&dot_git).ok()?;
        let target = pointer.strip_prefix("gitdir:").unwrap_or(&pointer).trim();
        Path::new(cwd).join(target)
    };
    let head = std::fs::read_to_string(git_dir.join("HEAD")).ok()?;
    re!(r"^ref: refs/heads/([^%s]+)[%s]*$").captures(&head).and_then(|c| c.get(1)).map(|m| m.as_str().to_string())
}
