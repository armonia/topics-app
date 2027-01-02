//! The CI phase of the land: `server-review::CiPhase` behind the flow's port.

use topics_server_core::rusqlite::OptionalExtension;
use topics_server_landing::api::{LandRunOpts, LandingTicket};
use topics_server_landing::ports::flow::{CiReturn, FlowCiPhase};
use topics_server_landing::ports::Card;
use topics_server_review::api::ci as ci_api;
use topics_server_review::ports::ci;

use super::{not_wired, Host, NOT_CI_PHASE};

/// The CI phase of `server-review`, the one instance of the registry: its queues
/// live in it.
impl FlowCiPhase for Host {
    fn land_then_measure(&self, project_id: &str, task_id: &str, opts: &LandRunOpts) -> Option<LandingTicket> {
        if self.ci_mode(project_id).ok()? != "after" {
            return None;
        }
        let (phase, desk) = (self.find::<ci_api::CiPhase>()?, self.desk().ok()?);
        let asked = ci::LandOptions { force: opts.force, recheck: opts.recheck.is_some() };
        desk.hold_options(task_id, Some(opts.clone()));
        let (project, task) = (project_id.to_string(), task_id.to_string());
        let ticket = self.wait(async move { phase.land_then_measure(&project, &task, &asked).await });
        desk.hold_options(task_id, None);
        ticket.ok().flatten().and_then(|t| serde_json::from_value(t).ok())
    }
    fn enter(&self, project_id: &str, task_id: &str, forced: bool, automatic: bool) -> bool {
        if self.ci_mode(project_id).is_ok_and(|mode| mode != "before") {
            return false;
        }
        let Some(phase) = self.find::<ci_api::CiPhase>() else { return false };
        let asked = ci::LandOptions { force: forced, recheck: automatic };
        let (project, task) = (project_id.to_string(), task_id.to_string());
        self.wait(async move { phase.enter_ci_phase(&project, &task, &asked).await }).unwrap_or(false)
    }
    fn pending(&self, project_id: &str) -> Vec<String> {
        self.find::<ci_api::CiPhase>().map_or_else(Vec::new, |phase| phase.pending(project_id))
    }
    /// An unreadable rule reads `off`, as in Bun; the desk asks [`Host::ci_mode`].
    fn board_mode(&self, project_id: &str) -> String {
        self.ci_mode(project_id).unwrap_or_else(|_| "off".into())
    }
    /// An error would stop the sweep for every card behind this one: the red
    /// card stays in review instead.
    fn bounce_red(&self, project_id: &str, task_id: &str) -> Result<bool, String> {
        let Some(phase) = self.find::<ci_api::CiPhase>() else { return Ok(false) };
        if self.dispatcher().is_none() {
            return Ok(false);
        }
        let (project, task) = (project_id.to_string(), task_id.to_string());
        Ok(self.wait(async move { phase.bounce_red(&project, &task).await }).and_then(|moved| moved).unwrap_or_else(|error| {
            eprintln!("[auto-land] {task_id}: red not sent back: {error}");
            false
        }))
    }
    /// A card already decided goes back to the phase, any other is offered to
    /// the automatic land.
    fn after_delivery(&self, project_id: &str, task_id: &str) -> Result<(), String> {
        let phase = self.find::<ci_api::CiPhase>().ok_or_else(|| not_wired(NOT_CI_PHASE))?;
        let (project, task) = (project_id.to_string(), task_id.to_string());
        self.wait(async move { phase.after_delivery(&project, &task).await })?
    }
    fn landed_on_main(&self, card: &Card) -> bool {
        if card.0["landingState"] != "landed" {
            return false;
        }
        let Some(id) = card.0["id"].as_str() else { return false };
        self.read(|db| db.query_row("SELECT landing_witnessed FROM tasks WHERE id = ?", [id], |r| r.get::<_, Option<i64>>(0)).optional())
            .is_ok_and(|w| w.flatten() == Some(1))
    }
    fn bounce_with_reason(&self, project_id: &str, task_id: &str, reason: &str, as_what: &str) -> bool {
        let Some(phase) = self.find::<ci_api::CiPhase>() else { return false };
        if self.dispatcher().is_none() {
            return false;
        }
        let how = match as_what {
            "answer" => ci_api::BounceAs::Answer,
            "scheduled" => ci_api::BounceAs::Scheduled,
            "no-outcome" => ci_api::BounceAs::NoOutcome,
            _ => ci_api::BounceAs::Red,
        };
        let (project, task, reason) = (project_id.to_string(), task_id.to_string(), reason.to_string());
        self.wait(async move { phase.bounce_with_reason(&project, &task, &reason, how).await }).unwrap_or(false)
    }
    /// The queue lives in memory: a decided card in none of them goes back in.
    fn return_to_ci_phase(&self, project_id: &str, task_id: &str) {
        let Some(phase) = self.find::<ci_api::CiPhase>() else { return };
        let (project, task) = (project_id.to_string(), task_id.to_string());
        if let Err(error) = self.wait(async move { phase.return_to_ci_phase(&project, &task).await }) {
            eprintln!("[ci-phase] {task_id}: {error}");
        }
    }
    fn return_or_land(&self, project_id: &str, task_id: &str) -> Result<CiReturn, String> {
        let phase = self.find::<ci_api::CiPhase>().ok_or_else(|| not_wired(NOT_CI_PHASE))?;
        let (project, task) = (project_id.to_string(), task_id.to_string());
        Ok(match self.wait(async move { phase.return_or_land(&project, &task).await })? {
            None => CiReturn::Land,
            Some(ci_api::Returned::No) => CiReturn::No,
            Some(_) => CiReturn::Taken,
        })
    }
    fn red_comment_of(&self, task_id: &str) -> Result<Option<String>, String> {
        let phase = self.find::<ci_api::CiPhase>().ok_or_else(|| not_wired(NOT_CI_PHASE))?;
        let task = task_id.to_string();
        self.wait(async move { phase.red_comment_of(&task).await })
    }
    /// The marks of the lands still to measure go back in their queue. The CI of
    /// main has its own watch, armed by the review wiring. A card silent in the phase for an hour
    /// is raised to a person.
    fn sweep_after_land(&self) {
        let Some(phase) = self.find::<ci_api::CiPhase>() else { return };
        let passes = async move {
            phase.resume_after_measures().await;
            phase.raise_stalled_path(topics_server_core::js::now_ms()).await
        };
        if let Err(error) = self.wait(passes).and_then(|raised| raised) {
            eprintln!("[ci-after] {error}");
        }
    }
}
