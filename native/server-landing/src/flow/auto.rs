//! How `tasks-land.ts` wires the automatic land and the measure of a node's
//! delivery to the board: both engines live in `auto_merge` and `github`.

use std::sync::{Arc, Weak};
use std::time::Duration;

use serde_json::Value;

use super::{checks_delivery::LegRequest, filled, owned, text, Flow, LandRunOpts};
use crate::auto_merge::{AutoLandBoard, AutoLandCard, AutoLander};
use crate::conflict::git::BranchHead;
use crate::github::land_stall::LandStall;
use crate::github::node_delivery_meter::{
    CheckoutAt, CiFirst, MeterPorts, MeteredCard, NodeDeliveryCheckout, NodeDeliveryMeter,
};
use topics_server_core::step_owners;

use crate::ports::flow::{thread_comment, CardBundle, ChecksLeg};
use crate::ports::{Answer, AutoLandDeps, BeforeMerge, CardReading, PersonPath, Thrown};

/// The flow as the engines see it. Weak: the flow owns the engines.
struct Wired(Weak<Flow>);

impl Wired {
    fn flow(&self) -> Answer<Arc<Flow>> {
        self.0
            .upgrade()
            .ok_or_else(|| Thrown("the router is gone".into()))
    }
}

impl Flow {
    pub(super) fn archived(&self, task_id: &str) -> bool {
        let mut archived = false;
        self.ports.store.with(&mut |db| {
            archived = db
                .query_row("SELECT archived FROM tasks WHERE id = ?", [task_id], |r| {
                    r.get::<_, Option<i64>>(0)
                })
                .ok()
                .flatten()
                .unwrap_or(0)
                != 0;
        });
        archived
    }

    pub(super) fn auto_land_board(&self, project_id: &str) -> Result<AutoLandBoard, String> {
        let settings = self.ports.cards.board_settings(project_id)?;
        Ok(AutoLandBoard {
            auto_merge: settings.dispatch_auto_merge,
            declared_checks: settings.review_checks.len(),
            scheduled_review: Some(self.reviewer_runs(project_id)),
            require_verdict: true,
        })
    }

    /// The card as the verdict reads it, with the `archived` flag of the row.
    pub(super) fn verdict_card(&self, bundle: &CardBundle) -> Result<AutoLandCard, String> {
        let mut card: AutoLandCard =
            serde_json::from_value(bundle.task.clone()).map_err(|e| e.to_string())?;
        let id = text(&bundle.task, "id").unwrap_or("");
        card.archived = Some(self.archived(id));
        let board = self.auto_land_board(text(&bundle.task, "projectId").unwrap_or(""))?;
        // Unreadable owners refuse the land: nothing merges "because we did not know".
        let mut read = Ok(None);
        self.ports
            .store
            .with(&mut |db| read = step_owners::land_owners(db, id, board.auto_merge));
        if let Some(found) =
            read.map_err(|e| format!("who does the card's steps could not be read: {e}"))?
        {
            card.held = Some(found.held);
            card.person_review_ok = found.person_review_ok;
            card.conflict_asked = Some(found.conflict_asked);
            card.owners = Some(found.owners);
        }
        Ok(card)
    }

    /// The host is asked again a moment before the merge, ahead of the recheck:
    /// nothing is noted as landed alone over its refusal.
    fn refusing_recheck(self: &Arc<Self>, task_id: &str, recheck: BeforeMerge) -> BeforeMerge {
        let (flow, task) = (Arc::downgrade(self), task_id.to_owned());
        Arc::new(move |sha: Option<&str>| {
            let Some(flow) = flow.upgrade() else {
                return Ok(Some("the router is gone".to_owned()));
            };
            if let Some(why) = flow.ports.host.land_refusal(&task) {
                if let Some(lander) = flow.auto_lander() {
                    lander.forget(&task);
                }
                return Ok(Some(why));
            }
            recheck(sha)
        })
    }

    pub(super) fn wire_auto_lander(self: &Arc<Self>) {
        let deps = Arc::new(Wired(Arc::downgrade(self)));
        let lander = AutoLander::new(
            deps,
            self.ports.thread_rules.clone(),
            Arc::new(LandStall::new(Some(3), None)),
            self.options.auto_land,
        );
        let _ = self.lander.set(lander);
    }

    pub(super) fn wire_node_meter(self: &Arc<Self>) {
        let ports = Arc::new(Wired(Arc::downgrade(self)));
        let _ = self
            .meter
            .set(NodeDeliveryMeter::new(ports, self.options.meter));
    }

