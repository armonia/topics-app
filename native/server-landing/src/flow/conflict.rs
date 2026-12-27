//! The router's side of the conflict step (`tasks-land-conflict.ts`): the door
//! the review sweep and the reconciler knock on, and what a land that hit a
//! conflict does with the card.

use std::sync::Arc;

use serde_json::Value;
use topics_server_core::{reconciler_mode, step_owners};

use super::words::stayed_closed_line;
use super::{filled, owned, text, Flow};
use crate::api::same_commit;
use crate::auto_merge::{AutoLandOutcome, RealignConflict};
use crate::conflict::git::{branch_head, sync_branch_head, BranchHead};
use crate::conflict::{conflict_instructions, ConflictPlan, ConflictStep, Instructions};
use crate::history::delivery_conflict_gate::{conflict_refusal_for_branch, GateCard};
use crate::ports::flow::{CiReturn, Retraction};
use crate::ports::history::LandText;
use crate::ports::StepMark;

/// The files a land saw conflict, by who said so.
#[derive(Clone, Copy, Default)]
pub(super) struct Seen<'a> {
    /// Bringing main into the branch.
    pub realign: Option<&'a RealignConflict>,
    /// GitHub refuses the pull request.
    pub pull_request: Option<&'a [String]>,
    /// The merge into the local main.
    pub merge: Option<&'a [String]>,
}

fn named(files: &[String]) -> String {
    files
        .iter()
        .take(20)
        .cloned()
        .collect::<Vec<_>>()
        .join(", ")
}

