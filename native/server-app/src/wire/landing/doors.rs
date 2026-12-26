//! The doors of the landing the card reconciler knocks on (`onAutoLand` in
//! `server/boot/tasks-router.ts`). All of them block.

use super::{not_wired, LandingDesk};

impl LandingDesk {
    /// `relaunchLand`: a land that was decided and did not reach main, asked again.
    pub(crate) fn relaunch_land(&self, _project_id: &str, _task_id: &str) -> Result<(), String> {
        Err(not_wired("the land queue asked again"))
    }
    /// `returnConflict`: the conflict step on a card in review; `false` = nothing was done.
    pub(crate) fn return_conflict(&self, _project_id: &str, _task_id: &str) -> Result<bool, String> {
        Err(not_wired("the conflict step"))
    }
    /// `reviewBounce`: the card goes back to its author with these words; `false` = the board kept it.
    pub(crate) fn review_bounce(&self, _project_id: &str, _task_id: &str, _why: &str) -> bool {
        false
    }
    /// `autoLandIsWaiting`: an automatic land that waits for open turns.
    pub(crate) fn auto_land_is_waiting(&self, _task_id: &str) -> bool {
        false
    }
}
