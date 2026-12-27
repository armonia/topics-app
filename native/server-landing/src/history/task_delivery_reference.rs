//! The own commit and diffstat of a delivered branch, measured against the right
//! main: the ref is resolved BEFORE asking, because a local main that never moves
//! once reported zero own commits on a branch with real work.

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DiffStat {
    pub files_changed: u64,
    pub insertions: u64,
    pub deletions: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeliveryPointer {
    pub branch: String,
    pub commit: Option<String>,
}

/// Every `None` is "could not say".
pub trait DeliveryReferenceDeps {
    fn resolve_main_ref(&self, repo: &str) -> Option<String>;
    fn delivery_pointer(
        &self,
        repo: &str,
        branch: &str,
        main_ref: &str,
        own_refs: &[String],
    ) -> Option<DeliveryPointer>;
    fn worktree_diff_stat(&self, cwd: &str, branch: &str, main_ref: &str) -> Option<DiffStat>;
    fn card_own_branches(&self, task_id: &str) -> Vec<String>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeliveryReference {
    pub branch: String,
    pub commit: Option<String>,
    pub repo_path: String,
    pub stat: Option<DiffStat>,
}

pub fn resolve_delivery_reference(
    deps: &dyn DeliveryReferenceDeps,
    repo: &str,
    branch: &str,
    worktree: Option<&str>,
    task_id: &str,
) -> Option<DeliveryReference> {
    let main_ref = deps.resolve_main_ref(repo).unwrap_or_else(|| "main".into());
    let pointer =
        deps.delivery_pointer(repo, branch, &main_ref, &deps.card_own_branches(task_id))?;
    let stat = deps.worktree_diff_stat(worktree.unwrap_or(repo), branch, &main_ref);
    Some(DeliveryReference {
        branch: pointer.branch,
        commit: pointer.commit,
        repo_path: repo.into(),
        stat,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Deps(Option<&'static str>);

    impl DeliveryReferenceDeps for Deps {
        fn resolve_main_ref(&self, _: &str) -> Option<String> {
            self.0.map(Into::into)
        }
        fn delivery_pointer(
            &self,
            _: &str,
            branch: &str,
            main_ref: &str,
            own: &[String],
        ) -> Option<DeliveryPointer> {
            (branch != "gone").then(|| DeliveryPointer {
                branch: branch.into(),
                commit: Some(format!("{main_ref}+{}", own.join(","))),
            })
        }
        fn worktree_diff_stat(&self, cwd: &str, _: &str, main_ref: &str) -> Option<DiffStat> {
            (cwd == "/wt" && main_ref == "origin/main").then(|| DiffStat {
                files_changed: 3,
                ..Default::default()
            })
        }
        fn card_own_branches(&self, task: &str) -> Vec<String> {
            vec![format!("own-{task}")]
        }
    }

    #[test]
    fn the_main_ref_is_resolved_first_and_used_by_both_questions() {
        let got =
            resolve_delivery_reference(&Deps(Some("origin/main")), "/r", "b", Some("/wt"), "t")
                .unwrap();
        assert_eq!(
            (got.commit.as_deref(), got.stat.map(|s| s.files_changed)),
            (Some("origin/main+own-t"), Some(3))
        );
        let got = resolve_delivery_reference(&Deps(None), "/r", "b", None, "t").unwrap();
        assert_eq!(
            (got.commit.as_deref(), got.stat),
            (Some("main+own-t"), None)
        );
        assert_eq!(
            resolve_delivery_reference(&Deps(None), "/r", "gone", None, "t"),
            None
        );
    }
}