    /// A delivery entered review: the orphans are closed, then the CI phase takes it.
    pub fn after_delivery(&self, project_id: &str, task_id: &str) -> Result<(), String> {
        self.close_orphan_attempts(task_id);
        self.ports.ci.after_delivery(project_id, task_id)
    }
}

impl AutoLandDeps for Wired {
    fn read(&self, task_id: &str, project_id: &str) -> Answer<Option<CardReading>> {
        let flow = self.flow()?;
        let Some(bundle) = flow.bundle(task_id, Some(project_id)) else {
            return Ok(None);
        };
        let task = flow.verdict_card(&bundle).map_err(Thrown)?;
        Ok(Some(CardReading {
            task,
            comments: bundle.comments.iter().map(thread_comment).collect(),
        }))
    }
    fn board(&self, project_id: &str) -> Answer<AutoLandBoard> {
        self.flow()?.auto_land_board(project_id).map_err(Thrown)
    }
    fn land(&self, project_id: &str, task_id: &str, recheck: BeforeMerge) -> Answer<()> {
        let flow = self.flow()?;
        if let Some(why) = flow.ports.host.land_refusal(task_id) {
            flow.log(&format!("[auto-land] {task_id}: {why}"));
            return Ok(());
        }
        let recheck = flow.refusing_recheck(task_id, recheck);
        let opts = LandRunOpts {
            no_realign: true,
            recheck: Some(recheck),
            ..LandRunOpts::default()
        };
        flow.enqueue_land(project_id, task_id, opts);
        Ok(())
    }
    fn note(&self, task_id: &str, note: &str) -> Answer<()> {
        self.flow()?
            .note(task_id, Some("service"), note)
            .map_err(Thrown)
    }
    fn note_stale_checks(
        &self,
        task_id: &str,
        checks_commit: Option<&str>,
        delivery_commit: &str,
    ) -> Answer<()> {
        self.flow()?
            .ports
            .review
            .note_stale_checks(task_id, checks_commit, delivery_commit);
        Ok(())
    }
    fn files(&self, task_id: &str, commit: &str) -> Answer<Option<Vec<String>>> {
        self.flow()?
            .ports
            .host
            .delivery_files(task_id, commit)
            .unwrap_or(Ok(None))
            .map_err(Thrown)
    }
    fn referenced(
        &self,
        task_id: &str,
        commit: &str,
        files: &[String],
    ) -> Answer<Option<Vec<String>>> {
        self.flow()?
            .ports
            .host
            .delivery_referenced(task_id, commit, files)
            .unwrap_or(Ok(None))
            .map_err(Thrown)
    }
    fn live_turns(&self, inside_land: bool) -> Answer<Option<u64>> {
        self.flow()?
            .ports
            .host
            .live_turns(inside_land)
            .transpose()
            .map_err(Thrown)
    }
    fn card_turn_live(&self, task_id: &str) -> Answer<bool> {
        let flow = self.flow()?;
        Ok(flow
            .task(task_id, None)
            .is_some_and(|c| flow.card_turn_is_live(&c)))
    }
    fn head(&self, task_id: &str) -> Answer<BranchHead> {
        Ok(self.flow()?.head_of(task_id))
    }
    fn head_moved(&self, task_id: &str) {
        let Ok(flow) = self.flow() else { return };
        let task = task_id.to_owned();
        flow.clone().ports.host.spawn(Box::new(move || {
            match flow.ports.host.capture_delivery(&task) {
                Ok(()) => {
                    if let Some(card) = flow.task(&task, None) {
                        flow.updated_frame(text(&card, "projectId").unwrap_or(""), &card);
                    }
                }
                Err(error) => flow.log(&format!(
                    "[auto-land] {task}: new head not captured: {error}"
                )),
            }
        }));
    }
    fn left_to_person(&self, task_id: &str, commit: &str) {
        if let Ok(flow) = self.flow() {
            flow.left_to_person(task_id, Some(commit));
        }
    }
    fn sight_delegated(&self, task_id: &str, project_id: &str) -> Answer<bool> {
        Ok(self.flow()?.ports.host.sight_delegated(task_id, project_id))
    }
    fn person_paths(&self, project_id: &str) -> Answer<Vec<PersonPath>> {
        Ok(self
            .flow()?
            .ports
            .cards
            .workflow_rules(project_id)
            .map_err(Thrown)?
            .person_paths)
    }
    /// A board with a CI phase does not wait for every open turn of the server.
    fn waits_for_turns(&self, task_id: &str) -> Answer<bool> {
        let flow = self.flow()?;
        let project = flow
            .task(task_id, None)
            .and_then(|c| filled(&c, "projectId").map(str::to_owned));
        Ok(project.is_none_or(|p| flow.ports.ci.board_mode(&p) == "off"))
    }
    fn log(&self, line: &str) {
        if let Ok(flow) = self.flow() {
            flow.log(line);
        }
    }
}

