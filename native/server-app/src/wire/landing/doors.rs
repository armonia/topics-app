//! The doors of the landing the card reconciler knocks on (`onAutoLand` in
//! `server/boot/tasks-router.ts`). All of them block.

use std::sync::Arc;

use topics_server_landing::github::approval_merge_group_gate::ApprovalCiGate;
use topics_server_landing::ports::flow::FlowCiPhase;
use topics_server_landing::ports::{ApprovalBoard, Cards};

use topics_server_agents_around::services::work_ref_gate;
use topics_server_landing::history::delivery_branch_ref::DeliveryBranchDeps;

use super::LandingDesk;
use crate::wire::tasks_api::host::card::WorkRef;

impl LandingDesk {
    /// `relaunchLand`: a land that was decided and did not reach main, asked again.
    pub(crate) fn relaunch_land(&self, project_id: &str, task_id: &str) -> Result<(), String> {
        self.quiet_refusal()?;
        if let Some(why) = self.auto_land_refusal(task_id) {
            return Err(why);
        }
        self.flow().relaunch_land(project_id, task_id)
    }
    /// `createApprovalCiGate`: what the merge queue already said of a card's branch.
    pub(crate) fn approval_gate(&self, cards: Arc<dyn Cards>, board: Arc<dyn ApprovalBoard>) -> ApprovalCiGate {
        ApprovalCiGate { cards, board, runner: self.host.runner.clone(), github: Arc::new(self.host.github()) }
    }
    /// `returnConflict`: the conflict step on a card in review; `false` = nothing was done.
    pub(crate) fn return_conflict(&self, project_id: &str, task_id: &str) -> Result<bool, String> {
        self.flow().return_conflict(project_id, task_id)
    }
    /// `onConflictForPerson`: the card says, once per commit, that the conflict is theirs.
    pub(crate) fn leave_conflict_to_person(&self, task_id: &str, commit: Option<&str>) -> Result<(), String> {
        self.flow().leave_conflict_to_person(task_id, commit)
    }
    /// The conflict step at the door of a delivery made on another machine
    /// (`workRefBeforeReview`): the message for the run, or `None` to go on.
    fn conflict_before_review(&self, task_id: &str, repo: &str, branch: &str) -> Result<Option<String>, String> {
        self.flow().conflict_before_review(&self.host, task_id, repo, branch)
    }
    /// `workRefBeforeReview`: what a planted branch must have before its card enters
    /// review: the work it is about, and a merge into main.
    pub(crate) fn work_ref_before_review(&self, task_id: &str, branch: &str) -> Result<Option<String>, String> {
        let task = topics_server_landing::ports::flow::FlowCards::get(&self.flow_host(), task_id, None);
        let project = task.and_then(|b| b.task["projectId"].as_str().map(str::to_string));
        let Some(repo) = project.and_then(|p| self.host.board_repo_path(&p)) else { return Ok(None) };
        let root = self.host.app.upgrade().ok_or("the server is closing")?.root.clone();
        let missing = work_ref_gate::work_ref_refusal_for_branch(&WorkRef { root }, std::path::Path::new(&repo), branch).map_err(|e| e.to_string())?;
        match missing {
            Some(missing) => Ok(Some(missing)),
            None => self.conflict_before_review(task_id, &repo, branch),
        }
    }
    /// `reviewBounce`: the card goes back to its author with these words; `false` = the board kept it.
    pub(crate) fn review_bounce(&self, project_id: &str, task_id: &str, why: &str) -> bool {
        self.flow_host().bounce_with_reason(project_id, task_id, why, "no-outcome")
    }
    /// `autoLandIsWaiting`: an automatic land that waits for open turns.
    pub(crate) fn auto_land_is_waiting(&self, task_id: &str) -> bool {
        self.flow().auto_land_is_waiting(task_id)
    }
}
