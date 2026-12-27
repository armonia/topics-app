//! `tasks-land-nothing.ts`: a land that found nothing to merge. When a person's
//! approval closes the card, and why the same empty land is never asked twice.

use super::{head, text, Flow};

/// What `settle` knows about the empty land.
#[derive(Default)]
pub(super) struct Empty<'a> {
    /// The automatic land's last look: a person's gesture has none.
    pub automatic: bool,
    pub verified_empty: bool,
    pub signer: Option<&'a str>,
    /// The main commit that carries the delivered files.
    pub landed_on: Option<&'a str>,
}

impl Flow {
    /// True only when the branch is VERIFIED to carry no commit of its own;
    /// unknown counts as "has commits". Asked before the worktree is reaped.
    pub(super) fn branch_has_no_own_commits(&self, task_id: &str) -> bool {
        let Some(Ok(Some(checkout))) = self.ports.host.task_checkout(task_id) else {
            return false;
        };
        matches!(self.ports.host.own_commit_files(&checkout.cwd), Ok(Some(0)))
    }

    /// The land decision is always dropped, or the sweep puts the card back for
    /// the same empty land. A person's land on a branch verified empty closes the
    /// card; anything else stays in review with the explanation.
    pub(super) fn settle_nothing(
        &self,
        project_id: &str,
        task_id: &str,
        reason: &str,
        empty: &Empty<'_>,
    ) {
        if let Err(error) = self.ports.cards.set_land_intent(task_id, None) {
            self.log(&format!(
                "[land] land decision not cleared for {task_id}: {error}"
            ));
        }
        let in_review = self
            .task(task_id, Some(project_id))
            .is_some_and(|c| text(&c, "status") == Some("review"));
        if !in_review || empty.automatic || !empty.verified_empty {
            return self.explain_nothing_to_land(project_id, task_id, reason);
        }
        let closed = (|| -> Result<(), String> {
            self.note(task_id, None, &format!("Niente da fondere ({reason}): approvata da una persona, la card si chiude senza land."))?; // allow-italian: note on the card
            let done =
                self.ports
                    .cards
                    .approve(task_id, project_id, empty.signer.unwrap_or("user"))?;
            if let Some(on) = empty.landed_on.filter(|c| !c.is_empty()) {
                let short = head(on, 10);
                self.note(task_id, Some("service"), &format!("Già su main: i file della consegna sono identici a quelli del commit {short}."))?; // allow-italian: note on the card
                self.ports
                    .cards
                    .settle_landed(task_id, &format!("landed: the code is on main ({short})"))?;
            }
            let fresh = self.task(task_id, Some(project_id)).unwrap_or(done);
            self.updated_frame(project_id, &fresh);
            Ok(())
        })();
        if let Err(error) = closed {
            self.log(&format!(
                "[land] approval without commits failed for {task_id}: {error}"
            ));
            self.explain_nothing_to_land(project_id, task_id, reason);
        }
    }

    /// The card stays where it is with the reason written; only on a card in review.
    pub fn explain_nothing_to_land(&self, project_id: &str, task_id: &str, reason: &str) {
        if !self
            .task(task_id, Some(project_id))
            .is_some_and(|c| text(&c, "status") == Some("review"))
        {
            return;
        }
        let said = self.note(task_id, None, &format!("Niente da atterrare: {reason}. Non è stato fuso niente, quindi la card resta in review. Se il lavoro è già su main (o non ce n'era), approvala tu; altrimenti guarda il ramo e rilancia «Landa su main».")); // allow-italian: note on the card
        match said {
            Ok(()) => self.publish(project_id, task_id),
            Err(error) => self.log(&format!(
                "[land] nota «niente da atterrare» non scritta per {task_id}: {error}"
            )), // allow-italian: line of the server log
        }
    }
}