impl MeterPorts for Wired {
    fn card(&self, task_id: &str) -> Option<MeteredCard> {
        let flow = self.0.upgrade()?;
        let task: Value = flow.task(task_id, None)?;
        let mut node_run_id = None;
        flow.ports.store.with(&mut |db| {
            node_run_id = db
                .query_row(
                    "SELECT node_run_id FROM tasks WHERE id = ?",
                    [task_id],
                    |r| r.get::<_, Option<String>>(0),
                )
                .ok()
                .flatten();
        });
        Some(MeteredCard {
            status: owned(&task, "status").unwrap_or_default(),
            project_id: owned(&task, "projectId").unwrap_or_default(),
            delivery_branch: owned(&task, "deliveryBranch"),
            delivery_commit: owned(&task, "deliveryCommit"),
            node_run_id,
        })
    }
    fn has_declared_checks(&self, project_id: &str) -> bool {
        self.0.upgrade().is_some_and(|f| {
            f.ports
                .cards
                .board_settings(project_id)
                .is_ok_and(|s| !s.review_checks.is_empty())
        })
    }
    fn entry_ci(&self, task_id: &str) -> Result<Option<String>, String> {
        self.flow()
            .map_err(|e| e.0)?
            .ports
            .host
            .node_entry_ci(task_id)
    }
    fn ci_first(&self) -> Option<Arc<dyn CiFirst>> {
        self.0.upgrade()?.ports.host.node_ci()
    }
    fn stopping(&self) -> bool {
        self.0.upgrade().is_none_or(|f| f.ports.checks.stopping())
    }
    fn can_checkout(&self) -> bool {
        self.0
            .upgrade()
            .is_some_and(|f| f.ports.host.can_node_checkout())
    }
    fn checkout(&self, task_id: &str) -> Result<Option<Arc<dyn NodeDeliveryCheckout>>, String> {
        self.flow()
            .map_err(|e| e.0)?
            .ports
            .host
            .node_checkout(task_id)
    }
    fn run_gate(
        &self,
        task_id: &str,
        project_id: &str,
        leg: Duration,
        at: CheckoutAt,
    ) -> Result<bool, String> {
        let flow = self.flow().map_err(|e| e.0)?;
        let mut request = LegRequest::new(
            task_id,
            project_id,
            u64::try_from(leg.as_millis()).unwrap_or(u64::MAX),
        );
        request.checkout = Some(Arc::new(move |target: Option<&str>| {
            let at = at(target);
            Some(crate::ports::flow::CheckoutRef {
                cwd: at.cwd,
                commit: at.commit,
            })
        }));
        Ok(flow.run_checks_gate(&request) == Some(ChecksLeg::Pending))
    }
    fn cancel_gate(&self, task_id: &str) -> Result<(), String> {
        let flow = self.flow().map_err(|e| e.0)?;
        flow.cancel_checks(task_id);
        // The checkout goes next: it stays until nothing of the run is left in it.
        while flow.ports.gate.is_running(task_id) {
            std::thread::sleep(Duration::from_millis(50));
        }
        Ok(())
    }
    fn recapture(&self, task_id: &str) -> Result<(), String> {
        let flow = self.flow().map_err(|e| e.0)?;
        flow.ports.host.capture_delivery(task_id)?;
        if let Some(task) = flow.task(task_id, None) {
            flow.updated_frame(text(&task, "projectId").unwrap_or(""), &task);
        }
        Ok(())
    }
    /// A red measure goes back to its agent; anything else is offered to the automatic land.
    fn try_land(&self, project_id: &str, task_id: &str) -> Result<(), String> {
        let flow = self.flow().map_err(|e| e.0)?;
        if flow.ports.ci.bounce_red(project_id, task_id)? {
            return Ok(());
        }
        flow.after_delivery(project_id, task_id)
    }
    fn note(&self, task_id: &str, note: &str) {
        if let Some(flow) = self.0.upgrade() {
            // The log line is the fallback record.
            let _ = flow.note(task_id, Some("service"), note);
        }
    }
    fn red_comment(&self, task_id: &str) -> Result<Option<String>, String> {
        self.flow()
            .map_err(|e| e.0)?
            .ports
            .ci
            .red_comment_of(task_id)
    }
    fn log(&self, line: &str) {
        if let Some(flow) = self.0.upgrade() {
            flow.log(line);
        }
    }
}
