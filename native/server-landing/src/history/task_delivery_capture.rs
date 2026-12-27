//! The delivery snapshot, in one place: the card's own branch, commit and size,
//! then the labels from the files touched. Best effort: git may never refuse a
//! delivery, and without a label a person closes the card.

use super::task_delivery_reference::{DeliveryReference, DiffStat};
use super::text::filled;
use crate::ports::history::TaskFile;

pub trait DeliveryCaptureDeps {
    /// The card's own branch and commit. `Ok(None)`: nothing to photograph.
    fn delivery_reference(&self, task_id: &str) -> Result<Option<DeliveryReference>, String>;
    /// Plants the ref that keeps the commit alive; its failure is ignored.
    fn keep_delivery_commit(&self, repo: &str, task_id: &str, commit: &str);
    /// `stat: None` is "not measured", never zero. Writes `tasks`.
    fn record_delivery(
        &self,
        task_id: &str,
        branch: &str,
        commit: Option<&str>,
        stat: Option<DiffStat>,
    ) -> Result<(), String>;
    /// Writes the labels of the card.
    fn derive_labels(&self, task_id: &str, files: &[TaskFile]) -> Result<(), String>;
    /// The card's worktree, when it has one here.
    fn checkout(&self, task_id: &str) -> Option<String>;
    /// `None`: cannot be counted, so no label is written.
    fn own_commit_files(&self, cwd: &str) -> Option<Vec<TaskFile>>;
    /// The same for a branch with no worktree on this machine.
    fn own_branch_files(&self, repo: &str, branch: &str) -> Option<Vec<TaskFile>>;
}

/// `true` when the card now has a branch to show.
pub fn capture_delivery(deps: &dyn DeliveryCaptureDeps, task_id: &str) -> bool {
    let Ok(Some(delivered)) = deps.delivery_reference(task_id) else {
        return false;
    };
    let repo = filled(Some(&delivered.repo_path));
    // The ref BEFORE the column: a crash in between must not leave a sha nothing keeps.
    if let (Some(repo), Some(commit)) = (repo, filled(delivered.commit.as_deref())) {
        deps.keep_delivery_commit(repo, task_id, commit);
    }
    if deps
        .record_delivery(
            task_id,
            &delivered.branch,
            delivered.commit.as_deref(),
            delivered.stat,
        )
        .is_err()
    {
        return false;
    }
    let files = match deps.checkout(task_id) {
        Some(cwd) => deps.own_commit_files(&cwd),
        None => repo.and_then(|repo| deps.own_branch_files(repo, &delivered.branch)),
    };
    if let Some(files) = files {
        let _ = deps.derive_labels(task_id, &files);
    }
    true
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    struct Deps {
        delivered: Result<Option<DeliveryReference>, String>,
        checkout: bool,
        record_fails: bool,
        did: RefCell<Vec<String>>,
    }

    impl DeliveryCaptureDeps for Deps {
        fn delivery_reference(&self, _: &str) -> Result<Option<DeliveryReference>, String> {
            self.delivered.clone()
        }
        fn keep_delivery_commit(&self, repo: &str, _: &str, commit: &str) {
            self.did.borrow_mut().push(format!("keep {repo} {commit}"));
        }
        fn record_delivery(
            &self,
            _: &str,
            branch: &str,
            _: Option<&str>,
            stat: Option<DiffStat>,
        ) -> Result<(), String> {
            self.did
                .borrow_mut()
                .push(format!("record {branch} {}", stat.is_some()));
            if self.record_fails {
                Err("no".into())
            } else {
                Ok(())
            }
        }
        fn derive_labels(&self, _: &str, files: &[TaskFile]) -> Result<(), String> {
            self.did
                .borrow_mut()
                .push(format!("labels {}", files[0].path));
            Err("labels never fail a delivery".into())
        }
        fn checkout(&self, _: &str) -> Option<String> {
            self.checkout.then(|| "/wt".into())
        }
        fn own_commit_files(&self, cwd: &str) -> Option<Vec<TaskFile>> {
            Some(vec![TaskFile {
                path: cwd.into(),
                added: true,
            }])
        }
        fn own_branch_files(&self, repo: &str, branch: &str) -> Option<Vec<TaskFile>> {
            Some(vec![TaskFile {
                path: format!("{repo}:{branch}"),
                added: true,
            }])
        }
    }

    fn capture(
        delivered: Result<Option<DeliveryReference>, String>,
        checkout: bool,
        record_fails: bool,
    ) -> (bool, Vec<String>) {
        let deps = Deps {
            delivered,
            checkout,
            record_fails,
            did: RefCell::default(),
        };
        let wrote = capture_delivery(&deps, "t");
        (wrote, deps.did.into_inner())
    }

    #[test]
    fn the_ref_comes_before_the_column_and_the_labels_last() {
        let delivery = |commit: Option<&str>| {
            Ok(Some(DeliveryReference {
                branch: "b".into(),
                commit: commit.map(Into::into),
                repo_path: "/r".into(),
                stat: None,
            }))
        };
        assert_eq!(
            capture(delivery(Some("c")), true, false),
            (
                true,
                vec![
                    "keep /r c".into(),
                    "record b false".into(),
                    "labels /wt".into()
                ]
            )
        );
        assert_eq!(
            capture(delivery(None), false, false),
            (true, vec!["record b false".into(), "labels /r:b".into()])
        );
        assert_eq!(
            capture(delivery(None), false, true),
            (false, vec!["record b false".into()])
        );
        assert_eq!(capture(Ok(None), true, false), (false, vec![]));
        assert_eq!(capture(Err("git".into()), true, false), (false, vec![]));
    }
}
