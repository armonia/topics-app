//! The sweep of the review cards (`tasks-land.ts`): every card gets the verdict
//! again, so a timer lost to a restart strands nothing.

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::Value;

use super::words::{MAX_TECHNICAL_BOUNCES, TECHNICAL_ASK_NOTE};
use super::{filled, head, lock, text, Flow};
use crate::api::LandingPhase;
use crate::auto_merge::{person_spoke_since_review, scheduled_review_cmd};
use crate::ports::flow::thread_comment;
use crate::ports::{Card, ThreadComment};

impl Flow {
    fn column(&self, task_id: &str, column: &'static str) -> Option<String> {
        let mut out = None;
        let sql = format!("SELECT {column} FROM tasks WHERE id = ?");
        self.ports.store.with(&mut |db| {
            out = db
                .query_row(&sql, [task_id], |r| r.get::<_, Option<String>>(0))
                .ok()
                .flatten();
        });
        out
    }

    /// An open technical question goes back to its agent: it is not a card that
    /// waits for a person. `true` when it left review.
    fn bounce_technical_ask(&self, card: &Value) -> bool {
        if self.card_turn_is_live(card) {
            return false;
        }
        let id = text(card, "id").unwrap_or("");
        let project = text(card, "projectId").unwrap_or("");
        let print = ["updatedAt", "reviewAt", "humanAsk", "humanAskClass"]
            .map(|f| text(card, f).unwrap_or(""))
            .join("\u{1}");
        if lock(&self.sweeping).read_without_bounce.get(id) == Some(&print) {
            return false;
        }
        let Some(bundle) = self.bundle(id, Some(project)) else {
            return false;
        };
        // Every early return below depends only on the row and its thread.
        lock(&self.sweeping)
            .read_without_bounce
            .insert(id.to_owned(), print);
        let thread: Vec<ThreadComment> = bundle.comments.iter().map(thread_comment).collect();
        let rules = self.ports.thread_rules.as_ref();
        let last_agent = thread.iter().rev().find(|c| {
            rules.author_kind(c.author.as_deref()) == "agent"
                && c.kind.as_deref() == Some("comment")
        });
        let ask = text(card, "humanAsk");
        let Some(question) = self
            .ports
            .review
            .open_question(ask, last_agent.map(|c| c.content.as_str()))
            .filter(|q| !q.is_empty())
        else {
            return false;
        };
        if lock(&self.sweeping).sorted_asks.get(id) == Some(&question) {
            return false;
        }
        // Only a question an agent wrote is judged: by origin, not by words.
        if !self
            .ports
            .review
            .ask_is_agents_own(ask, self.column(id, "human_ask_by").as_deref())
        {
            return false;
        }
        // A person who wrote after the question is answering it.
        if person_spoke_since_review(rules, text(&bundle.task, "reviewAt"), &thread) {
            return false;
        }
        lock(&self.sweeping)
            .sorted_asks
            .insert(id.to_owned(), question.clone());
        if thread
            .iter()
            .filter(|c| c.content.starts_with(TECHNICAL_ASK_NOTE))
            .count()
            >= MAX_TECHNICAL_BOUNCES
        {
            return false;
        }
        if self
            .ports
            .review
            .classify_ask(&question, text(card, "humanAskClass"))
            != "agent"
        {
            return false;
        }
        lock(&self.sweeping).read_without_bounce.remove(id);
        self.log(&format!(
            "[review-sweep] {}: domanda tecnica, torna all'agente",
            head(id, 8)
        )); // allow-italian: line of the server log
        self.ports.ci.bounce_with_reason(
            project,
            id,
            &self.ports.review.technical_ask_note(&question),
            "answer",
        )
    }

    /// The reviewer cleared this commit, read from the row's bar: the list carries none.
    fn reviewer_cleared(&self, task_id: &str, commit: &str) -> bool {
        let rows: Vec<Value> = self
            .column(task_id, "checks_json")
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default();
        let cmd = scheduled_review_cmd(commit);
        rows.iter()
            .any(|r| text(r, "cmd") == Some(cmd.as_str()) && r["ok"] == Value::Bool(true))
    }

    /// What a person did with the card and its branch, before anything lands it.
    /// `true` = the card is not to be looked at further in this round.
    fn settled_first(&self, card: &Value) -> Result<bool, String> {
        let id = text(card, "id").unwrap_or("");
        // "I'll take it": nothing automatic touches the card.
        if self.is_held(id)? {
            return Ok(true);
        }
        if self.card_turn_is_live(card) {
            return Ok(false);
        }
        if self.reread_persons_branch(card)? {
            return Ok(true);
        }
        // With the merge switch off nothing lands, and a conflict is still the AI's: its redelivery is settled too.
        let theirs = self.waits_on_person(id, text(card, "deliveryCommit").unwrap_or(""))?;
        let settles = !self.agent_barred(id)?
            && (!theirs
                || (text(card, "autoMergeIntent") == Some("no")
                    && self.conflict_owner(id)? != "person"));
        Ok(settles && self.conflict_step().settle(id)?)
    }

