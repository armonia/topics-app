//! May a card whose worktree was released after the land go to review: only when
//! the delivery is on main AND no worktree still on it holds uncommitted work.
//! Anything unknown answers no.

use super::text::filled;
use crate::ports::history::RepoReads;

#[derive(Clone, Debug, Default)]
pub struct ListedWorktree {
    pub path: String,
    pub branch: Option<String>,
    pub head: Option<String>,
}

pub trait ReleasedDeliveryDeps {
    fn commit_in_main(&self, commit: &str) -> Option<bool>;
    fn branch_in_main(&self, branch: &str) -> bool;
    /// `None`: the worktrees could not be listed.
    fn worktrees(&self) -> Option<Vec<ListedWorktree>>;
    /// Uncommitted paths; `None`: could not look.
    fn dirt(&self, path: &str) -> Option<Vec<String>>;
}

pub fn released_delivery_safe(
    deps: &dyn ReleasedDeliveryDeps,
    repo: Option<&str>,
    commit: Option<&str>,
    branch: Option<&str>,
) -> bool {
    let (commit, branch) = (filled(commit), filled(branch));
    if filled(repo).is_none() {
        return false;
    }
    let on_main = commit.is_some_and(|c| deps.commit_in_main(c) == Some(true))
        || branch.is_some_and(|b| deps.branch_in_main(b));
    if !on_main {
        return false;
    }
    let Some(listed) = deps.worktrees() else {
        return false;
    };
    let on_it = |w: &&ListedWorktree| {
        (branch.is_some() && w.branch.as_deref() == branch)
            || (commit.is_some() && w.head.as_deref() == commit)
    };
    listed
        .iter()
        .filter(on_it)
        .all(|w| deps.dirt(&w.path).is_some_and(|paths| paths.is_empty()))
}

/// An ancestor of main or of origin's main.
pub fn commit_in_main(repos: &dyn RepoReads, repo: &str, commit: &str) -> Option<bool> {
    if repos.commit_is_ancestor(repo, commit, "main") == Some(true) {
        return Some(true);
    }
    repos.commit_is_ancestor(repo, commit, "origin/main")
}

/// The tip is inside main, or the content verdict says so.
pub fn branch_in_main(repos: &dyn RepoReads, repo: &str, branch: &str) -> bool {
    commit_in_main(repos, repo, &format!("refs/heads/{branch}")) == Some(true)
        || repos.branch_is_merged(repo, branch)
}

#[cfg(test)]
mod tests {
    use super::super::fakes::{Repo, Repos};
    use super::*;

    struct Deps {
        on_main: bool,
        listed: Option<Vec<ListedWorktree>>,
        dirt: Option<Vec<String>>,
    }

    impl ReleasedDeliveryDeps for Deps {
        fn commit_in_main(&self, _: &str) -> Option<bool> {
            None
        }
        fn branch_in_main(&self, _: &str) -> bool {
            self.on_main
        }
        fn worktrees(&self) -> Option<Vec<ListedWorktree>> {
            self.listed.clone()
        }
        fn dirt(&self, _: &str) -> Option<Vec<String>> {
            self.dirt.clone()
        }
    }

    #[test]
    fn only_a_landed_and_clean_delivery_passes() {
        let left = |branch: &str| {
            Some(vec![ListedWorktree {
                path: "/wt".into(),
                branch: Some(branch.into()),
                head: Some("h".into()),
            }])
        };
        let safe = |deps: Deps| released_delivery_safe(&deps, Some("/r"), Some("c"), Some("b"));
        assert!(safe(Deps {
            on_main: true,
            listed: left("b"),
            dirt: Some(vec![])
        }));
        assert!(safe(Deps {
            on_main: true,
            listed: Some(vec![]),
            dirt: None
        }));
        assert!(safe(Deps {
            on_main: true,
            listed: left("other"),
            dirt: Some(vec!["x".into()])
        }));
        assert!(!safe(Deps {
            on_main: true,
            listed: left("b"),
            dirt: Some(vec!["x".into()])
        }));
        assert!(!safe(Deps {
            on_main: true,
            listed: left("b"),
            dirt: None
        }));
        assert!(!safe(Deps {
            on_main: true,
            listed: None,
            dirt: Some(vec![])
        }));
        assert!(!safe(Deps {
            on_main: false,
            listed: Some(vec![]),
            dirt: Some(vec![])
        }));
        assert!(!released_delivery_safe(
            &Deps {
                on_main: true,
                listed: Some(vec![]),
                dirt: None
            },
            None,
            Some("c"),
            Some("b")
        ));
    }

    #[test]
    fn origin_main_counts_as_main() {
        let repo = Repo::new("released");
        repo.git(&["switch", "-qc", "topics/x"]);
        repo.commit("a", "1", "work");
        assert!(!branch_in_main(&Repos, repo.path(), "topics/x"));
        repo.git(&["update-ref", "refs/remotes/origin/main", "topics/x"]);
        assert!(branch_in_main(&Repos, repo.path(), "topics/x"));
        assert_eq!(commit_in_main(&Repos, repo.path(), "topics/nowhere"), None);
    }
}
