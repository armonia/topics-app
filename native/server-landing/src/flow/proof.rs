//! `tasks-land-proof.ts`: proof that a delivery is already on main (ancestor, or
//! a merged pull request): the card closes without measuring the bar again.

use super::words::ALREADY_ON_MAIN_NOTE;
use super::{open_steps, text, Flow};
use crate::api::LandOutcome;
use crate::ports::flow::Merger;
use crate::ports::WorkOnMain;

impl Flow {
    /// `None` when nothing proves the commit landed: the normal land goes on.
    pub(super) fn settle_if_already_landed(&self, merger: &dyn Merger, project_id: &str, task_id: &str, to_merge: &str, automatic: bool) -> Result<Option<(LandOutcome, String)>, String> {
        let repo = merger.land_repo_path(task_id).map_err(|e| e.0)?.filter(|r| !r.is_empty());
        let on_main = repo.as_deref().and_then(|r| self.ports.host.already_landed_proof(r, task_id, to_merge)).and_then(Result::ok).flatten().filter(|p| !p.is_empty());
        let proof = match on_main {
            Some(proof) => Some(proof),
            None => merger.landed_pull_request_proof(task_id, to_merge).and_then(Result::ok).flatten().filter(|p| !p.is_empty()).map(|_| to_merge.to_owned()),
        };
        let Some(proof) = proof else { return Ok(None) };
        // Arriving is not staying: none of the proofs says the work was not taken back since.
        match repo.as_deref().and_then(|r| self.ports.host.work_still_on_main(r, to_merge)) {
            Some(WorkOnMain::Gone) => return self.hold_undone(project_id, task_id, to_merge).map(Some),
            Some(WorkOnMain::Unclear) => return self.wait_for_git(project_id, task_id, automatic).map(Some),
            Some(WorkOnMain::There) | None => {}
        }
        // The landing badge is best-effort.
        let _ = self.ports.host.stamp_landing(task_id, "landed");
        self.note(task_id, Some("service"), ALREADY_ON_MAIN_NOTE)?;
        let closed = self.ports.cards.settle_landed(task_id, &format!("landed: already on main ({proof})"))?;
        self.publish(project_id, task_id);
        if let Some(closed) = &closed {
            if text(closed, "status") != Some("done") {
                let open = open_steps(&self.bundle(task_id, Some(project_id)).map(|b| b.children).unwrap_or_default());
                if !open.is_empty() {
                    self.note(task_id, None, &format!("Il lavoro è su main, ma la card NON si chiude: restano {} sottotask aperti ({}). Chiudili o archiviali, poi approva questa card.", open.len(), open.join(", ")))?; // allow-italian: note on the card
                }
            } else {
                self.stop_card_processes(task_id);
                if let Some(dispatcher) = &self.ports.dispatcher {
                    dispatcher.on_blocker_done(task_id);
                }
                if self.cut_live_turn(closed, "il lavoro di questa card è atterrato su main: il turno non serve più", "superseded") { // allow-italian: reason kept on the attempt
                    self.note(task_id, None, "Fermato l'agente che stava ancora lavorando su questa card: il suo lavoro è appena atterrato su main.")?; // allow-italian: note on the card
                }
            }
        }
        self.ports.host.reap_after_land(task_id, "landed")?;
        // The land through GitHub's merge queue ends here: the release is asked
        // for the newest main, since the local one may not have the merge yet.
        if let Some(repo) = &repo {
            self.release_landed_main(task_id, repo, None)?;
        }
        Ok(Some((LandOutcome::Landed, format!("already on main: {proof}"))))
    }
}