    /// A land of this card is queued, running or in the CI lane.
    fn land_in_flight(&self, project_id: &str, task_id: &str) -> bool {
        let queued = self
            .landings()
            .status(task_id)
            .is_some_and(|t| matches!(t.phase, LandingPhase::Queued | LandingPhase::Running));
        queued
            || self
                .ports
                .ci
                .pending(project_id)
                .iter()
                .any(|p| p == task_id)
    }

    /// Returns how many cards were offered to the automatic land.
    pub fn sweep_auto_land(self: &Arc<Self>) -> Result<usize, String> {
        let mut asked = 0;
        self.ports.ci.sweep_after_land();
        let rows = self.ports.cards.list_review();
        let in_review: Vec<String> = rows
            .iter()
            .filter_map(|t| text(t, "id").map(str::to_owned))
            .collect();
        let known: HashSet<&str> = in_review.iter().map(String::as_str).collect();
        if let Some(lander) = self.auto_lander() {
            lander.forget_except(&in_review);
        }
        // A card back in review after hours starts a fresh wait.
        self.wait_stall
            .keep_only(&in_review.iter().cloned().collect());
        lock(&self.sweeping)
            .read_without_bounce
            .retain(|id, _| known.contains(id.as_str()));
        for card in &self.ports.review.order_for_sweep(rows) {
            let id = text(card, "id").unwrap_or("");
            let project = text(card, "projectId").unwrap_or("");
            let human = text(card, "landIntent") == Some("human");
            let state = text(card, "checksState");
            // An error stops this card alone: nothing is offered on owners nobody could read.
            match self.settled_first(card) {
                Ok(false) => {}
                Ok(true) => continue,
                Err(error) => {
                    self.log(&format!("[review-sweep] {}: {error}", head(id, 8)));
                    continue;
                }
            }
            // A card the bounce cap handed to a person is left alone, unless a person asked to land it since.
            if !human
                && self
                    .ports
                    .thread_rules
                    .held_by_bounce_cap(self.column(id, "description").as_deref())
            {
                continue;
            }
            if self.bounce_technical_ask(card) {
                continue;
            }
            if state == Some("fail") {
                if self.ports.ci.bounce_red(project, id)? {
                    continue;
                }
                // A red of another commit is history: the delivered one gets measured below.
                if !self.ports.review.unmeasured_in_review(card) {
                    continue;
                }
            }
            if state == Some("unknown") {
                if let Some(full) = self
                    .task(id, Some(project))
                    .filter(|c| self.ports.review.ci_verdict_missing(c))
                {
                    self.ports.review.ask_ci_to_run_again(&full);
                }
            }
            // A board that covers classes judges a card its bar says nothing about by sense alone.
            if self.covered_without_bar(card) {
                if self.scheduled_minutes(project) > 0 && !self.card_turn_is_live(card) {
                    self.start_scheduled_pass(card, false);
                }
                if filled(card, "deliveryCommit").is_none() {
                    continue;
                }
            }
            // A decided land is asked before the measure: GitHub runs no CI on a conflicting pull request, so it may never end.
            let decided = filled(card, "landIntent").is_some();
            if decided
                && !self.card_turn_is_live(card)
                && !self.land_in_flight(project, id)
                && self.ports.review.probe_conflict(card)
            {
                continue;
            }
            if self.ports.review.unmeasured_in_review(card) && !self.covered_without_bar(card) {
                let queued = self
                    .node_meter()
                    .is_some_and(|m| m.is_measuring(id) || m.is_queued(id));
                if !self.ports.review.is_measuring(id)
                    && !queued
                    && self.ports.review.has_free_slot()
                    && !self.card_turn_is_live(card)
                {
                    self.ports.review.remeasure_in_review(card);
                }
                continue;
            }
            if !decided
                && state == Some("pass")
                && !self.card_turn_is_live(card)
                && self.ports.review.probe_conflict(card)
            {
                continue;
            }
            // The CI phase lives in memory: a person's decision in no queue is put back.
            if human {
                if !self.ports.ci.pending(project).iter().any(|p| p == id) {
                    self.ports.ci.return_to_ci_phase(project, id);
                }
                continue;
            }
            // The reviewer's clearing row is what lets the automatic land say yes.
            let review_on = self.reviewer_runs(project);
            if state == Some("pass") {
                self.start_scheduled_pass(card, false);
            }
            let invisible = card
                .get("labels")
                .and_then(Value::as_array)
                .is_some_and(|l| l.iter().any(|l| text(l, "label") == Some("invisibile"))); // allow-italian: the label of the board
            let offered = if review_on || self.ports.host.sight_delegated(id, project) {
                state == Some("pass")
            } else {
                invisible && state == Some("pass")
            };
            if !offered {
                // Judged fit by the reviewer, yet not a delivery that lands alone: a person's turn.
                if let Some(commit) = filled(card, "deliveryCommit")
                    .filter(|c| state == Some("pass") && self.reviewer_cleared(id, c))
                {
                    self.left_to_person(id, Some(commit));
                }
                continue;
            }
            asked += 1;
            if let Some(lander) = self.auto_lander() {
                lander.try_land(project, id, true).map_err(|e| e.0)?;
            }
        }
        Ok(asked)
    }

    /// The card witnessed on main (`landedOnMain`).
    pub fn landed_on_main(&self, card: &Value) -> bool {
        self.ports.ci.landed_on_main(&Card(card.clone()))
    }
}
