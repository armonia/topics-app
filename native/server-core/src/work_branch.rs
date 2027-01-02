//! LAND-23: the branch a repository integrates work on. The pull request of a
//! card, its CI, the reviewer's diff and the land all read it here.

use std::path::Path;
use std::process::Command;

use crate::git_known;

fn read(repo: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).current_dir(repo).output().ok().filter(|o| o.status.success())?;
    Some(String::from_utf8_lossy(&out.stdout).trim().to_owned()).filter(|s| !s.is_empty())
}

/// `git config topics.mainBranch`, when the repository sets one.
pub fn configured(repo: &Path) -> Option<String> {
    let ask = || {
        let out = Command::new("git").args(["config", "--get", "topics.mainBranch"]).current_dir(repo).output().ok()?;
        // Exit 1 is git's "not set"; any other failure is no answer.
        matches!(out.status.code(), Some(0 | 1)).then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
    };
    git_known::setting(repo, "topics.mainBranch", &ask).filter(|s| !s.is_empty())
}

/// The configured branch, else `main`. What `origin/HEAD` points at is not asked:
/// a repository changes branch only when somebody declares it.
pub fn of(repo: &Path) -> String {
    configured(repo).unwrap_or_else(|| "main".to_owned())
}

/// The base a pull request must have to be the board's: the configured branch,
/// else the default branch GitHub named. `None` when neither is known.
pub fn pull_request_base(repo: &Path, github_default: Option<&str>) -> Option<String> {
    configured(repo).or_else(|| github_default.filter(|b| !b.is_empty()).map(str::to_owned))
}

/// A text written for a repository that works on `main`, naming `branch`
/// instead: every whole word `main` or `MAIN`. For templates only, never for a
/// text that already carries a path or a log.
pub fn name_in(text: &str, branch: &str) -> String {
    if branch.is_empty() || branch == "main" {
        return text.to_owned();
    }
    let word = |c: Option<char>| c.is_some_and(|c| c.is_alphanumeric() || c == '_');
    let mut out = String::with_capacity(text.len());
    let mut done = 0;
    for (at, _) in text.to_ascii_lowercase().match_indices("main") {
        let found = &text[at..at + 4];
        if (found != "main" && found != "MAIN") || word(text[..at].chars().next_back()) || word(text[at + 4..].chars().next()) {
            continue;
        }
        out.push_str(&text[done..at]);
        out.push_str(branch);
        done = at + 4;
    }
    out.push_str(&text[done..]);
    out
}

/// `origin/<branch>` where this checkout has a copy of it, else the local branch.
/// Nothing is fetched.
pub fn published(repo: &Path) -> String {
    let branch = of(repo);
    let remote = format!("origin/{branch}");
    if read(repo, &["rev-parse", "--verify", "--quiet", &format!("{remote}^{{commit}}")]).is_some() { remote } else { branch }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers LAND-23
    #[test]
    fn only_a_declared_branch_replaces_main() {
        let repo = std::env::temp_dir().join(format!("work-branch-{}", std::process::id()));
        std::fs::create_dir_all(&repo).unwrap();
        let git = |args: &[&str]| assert!(Command::new("git").args(args).current_dir(&repo).status().unwrap().success(), "{args:?}");
        git(&["init", "-q", "-b", "main"]);
        git(&["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/other"]);
        assert_eq!(of(&repo), "main");
        git(&["config", "topics.mainBranch", "trunk"]);
        assert_eq!(of(&repo), "trunk");
        std::fs::remove_dir_all(&repo).unwrap();
    }
}
