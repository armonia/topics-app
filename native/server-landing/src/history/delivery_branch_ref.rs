//! Where to ask git what a card delivered when its worktree may be gone: the
//! worktree first, then the branch written on the card, if it still exists.
//! `None` is "no branch to ask about", never the head of some worktree.

use super::text::trim;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorktreeMode {
    Branch,
    Reuse,
    Detached,
}

#[derive(Clone, Debug)]
pub struct DeliveryWorktree {
    pub mode: WorktreeMode,
    pub branch_name: Option<String>,
    /// The id in the project store, not the board's.
    pub project_id: String,
    pub abs_path: String,
}

/// What the card remembers of its delivery.
#[derive(Clone, Debug)]
pub struct RecordedDelivery {
    /// The board's project id.
    pub project_id: String,
    pub delivery_branch: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefSource {
    Worktree,
    Card,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeliveryBranchRef {
    pub repo_path: String,
    pub branch: String,
    /// `None`: only the refs are left.
    pub worktree_path: Option<String>,
    pub source: RefSource,
}

pub trait DeliveryBranchDeps {
    fn worktree_of_task(&self, task_id: &str) -> Option<DeliveryWorktree>;
    fn store_repo_path(&self, project_id: &str) -> Option<String>;
    fn recorded_delivery(&self, task_id: &str) -> Option<RecordedDelivery>;
    fn board_repo_path(&self, board_project_id: &str) -> Option<String>;
    fn branch_exists(&self, repo: &str, branch: &str) -> bool;
    /// The name the conflict step ordered in place of `branch`, or `branch` itself.
    fn redone_as(&self, _task_id: &str, branch: &str) -> String {
        branch.to_owned()
    }
    /// Records on the live worktree the branch its work moved to.
    fn adopt_branch(&self, _task_id: &str, _branch: &str) {}
}

/// A base redone goes on a branch of its own, which the registry and the card do
/// not know yet. It is followed only under the name the board itself ordered, and
/// only once the author has made it.
fn redone(deps: &dyn DeliveryBranchDeps, task_id: &str, repo: &str, branch: String) -> String {
    let next = deps.redone_as(task_id, &branch);
    if next != branch && deps.branch_exists(repo, &next) {
        next
    } else {
        branch
    }
}

pub fn resolve_delivery_branch(
    deps: &dyn DeliveryBranchDeps,
    task_id: &str,
) -> Option<DeliveryBranchRef> {
    if let Some(worktree) = deps
        .worktree_of_task(task_id)
        .filter(|w| w.mode == WorktreeMode::Branch)
    {
        let repo = deps_path(
            worktree
                .branch_name
                .as_deref()
                .filter(|b| !b.is_empty())
                .and_then(|_| deps.store_repo_path(&worktree.project_id)),
        );
        if let (Some(repo_path), Some(registered)) = (repo, worktree.branch_name) {
            let branch = redone(deps, task_id, &repo_path, registered.clone());
            if branch != registered {
                deps.adopt_branch(task_id, &branch);
            }
            return Some(DeliveryBranchRef {
                repo_path,
                branch,
                worktree_path: Some(worktree.abs_path),
                source: RefSource::Worktree,
            });
        }
    }
    let card = deps.recorded_delivery(task_id)?;
    let branch = trim(card.delivery_branch.as_deref()?).to_owned();
    if branch.is_empty() {
        return None;
    }
    let repo_path = deps_path(deps.board_repo_path(&card.project_id))?;
    let branch = redone(deps, task_id, &repo_path, branch);
    // A name that does not resolve would read as "checked: nothing of its own".
    deps.branch_exists(&repo_path, &branch)
        .then_some(DeliveryBranchRef {
            repo_path,
            branch,
            worktree_path: None,
            source: RefSource::Card,
        })
}

fn deps_path(path: Option<String>) -> Option<String> {
    path.filter(|p| !p.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Deps {
        worktree: Option<(WorktreeMode, Option<&'static str>)>,
        store: bool,
        card: Option<&'static str>,
        exists: bool,
    }

    impl DeliveryBranchDeps for Deps {
        fn worktree_of_task(&self, _: &str) -> Option<DeliveryWorktree> {
            let (mode, name) = self.worktree?;
            Some(DeliveryWorktree {
                mode,
                branch_name: name.map(Into::into),
                project_id: "store".into(),
                abs_path: "/wt".into(),
            })
        }
        fn store_repo_path(&self, id: &str) -> Option<String> {
            (self.store && id == "store").then(|| "/repo".into())
        }
        fn recorded_delivery(&self, _: &str) -> Option<RecordedDelivery> {
            Some(RecordedDelivery {
                project_id: "board".into(),
                delivery_branch: Some(self.card?.into()),
            })
        }
        fn board_repo_path(&self, id: &str) -> Option<String> {
            (id == "board").then(|| "/board".into())
        }
        fn branch_exists(&self, repo: &str, branch: &str) -> bool {
            self.exists && repo == "/board" && branch == "topics/card"
        }
    }

    #[test]
    fn the_worktree_wins_and_the_card_is_the_fallback() {
        let mut deps = Deps {
            worktree: Some((WorktreeMode::Branch, Some("topics/wt"))),
            store: true,
            card: Some(" topics/card "),
            exists: true,
        };
        let got = resolve_delivery_branch(&deps, "t").unwrap();
        assert_eq!(
            (
                got.branch.as_str(),
                got.worktree_path.as_deref(),
                got.source
            ),
            ("topics/wt", Some("/wt"), RefSource::Worktree)
        );
        let from_card = Some(DeliveryBranchRef {
            repo_path: "/board".into(),
            branch: "topics/card".into(),
            worktree_path: None,
            source: RefSource::Card,
        });
        deps.store = false;
        assert_eq!(resolve_delivery_branch(&deps, "t"), from_card);
        for worktree in [
            None,
            Some((WorktreeMode::Detached, None)),
            Some((WorktreeMode::Reuse, Some("x"))),
            Some((WorktreeMode::Branch, None)),
        ] {
            deps = Deps {
                worktree,
                store: true,
                card: Some("topics/card"),
                exists: true,
            };
            assert_eq!(resolve_delivery_branch(&deps, "t"), from_card);
        }
    }

    #[test]
    fn a_pruned_or_blank_branch_is_no_answer() {
        for (card, exists) in [
            (Some("topics/card"), false),
            (Some("  "), true),
            (None, true),
        ] {
            assert_eq!(
                resolve_delivery_branch(
                    &Deps {
                        worktree: None,
                        store: true,
                        card,
                        exists
                    },
                    "t"
                ),
                None
            );
        }
    }
}
