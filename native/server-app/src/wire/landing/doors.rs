//! The doors of the landing the card reconciler knocks on (`onAutoLand` in
//! `server/boot/tasks-router.ts`). All of them block.

use topics_server_landing::ports::flow::FlowCiPhase;

use super::LandingDesk;

impl LandingDesk {
    /// `relaunchLand`: a land that was decided and did not reach main, asked again.
    pub(crate) fn relaunch_land(&self, project_id: &str, task_id: &str) -> Result<(), String> {
        self.quiet_refusal()?;
        if let Some(why) = self.auto_land_refusal(task_id) {
            return Err(why);
        }
        self.flow().relaunch_land(project_id, task_id)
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
    #[allow(dead_code)] // For the wiring of the paired computers, which does not ask yet.
    pub(crate) fn conflict_before_review(&self, task_id: &str, repo: &str, branch: &str) -> Result<Option<String>, String> {
        self.flow().conflict_before_review(&self.host, task_id, repo, branch)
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
