//! `captureDelivery` (`task-delivery-capture.ts`): the card's branch, its own
//! commit, the size of its change and the labels of the files it touched. Every
//! question git does not answer writes nothing.

use std::path::Path;
use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_landing::history::delivery_ref_keep::keep_delivery_commit;
use topics_server_landing::history::task_delivery_capture::{capture_delivery, DeliveryCaptureDeps};
use topics_server_landing::history::task_delivery_reference::{
    resolve_delivery_reference, DeliveryPointer, DeliveryReference, DeliveryReferenceDeps, DiffStat,
};
use topics_server_landing::history::Git;
use topics_server_landing::ports::history::TaskFile;
use topics_server_landing::ports::{DiffStat as RecordedStat, MergeCard};
use topics_server_worktrees::api as trees;

use super::super::review::{git_ports, on_board};
use super::super::tasks::Board;
use super::{records, LandingDesk};

struct Capture<'a> {
    desk: &'a LandingDesk,
    board: Arc<Board>,
}

/// `TaskFile` as `server-tasks-api` hands it out.
fn files(found: Option<Value>) -> Option<Vec<TaskFile>> {
    found?.as_array()?.iter().map(|f| Some(TaskFile { path: f["path"].as_str()?.to_string(), added: f["added"].as_bool()? })).collect()
}

/// The questions about one card's own commits.
struct Reference {
    own: Vec<String>,
}

impl DeliveryReferenceDeps for Reference {
    fn resolve_main_ref(&self, repo: &str) -> Option<String> {
        Some(trees::resolve_main_ref(Path::new(repo)).to_string())
    }
    fn delivery_pointer(&self, repo: &str, branch: &str, main_ref: &str, own_refs: &[String]) -> Option<DeliveryPointer> {
        let options = trees::OwnCommitsOptions { main_ref, own_refs, ..Default::default() };
        trees::delivery_pointer(Path::new(repo), branch, &options).map(|p| DeliveryPointer { branch: p.branch, commit: p.commit })
    }
    fn worktree_diff_stat(&self, cwd: &str, branch: &str, main_ref: &str) -> Option<DiffStat> {
        let found = trees::worktree_diff_stat(Path::new(cwd), Some(branch), main_ref)?;
        Some(DiffStat { files_changed: found.files_changed, insertions: found.insertions, deletions: found.deletions })
    }
    fn card_own_branches(&self, _task_id: &str) -> Vec<String> {
        self.own.clone()
    }
}

impl DeliveryCaptureDeps for Capture<'_> {
    fn delivery_reference(&self, task_id: &str) -> Result<Option<DeliveryReference>, String> {
        let Some(found) = self.desk.delivery_ref(task_id) else { return Ok(None) };
        let reference = Reference { own: self.desk.host.own_branches(task_id).map_err(|t| t.0)? };
        Ok(resolve_delivery_reference(&reference, &found.repo_path, &found.branch, found.worktree_path.as_deref(), task_id))
    }
    fn keep_delivery_commit(&self, repo: &str, task_id: &str, commit: &str) {
        // Best effort: a ref never blocks a delivery.
        keep_delivery_commit(Git::query(self.desk.runner().as_ref()), repo, task_id, commit);
    }
    fn record_delivery(&self, task_id: &str, branch: &str, commit: Option<&str>, stat: Option<DiffStat>) -> Result<(), String> {
        let count = |n: u64| i64::try_from(n).ok();
        let stat = stat.and_then(|s| Some(RecordedStat { files: count(s.files_changed)?, insertions: count(s.insertions)?, deletions: count(s.deletions)? }));
        records::run_on(&self.board, &records::own_readers(&self.board), |r| r.record_delivery(task_id, Some(branch), commit, stat))
    }
    fn derive_labels(&self, task_id: &str, files: &[TaskFile]) -> Result<(), String> {
        let id = task_id.to_string();
        let files: Vec<Value> = files.iter().map(|f| json!({ "path": f.path, "added": f.added })).collect();
        on_board(self.board.clone(), move |svc| svc.derive_labels_from_diff(&id, &files).map(drop))
    }
    fn checkout(&self, task_id: &str) -> Option<String> {
        let found = self.desk.host.worktree_of(task_id).map_err(|t| eprintln!("[delivery] worktree of {task_id}: {}", t.0)).ok()??;
        (found.mode == "branch" && Path::new(&found.abs_path).is_dir()).then_some(found.abs_path)
    }
    fn own_commit_files(&self, cwd: &str) -> Option<Vec<TaskFile>> {
        let found = topics_server_tasks_api::own_commit_files(&git_ports(self.desk.host.ctx.db.clone()), cwd, &topics_server_core::work_branch::of(std::path::Path::new(cwd)));
        files(found.map_err(|e| eprintln!("[delivery] own files of {cwd}: {e}")).ok()?)
    }
    fn own_branch_files(&self, repo: &str, branch: &str) -> Option<Vec<TaskFile>> {
        let found = topics_server_tasks_api::own_branch_files(&git_ports(self.desk.host.ctx.db.clone()), repo, branch, &topics_server_core::work_branch::of(std::path::Path::new(repo)));
        files(found.map_err(|e| eprintln!("[delivery] own files of {branch}: {e}")).ok()?)
    }
}

/// `true` when the card now has a branch to show.
pub(super) fn capture(desk: &LandingDesk, board: Arc<Board>, task_id: &str) -> bool {
    capture_delivery(&Capture { desk, board }, task_id)
}
