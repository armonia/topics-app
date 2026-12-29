//! The parent's own work, as a git bundle, for a child about to run on another
//! machine (`server/lib/subagent-bundle.ts`). Git, the own-root check and the
//! bundle itself belong to other slices: see `ports::BundleGit`.

use crate::ports::BundleGit;
use std::sync::atomic::{AtomicU64, Ordering};

fn temp_index_dir() -> Option<std::path::PathBuf> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.subsec_nanos());
    let name = format!("topics-child-index-{}-{nanos}-{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed));
    let dir = std::env::temp_dir().join(name);
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&dir).ok()?;
    Some(dir)
}

/// The working tree as one commit on top of `head`, built in a throwaway index.
fn working_tree_commit(git: &dyn BundleGit, repo: &str, head: &str) -> Option<String> {
    let dir = temp_index_dir()?;
    let index = dir.join("index");
    let env = [("GIT_INDEX_FILE", index.to_str()?)];
    let commit = || {
        // Fail closed: a folder that lost its `.git` would stage the repo above it.
        if !git.is_own_git_root(repo) || git.run(repo, &["read-tree", head], &env).code != 0 {
            return None;
        }
        if git.run(repo, &["add", "-A"], &env).code != 0 {
            return None;
        }
        let tree = git.run(repo, &["write-tree"], &env);
        if tree.code != 0 {
            return None;
        }
        let made = git.run(
            repo,
            &["commit-tree", tree.stdout.trim(), "-p", head, "-m", "sub-agent snapshot of the parent's working tree"],
            &env,
        );
        Some(made.stdout.trim().to_string()).filter(|s| made.code == 0 && !s.is_empty())
    };
    let out = commit();
    let _ = std::fs::remove_dir_all(&dir);
    out
}

/// `HEAD` plus any uncommitted work as a bundle; `None` when the name is
/// unusable or taken, or git could not produce one.
pub fn snapshot_parent_as_bundle(
    git: &dyn BundleGit,
    repo: &str,
    snapshot_branch: &str,
    margin_commits: u32,
    // A follow-up: bundle this commit as it is, not `HEAD` plus the working tree.
    start_from: Option<&str>,
) -> Option<Vec<u8>> {
    if !git.is_plain_branch_name(snapshot_branch) {
        return None;
    }
    let head = git.run(repo, &["rev-parse", "--verify", "-q", "HEAD"], &[]);
    if head.code != 0 {
        return None;
    }
    let sha = match start_from {
        Some(sha) => sha.to_string(),
        None => working_tree_commit(git, repo, head.stdout.trim())?,
    };
    let temp_ref = format!("refs/heads/{snapshot_branch}");
    // The empty old value makes `update-ref` refuse a name already in use.
    if git.run(repo, &["update-ref", &temp_ref, &sha, ""], &[]).code != 0 {
        return None;
    }
    let bundle = git.bundle_branch(repo, snapshot_branch, margin_commits);
    git.run(repo, &["update-ref", "-d", &temp_ref], &[]);
    bundle
}

/// Turns a planted carried ref into a local branch that only moves forward.
/// `Err` is the reason it was refused.
pub fn adopt_carried_branch(git: &dyn BundleGit, repo: &str, branch: &str) -> Result<(), String> {
    if !git.is_plain_branch_name(branch) {
        return Err("not a valid branch name".into());
    }
    let tip = git.run(repo, &["rev-parse", "--verify", "-q", &git.carried_ref(branch)], &[]);
    if tip.code != 0 {
        return Err("no carried ref to adopt".into());
    }
    let tip = tip.stdout.trim().to_string();
    let reference = format!("refs/heads/{branch}");
    // A branch checked out here or in a worktree is never moved under it.
    let worktrees = git.run(repo, &["worktree", "list", "--porcelain"], &[]);
    if worktrees.code != 0 {
        return Err(format!("git worktree list failed: {}", worktrees.stderr.trim()));
    }
    let checked_out = format!("branch {reference}");
    if worktrees.stdout.split('\n').any(|l| l.trim() == checked_out) {
        return Err(format!("branch {branch} is checked out here: adopting it would move it under the open files"));
    }
    let current = git.run(repo, &["rev-parse", "--verify", "-q", &reference], &[]);
    let old = if current.code == 0 { current.stdout.trim().to_string() } else { String::new() };
    if !old.is_empty() && git.run(repo, &["merge-base", "--is-ancestor", &old, &tip], &[]).code != 0 {
        return Err(format!("branch {branch} already exists here with commits the child's branch does not have"));
    }
    let moved = git.run(repo, &["update-ref", &reference, &tip, &old], &[]);
    if moved.code != 0 {
        return Err(format!("git update-ref failed: {}", moved.stderr.trim()));
    }
    Ok(())
}
