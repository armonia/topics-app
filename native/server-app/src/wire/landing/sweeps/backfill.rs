//! What the backfill of the deliveries asks git, for one round. It goes over every closed
//! card with no commit, thousands of them: the branches of a repository are listed once.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use topics_server_core::work_branch;
use topics_server_landing::history::audit_memory::AuditMemory;
use topics_server_landing::history::delivery_branch_ref::{resolve_delivery_branch, DeliveryBranchDeps, DeliveryWorktree, RecordedDelivery};
use topics_server_landing::history::delivery_ref_keep::keep_delivery_commit;
use topics_server_landing::history::Git;
use topics_server_landing::ports::{DeliveredBranch, DeliverySources, DiffStat, OwnCommit};
use topics_server_worktrees::api as trees;

use super::super::LandingDesk;

/// The tip of every local branch, by name.
type Tips = Arc<HashMap<String, String>>;

pub(super) struct Round<'a> {
    desk: &'a LandingDesk,
    judged: &'a AuditMemory,
    /// `None`: git did not list them, and each is asked about.
    tips: Mutex<HashMap<String, Option<Tips>>>,
}

impl<'a> Round<'a> {
    pub(super) fn new(desk: &'a LandingDesk, judged: &'a AuditMemory) -> Self {
        Self { desk, judged, tips: Mutex::default() }
    }

    fn tips(&self, repo: &str) -> Option<Tips> {
        let list = || {
            let out = trees::git(Path::new(repo), &["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/"]);
            let tip = |line: &str| line.split_once(" refs/heads/").map(|(tip, name)| (name.trim().to_owned(), tip.to_owned()));
            out.ok().then(|| Arc::new(out.stdout.lines().filter_map(tip).collect()))
        };
        self.tips.lock().unwrap_or_else(PoisonError::into_inner).entry(repo.to_owned()).or_insert_with(list).clone()
    }
}

impl DeliveryBranchDeps for Round<'_> {
    fn worktree_of_task(&self, task_id: &str) -> Option<DeliveryWorktree> {
        self.desk.host.worktree_of_task(task_id)
    }
    fn store_repo_path(&self, project_id: &str) -> Option<String> {
        self.desk.host.store_repo_path(project_id)
    }
    fn recorded_delivery(&self, task_id: &str) -> Option<RecordedDelivery> {
        self.desk.host.recorded_delivery(task_id)
    }
    fn board_repo_path(&self, board_project_id: &str) -> Option<String> {
        self.desk.host.board_repo_path(board_project_id)
    }
    fn branch_exists(&self, repo: &str, branch: &str) -> bool {
        match self.tips(repo) {
            Some(tips) => tips.contains_key(branch),
            None => DeliveryBranchDeps::branch_exists(&self.desk.host, repo, branch),
        }
    }
    fn redone_as(&self, task_id: &str, branch: &str) -> String {
        self.desk.host.redone_as(task_id, branch)
    }
    fn adopt_branch(&self, task_id: &str, branch: &str) {
        self.desk.host.adopt_branch(task_id, branch);
    }
}

impl DeliverySources for Round<'_> {
    fn delivered_branch(&self, task: &str) -> Option<DeliveredBranch> {
        resolve_delivery_branch(self, task).map(|found| DeliveredBranch { repo: found.repo_path, branch: found.branch })
    }
    fn main_ref(&self, repo: &str) -> Option<String> {
        Some(trees::resolve_main_ref(Path::new(repo)))
    }
    fn own_commit(&self, repo: &str, branch: &str, main_ref: &str) -> Option<OwnCommit> {
        let options = trees::OwnCommitsOptions { main_ref, ..Default::default() };
        trees::delivery_pointer(Path::new(repo), branch, &options).map(|p| OwnCommit { branch: p.branch, commit: p.commit })
    }
    fn diff_stat(&self, repo: &str, branch: &str) -> Option<DiffStat> {
        let found = trees::worktree_diff_stat(Path::new(repo), Some(branch), &work_branch::of(Path::new(repo)))?;
        let count = |n: u64| i64::try_from(n).ok();
        Some(DiffStat { files: count(found.files_changed)?, insertions: count(found.insertions)?, deletions: count(found.deletions)? })
    }
    fn keep_commit(&self, repo: &str, task: &str, commit: &str) {
        // Best effort: a ref never blocks a backfill.
        keep_delivery_commit(Git::query(self.desk.runner().as_ref()), repo, task, commit);
    }
    fn branch_tip(&self, repo: &str, branch: &str) -> Option<String> {
        self.tips(repo)?.get(branch).cloned()
    }
    fn judged(&self) -> Option<&AuditMemory> {
        Some(self.judged)
    }
}
