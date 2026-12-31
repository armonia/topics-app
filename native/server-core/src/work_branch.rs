//! LAND-41: the branch a repository integrates work on. The pull request of a
//! card, its CI, the reviewer's diff and the land all read it here.

use std::path::Path;
use std::process::Command;

fn read(repo: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).current_dir(repo).output().ok().filter(|o| o.status.success())?;
    Some(String::from_utf8_lossy(&out.stdout).trim().to_owned()).filter(|s| !s.is_empty())
}

/// `git config topics.mainBranch`, when the repository sets one.
pub fn configured(repo: &Path) -> Option<String> {
    read(repo, &["config", "--get", "topics.mainBranch"])
}

/// The configured branch, then the one `origin/HEAD` points at, then `main`.
pub fn of(repo: &Path) -> String {
    let head = || read(repo, &["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]).and_then(|h| h.strip_prefix("origin/").map(str::to_owned));
    configured(repo).or_else(head).filter(|b| !b.is_empty()).unwrap_or_else(|| "main".to_owned())
}

/// The base a pull request must have to be the board's: the configured branch,
/// else the default branch GitHub named. `None` when neither is known.
pub fn pull_request_base(repo: &Path, github_default: Option<&str>) -> Option<String> {
    configured(repo).or_else(|| github_default.filter(|b| !b.is_empty()).map(str::to_owned))
}

/// `origin/<branch>` where this checkout has a copy of it, else the local branch.
/// Nothing is fetched.
pub fn published(repo: &Path) -> String {
    let branch = of(repo);
    let remote = format!("origin/{branch}");
    if read(repo, &["rev-parse", "--verify", "--quiet", &format!("{remote}^{{commit}}")]).is_some() { remote } else { branch }
}
