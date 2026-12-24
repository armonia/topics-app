//! `server/lib/checked-out-branch.ts`.

use std::path::Path;

/// The branch checked out in a folder, also in a worktree, where `.git` is a
/// file. `None` when there is none.
pub fn checked_out_branch(cwd: &str) -> Option<String> {
    let dot_git = Path::new(cwd).join(".git");
    let git_dir = if std::fs::metadata(&dot_git).ok()?.is_dir() {
        dot_git
    } else {
        let text = std::fs::read_to_string(&dot_git).ok()?;
        let target = text.strip_prefix("gitdir:").unwrap_or(&text).trim();
        Path::new(cwd).join(target)
    };
    let head = std::fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let branch = head.strip_prefix("ref: refs/heads/")?.trim_end();
    (!branch.is_empty() && !branch.contains(char::is_whitespace)).then(|| branch.to_string())
}
