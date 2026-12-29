//! `tasks-land-nothing.ts`: a land that found nothing to merge. When a person's
//! approval closes the card, and why the same empty land is never asked twice.

use crate::api::LandOutcome;
use crate::ports::flow::FlowNote;
use topics_server_core::step_owners;

use super::{head, text, Flow};
use crate::auto_merge::person_spoke_since_review;
use crate::ports::flow::thread_comment;
use crate::ports::ThreadComment;

/// How the note of a land that found nothing to merge opens (`NOTHING_TO_LAND_HEAD`).
const NOTHING_TO_LAND_HEAD: &str = "Niente da atterrare:"; // allow-italian: the text a person reads on the card

/// The judged commit, as the note of an empty land names it (`judgedCommitTag`).
fn judged_commit_tag(commit: Option<&str>) -> String {
    commit.filter(|c| !c.is_empty()).map(|c| format!(" (commit `{}`)", head(c, 10))).unwrap_or_default()
}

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
        let Some(Ok(Some(checkout))) = self.ports.host.task_checkout(task_id) else { return false };
        matches!(self.ports.host.own_commit_files(&checkout.cwd), Ok(Some(0)))
    }

    /// The automatic close of an empty delivery needs the reviewer's word, and
    /// nothing that keeps the card for a person. What cannot be read is a no.
    fn reviewer_may_close(&self, project_id: &str, task_id: &str) -> bool {
        if !self.ports.host.merge_verdict_stands(task_id, project_id) {
            return false;
        }
        let Some(bundle) = self.bundle(task_id, Some(project_id)) else { return false };
        let Ok(settings) = self.ports.cards.board_settings(project_id) else { return false };
        let mut owners = None;
        self.ports.store.with(&mut |db| owners = step_owners::land_owners(db, task_id, settings.dispatch_auto_merge).ok());
        let ai_may = match owners {
            Some(Some(land)) => !land.held && land.owners.approval == "ai",
            // Reduced test schemas: the board's merge switch alone decides.
            Some(None) => settings.dispatch_auto_merge,
            None => false,
        };
        let thread: Vec<ThreadComment> = bundle.comments.iter().map(thread_comment).collect();
        ai_may
            && text(&bundle.task, "autoMergeIntent") != Some("no")
            && crate::records::text::js_trim(text(&bundle.task, "humanAsk").unwrap_or("")).is_empty()
            && !person_spoke_since_review(self.ports.thread_rules.as_ref(), text(&bundle.task, "reviewAt"), &thread)
    }

    /// The work reached main and is not all there now: the card stays in review, and its commit is not judged again.
    pub(super) fn hold_undone(&self, project_id: &str, task_id: &str, commit: &str) -> Result<(LandOutcome, String), String> {
        let reason = "il lavoro consegnato è entrato su main e poi è stato annullato o riscritto, in tutto o in parte"; // allow-italian: reason on the card
        let _ = self.ports.cards.set_land_intent(task_id, None);
        let content = format!("{NOTHING_TO_LAND_HEAD} {reason}{}. La card resta in review.", judged_commit_tag(Some(commit))); // allow-italian: note on the card
        self.ports.cards.add_comment(&FlowNote { task_id, author: "system", content: &content, once: true, ..FlowNote::default() })?;
        self.publish(project_id, task_id);
        Ok((LandOutcome::Skipped, reason.to_owned()))
    }

    /// The delivery now in review was judged "unire" and its land found nothing to merge: no other review is owed on it.
    pub(super) fn judged_with_nothing_to_land(&self, project_id: &str, task_id: &str) -> bool {
        let Some(bundle) = self.bundle(task_id, Some(project_id)) else { return false };
        let since = text(&bundle.task, "reviewAt").unwrap_or("");
        let tag = judged_commit_tag(text(&bundle.task, "deliveryCommit"));
        if tag.is_empty() {
            return false;
        }
        let found = bundle.comments.iter().any(|c| {
            text(c, "content").is_some_and(|t| t.starts_with(NOTHING_TO_LAND_HEAD) && t.contains(&tag)) && text(c, "createdAt").unwrap_or("") >= since
        });
        found && self.ports.host.merge_verdict_stands(task_id, project_id)
    }

    /// The land decision is always dropped, or the sweep puts the card back for
    /// the same empty land. On a branch verified empty the card closes when a
    /// person asked for the land or a reviewer's "unire" stands on it; anything
    /// else stays in review with the explanation.
    pub(super) fn settle_nothing(&self, project_id: &str, task_id: &str, reason: &str, empty: &Empty<'_>) {
        // Read before it is dropped: the CI phase asks an automatic land without a `recheck`.
        let automatic = empty.automatic || self.task(task_id, Some(project_id)).is_some_and(|c| text(&c, "landIntent") == Some("auto"));
        if let Err(error) = self.ports.cards.set_land_intent(task_id, None) {
            self.log(&format!("[land] land decision not cleared for {task_id}: {error}"));
        }
        let in_review = self.task(task_id, Some(project_id)).is_some_and(|c| text(&c, "status") == Some("review"));
        if !in_review || !empty.verified_empty || (automatic && !self.reviewer_may_close(project_id, task_id)) {
            return self.explain_nothing_to_land(project_id, task_id, reason);
        }
        let closed = (|| -> Result<(), String> {
            let why = if automatic { "verdetto «unire» del revisore" } else { "approvata da una persona" }; // allow-italian: note on the card
            self.note(task_id, None, &format!("Niente da fondere ({reason}): {why}, la card si chiude senza land."))?; // allow-italian: note on the card
            let by = empty.signer.unwrap_or(if automatic { "system" } else { "user" });
            let done = self.ports.cards.approve(task_id, project_id, by)?;
            if let Some(on) = empty.landed_on.filter(|c| !c.is_empty()) {
                let short = head(on, 10);
                self.note(task_id, Some("service"), &format!("Già su main: i file della consegna sono identici a quelli del commit {short}."))?; // allow-italian: note on the card
                self.ports.cards.settle_landed(task_id, &format!("landed: the code is on main ({short})"))?;
            }
            let fresh = self.task(task_id, Some(project_id)).unwrap_or(done);
            self.updated_frame(project_id, &fresh);
            Ok(())
        })();
        if let Err(error) = closed {
            self.log(&format!("[land] approval without commits failed for {task_id}: {error}"));
            self.explain_nothing_to_land(project_id, task_id, reason);
        }
    }

    /// The card stays where it is with the reason written; only on a card in review.
    pub fn explain_nothing_to_land(&self, project_id: &str, task_id: &str, reason: &str) {
        let Some(card) = self.task(task_id, Some(project_id)).filter(|c| text(c, "status") == Some("review")) else {
            return;
        };
        let tag = judged_commit_tag(text(&card, "deliveryCommit"));
        let said = self.note(task_id, None, &format!("{NOTHING_TO_LAND_HEAD} {reason}{tag}. Non è stato fuso niente, quindi la card resta in review. Se il lavoro è già su main (o non ce n'era), approvala tu; altrimenti guarda il ramo e rilancia «Landa su main».")); // allow-italian: note on the card
        match said {
            Ok(()) => self.publish(project_id, task_id),
            Err(error) => self.log(&format!("[land] nota «niente da atterrare» non scritta per {task_id}: {error}")), // allow-italian: line of the server log
        }
    }
}