impl Flow {
    pub(super) fn conflict_step(&self) -> ConflictStep<'_> {
        ConflictStep {
            store: self.ports.store.as_ref(),
            cards: self.ports.cards.as_ref(),
            host: self.ports.host.as_ref(),
            conflicts: self.ports.conflicts.as_ref(),
        }
    }

    /// A question about the owners of a card: unreadable is an error, never "nobody chose".
    fn owners<T>(
        &self,
        query: impl Fn(
            &topics_server_core::rusqlite::Connection,
        ) -> topics_server_core::rusqlite::Result<T>,
    ) -> Result<T, String> {
        let mut out = Err("the owners of the card could not be read".to_owned());
        self.ports
            .store
            .with(&mut |db| out = query(db).map_err(|e| e.to_string()));
        out
    }

    /// `ai`, `person` or `ai_ask`. The merge switch plays no part in this step.
    pub(super) fn conflict_owner(&self, task_id: &str) -> Result<String, String> {
        self.owners(|db| Ok(step_owners::card_owners(db, task_id, false)?.conflict))
    }

    pub(super) fn agent_barred(&self, task_id: &str) -> Result<bool, String> {
        self.owners(|db| step_owners::agent_barred(db, task_id))
    }

    pub(super) fn waits_on_person(&self, task_id: &str, commit: &str) -> Result<bool, String> {
        self.owners(|db| step_owners::delivery_waits_on_person(db, task_id, commit))
    }

    pub(super) fn is_held(&self, task_id: &str) -> Result<bool, String> {
        self.owners(|db| step_owners::is_held(db, task_id))
    }

    pub(super) fn reconciler_on(&self, project_id: &str) -> bool {
        self.owners(|db| Ok(reconciler_mode::is_reconciler_on(db, project_id)))
            .unwrap_or(false)
    }

    /// An independent reviewer clears every commit that lands alone: the one that
    /// runs by the clock, or the reconciler's.
    pub(super) fn reviewer_runs(&self, project_id: &str) -> bool {
        self.scheduled_minutes(project_id) > 0 || self.reconciler_on(project_id)
    }

    /// The land will not take this commit: the card says it is a person's turn.
    pub(super) fn left_to_person(&self, task_id: &str, commit: Option<&str>) {
        match self
            .ports
            .conflicts
            .mark(task_id, StepMark::PersonLook(commit))
        {
            Ok(false) => {}
            Ok(true) => self.publish_card(task_id),
            Err(error) => self.log(&format!("[land] {task_id}: not left to a person: {error}")),
        }
    }

    fn publish_card(&self, task_id: &str) {
        if let Some(task) = self.task(task_id, None) {
            self.updated_frame(text(&task, "projectId").unwrap_or(""), &task);
        }
    }

    /// The send-back just refused met one of the caps: the red rounds, or the
    /// review to work bounces.
    fn capped_out(&self, project_id: &str, task_id: &str) -> bool {
        let Some(got) = self
            .bundle(task_id, None)
            .filter(|b| text(&b.task, "status") == Some("review"))
        else {
            return false;
        };
        // With the reconciler "on" the red rounds cap nothing: its single count writes the question.
        self.ports
            .thread_rules
            .held_by_bounce_cap(text(&got.task, "description"))
            || (!self.reconciler_on(project_id)
                && self.ports.conflicts.red_rounds_spent(&got.comments))
    }

    /// `onConflictForPerson`: said once per commit.
    pub fn leave_conflict_to_person(
        &self,
        task_id: &str,
        commit: Option<&str>,
    ) -> Result<(), String> {
        if self
            .ports
            .conflicts
            .mark(task_id, StepMark::ConflictForPerson(commit))?
        {
            self.note(task_id, Some("service"), "La consegna è in conflitto con main e il conflitto è tuo: tocca a una persona risolverlo.")?; // allow-italian: note on the card
            self.publish_card(task_id);
        }
        Ok(())
    }

    /// The node door: a delivery that does not merge goes back to its run. With
    /// `conflict = person` it enters review and says it is theirs.
    pub fn conflict_before_review(
        &self,
        words: &dyn LandText,
        task_id: &str,
        repo: &str,
        branch: &str,
    ) -> Result<Option<String>, String> {
        let owner = self.conflict_owner(task_id)?;
        if owner == "person" {
            return Ok(None);
        }
        let comments = self
            .bundle(task_id, None)
            .map(|b| b.comments)
            .unwrap_or_default();
        let conflicts = self.ports.conflicts.as_ref();
        let mut said = None;
        self.ports.store.with(&mut |db| {
            let card = GateCard {
                db,
                conflicts,
                task_id,
                comments: &comments,
                ask_after: owner == "ai_ask",
            };
            said =
                conflict_refusal_for_branch(conflicts.runner(), words, repo, branch, Some(&card));
        });
        Ok(said)
    }

    /// `returnConflict`: a card in review whose delivery does not merge. `true` =
    /// it was cured or sent back.
    pub fn return_conflict(&self, project_id: &str, task_id: &str) -> Result<bool, String> {
        let Some(task) = self
            .task(task_id, Some(project_id))
            .filter(|t| text(t, "status") == Some("review"))
        else {
            return Ok(false);
        };
        if self.card_turn_is_live(&task) {
            return Ok(false);
        }
        let owner = self.conflict_owner(task_id)?;
        // `conflict = person`: nothing automatic, the card only says it is theirs.
        if owner == "person" || self.agent_barred(task_id)? {
            self.ports.conflicts.mark(
                task_id,
                StepMark::ConflictForPerson(text(&task, "deliveryCommit")),
            )?;
            return Ok(false);
        }
        let step = self.conflict_step();
        let back = match step.plan(task_id, &[], false)? {
            ConflictPlan::Refreshed => return Ok(true),
            ConflictPlan::Send(back) => back,
            ConflictPlan::Wait(why) => {
                self.log(&format!("[conflict] {task_id}: {why}"));
                return Ok(false);
            }
            ConflictPlan::Exhausted => return Ok(false),
        };
        // A card already asking a person something is refused for that, not for a cap.
        let asking = text(&task, "humanAsk").is_some_and(|ask| !ask.trim().is_empty());
        if !self
            .ports
            .ci
            .bounce_with_reason(project_id, task_id, &back.message, "red")
        {
            if !asking && self.capped_out(project_id, task_id) {
                step.capped(&back)?;
            }
            return Ok(false);
        }
        step.sent(&back)?;
        if owner == "ai_ask" {
            self.ports.conflicts.mark(task_id, StepMark::ConflictByAi)?;
        }
        Ok(true)
    }

    /// `landConflict`: a land that hit a conflict. A closed card never reopens
    /// because a merge failed, whoever closed it.
    pub(super) fn land_conflict(
        &self,
        project: &str,
        task: &str,
        to_merge: Option<&str>,
        seen: Seen<'_>,
    ) -> Result<(), String> {
        let files = seen
            .realign
            .map(|rc| rc.files.as_slice())
            .or(seen.pull_request)
            .or(seen.merge)
            .unwrap_or_default();
        let on = |files: &[String]| format!(" su {} file: {}", files.len(), named(files)); // allow-italian: note on the card
        let conflict_line = match seen.pull_request {
            Some(pr) => {
                let on = if pr.is_empty() { String::new() } else { on(pr) };
                format!("La PR della card è in conflitto con main{on}. Non ho landato niente. ")
                // allow-italian: note on the card
            }
            None => format!(
                "Merge automatico in conflitto con main{}. ",
                seen.merge.map(on).unwrap_or_default()
            ), // allow-italian: note on the card
        };
        let behind = seen.realign.map(|rc| {
            let shown = if files.is_empty() { "nessun file elencabile".to_owned() } else { named(files) }; // allow-italian: note on the card
            format!("Il ramo era indietro di {} commit su main e riportare main dentro il ramo ha fatto conflitto su {} file: {shown}. Non ho landato niente. ", rc.behind, files.len()) // allow-italian: note on the card
        });
        // Read again after the merge: the card may have been closed or reopened meanwhile.
        let now = self.task(task, Some(project));
        let status = now.as_ref().and_then(|c| owned(c, "status"));
        if let Some(kept) = now
            .as_ref()
            .filter(|c| c["status"] == "done")
            .map(stayed_closed_line)
        {
            let first = behind.unwrap_or(conflict_line);
            let _ = self.ports.host.stamp_landing(task, "unlanded");
            return self.note(task, None, &format!("{first}{kept}"));
        }
        let owner = self.conflict_owner(task)?;
        if owner == "person" || self.agent_barred(task)? {
            self.ports
                .conflicts
                .mark(task, StepMark::ConflictForPerson(to_merge))?;
            return self.note(task, None, &format!("{conflict_line}Non ho portato niente su main: il conflitto tocca a una persona."));
            // allow-italian: note on the card
        }
        // The step first: it cures a generated list itself, names the cards and counts the rounds.
        let step = self.conflict_step();
        let plan = if status.as_deref() == Some("review") {
            step.plan(task, files, true)
                .unwrap_or_else(ConflictPlan::Wait)
        } else {
            ConflictPlan::Wait("the card is not in review".into())
        };
        let back = match plan {
            // Not merged: the card waits in review, to be landed again or taken by a person.
            ConflictPlan::Refreshed | ConflictPlan::Exhausted => return Ok(()),
            ConflictPlan::Send(back) => Some(back),
            ConflictPlan::Wait(why) => {
                self.log(&format!("[conflict] {task}: {why}"));
                None
            }
        };
        if owner == "ai_ask" {
            self.ports.conflicts.mark(task, StepMark::ConflictByAi)?;
        }
        let status_reason = match seen.realign {
            Some(rc) => format!(
                "riportare main nel ramo (indietro di {}) ha fatto conflitto",
                rc.behind
            ), // allow-italian: history of the card
            None => "il land ha fatto conflitto con main".to_owned(), // allow-italian: history of the card
        };
        let sent_back = self.ports.cards.retract(&Retraction {
            task_id: task,
            project_id: project,
            status: "in_progress",
            status_reason: Some(&status_reason),
        })?;
        // The bounce cap can refuse the move: the card stays in review for the owner, and nobody resumes.
        if let (Some("review"), Some(back)) = (text(&sent_back, "status"), &back) {
            return step.capped(back);
        }
        if text(&sent_back, "status") != Some("in_progress") {
            return Ok(());
        }
        let note = match behind {
            Some(behind) => format!("{behind}Rimando all'agent per riconciliare."), // allow-italian: note on the card
            None => format!("{conflict_line}Rimando all'agent per risolvere."), // allow-italian: note on the card
        };
        self.note(task, None, &note)?;
        match back {
            Some(back) => {
                self.send_back_after_land(project, task, &back.message);
                step.sent(&back)
            }
            None => {
                self.send_back_after_land(
                    project,
                    task,
                    &conflict_instructions(&Instructions {
                        files,
                        who: &[],
                        new_branch: None,
                        node: false,
                    }),
                );
                Ok(())
            }
        }
    }

    /// `relaunchLand`: a land that was decided and did not reach main, asked again.
    /// Never straight into the queue: with no recheck the CI phase reads it as a
    /// person's decision, and an automatic one would skip its checks.
    pub fn relaunch_land(self: &Arc<Self>, project_id: &str, task_id: &str) -> Result<(), String> {
        let task = self.task(task_id, Some(project_id));
        let Some((task, intent)) = task
            .as_ref()
            .and_then(|t| Some((t, filled(t, "landIntent")?)))
        else {
            return Err("nobody asked for this land".into());
        };
        if text(task, "autoMergeIntent") == Some("no") {
            return Err("this card waits for a person's approval".into());
        }
        if intent == "auto" {
            let lander = self.auto_lander().ok_or("no automatic lander")?;
            // The same commit is offered once, unless its land fell.
            lander.forget(task_id);
            return match lander
                .try_land(project_id, task_id, false)
                .map_err(|e| e.0)?
            {
                AutoLandOutcome::Refused => Err("the automatic land refused it".into()),
                AutoLandOutcome::Queued | AutoLandOutcome::Waiting => Ok(()),
            };
        }
        match self.ports.ci.return_or_land(project_id, task_id)? {
            CiReturn::Taken => Ok(()),
            CiReturn::Land => {
                self.enqueue_land(project_id, task_id, super::LandRunOpts::default());
                Ok(())
            }
            CiReturn::No => Err("the approved land cannot go on as the card stands".into()),
        }
    }

    pub fn auto_land_is_waiting(&self, task_id: &str) -> bool {
        self.auto_lander()
            .is_some_and(|lander| lander.is_waiting(task_id))
    }

    /// Where the delivered branch of a card points now.
    pub(super) fn head_of(&self, task_id: &str) -> BranchHead {
        let Some(branch) = self
            .task(task_id, None)
            .and_then(|t| filled(&t, "deliveryBranch").map(str::to_owned))
        else {
            return BranchHead::Unknown;
        };
        let Some(repo) = self.ports.host.integration_repo(task_id) else {
            return BranchHead::Unknown;
        };
        branch_head(self.ports.conflicts.runner(), &repo, &branch)
    }

    /// A person resolving by hand pushes to the branch and tells nobody: a
    /// delivery waiting on them is read again at every round. `true` when the head
    /// moved and the delivery was captured anew.
    pub(super) fn reread_persons_branch(&self, card: &Value) -> Result<bool, String> {
        let (Some(id), Some(branch), Some(commit)) = (
            text(card, "id"),
            filled(card, "deliveryBranch"),
            filled(card, "deliveryCommit"),
        ) else {
            return Ok(false);
        };
        if !self.waits_on_person(id, commit)? {
            return Ok(false);
        }
        let Some(repo) = self.ports.host.integration_repo(id) else {
            return Ok(false);
        };
        let BranchHead::At(head) =
            sync_branch_head(self.ports.conflicts.runner(), &repo, branch, commit)
        else {
            return Ok(false);
        };
        if same_commit(Some(&head), Some(commit)) {
            return Ok(false);
        }
        self.ports.host.capture_delivery(id)?;
        let Some(fresh) = self
            .task(id, None)
            .filter(|t| filled(t, "deliveryCommit") != Some(commit))
        else {
            return Ok(false);
        };
        self.updated_frame(text(&fresh, "projectId").unwrap_or(""), &fresh);
        Ok(true)
    }
}
