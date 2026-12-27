//! The first half of `tasks-land.ts`: the queue in front of the land, the switch
//! of the drag into Done, and what a retreat does with the agent.

use std::sync::Arc;

use topics_server_core::js;

use super::words::FRESH_SESSION_NOTE;
use super::{attempts::session_key, filled, text, Flow};
use crate::api::{LandingPhase, LandingTicket};
use crate::ports::flow::{FlowNote, Retraction};
use crate::ports::BeforeMerge;

/// What a queued land is asked besides landing.
#[derive(Clone, Default)]
pub struct LandRunOpts {
    /// The bar measured the delivered commit: publish exactly that.
    pub no_realign: bool,
    /// "Land anyway": lifts the silent-CI stop and nothing else.
    pub force: bool,
    /// The automatic land's verdict again, a moment before the merge.
    pub recheck: Option<BeforeMerge>,
    /// Who asked: an empty branch closes signed by them.
    pub signer: Option<String>,
}

impl Flow {
    /// A card the land pulled back goes to whoever has to redo the work: its
    /// session resumes; with none it goes back to the queue.
    pub(super) fn send_back_after_land(&self, project_id: &str, task_id: &str, message: &str) {
        let Some(dispatcher) = &self.ports.dispatcher else {
            return;
        };
        // Taken, or its work is a person's: the card stays where the land left it, with the note already on it.
        match self.agent_barred(task_id) {
            Ok(false) => {}
            Ok(true) => return,
            Err(error) => return self.log(&format!("[land] {task_id}: not sent back: {error}")),
        }
        let sessionless = self.task(task_id, Some(project_id)).is_some_and(|c| {
            text(&c, "status") == Some("in_progress") && filled(&c, "assignedTopicId").is_none()
        });
        if sessionless {
            match self.ports.cards.retract(&Retraction {
                task_id,
                project_id,
                status: "todo",
                status_reason: None,
            }) {
                Ok(queued) => {
                    // The requeue is what matters.
                    let _ = self.note(
                        task_id,
                        Some("service"),
                        &format!("{message}\n\n{FRESH_SESSION_NOTE}"),
                    );
                    self.updated_frame(project_id, &queued);
                    if text(&queued, "status") == Some("todo") {
                        dispatcher.on_enter_todo(project_id, task_id);
                    }
                    return;
                }
                Err(error) => self.log(&format!(
                    "[land] {task_id} non rimessa in coda dopo il ritiro: {error}"
                )), // allow-italian: line of the server log
            }
        }
        let (dispatcher, host) = (dispatcher.clone(), self.ports.host.clone());
        let (task, message) = (task_id.to_owned(), message.to_owned());
        self.ports.host.spawn(Box::new(move || {
            if let Err(error) = dispatcher.resume(&task, &message) {
                host.log(&format!(
                    "[Tasks] resume after land retreat failed for {task}: {error}"
                ));
            }
        }));
    }

    /// Cuts the LIVE turn of a card: stops the agent's processes and closes the
    /// running attempts, without touching the status. The caller has already
    /// written the final one, or the turn's end would resume the agent.
    pub fn cut_live_turn(&self, card: &serde_json::Value, reason: &str, cause: &str) -> bool {
        let id = text(card, "id").unwrap_or("");
        let running = self.running_attempts(id);
        if !self.turn_is_live_with(card, &running) {
            return false;
        }
        let mut keys: Vec<String> = Vec::new();
        let topics = std::iter::once(filled(card, "assignedTopicId"))
            .chain(running.iter().map(|a| a.topic_id.as_deref()));
        for key in topics.flatten().filter(|t| !t.is_empty()).map(session_key) {
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
        if let Some(dispatcher) = &self.ports.dispatcher {
            dispatcher.on_leave_todo(id);
        }
        for attempt in &running {
            // Cutting the turn counts more than the row.
            let _ = self
                .ports
                .attempts
                .finish(&attempt.id, "failed", None, reason);
        }
        // Tree first, turn second.
        for key in &keys {
            self.ports.host.kill_agent_tree(key);
        }
        for key in &keys {
            self.ports.host.abort_turn(key, cause);
        }
        true
    }

    /// Queues the land of a card and returns its ticket at once. Every path that
    /// lands a card goes through here.
    pub fn enqueue_land(
        self: &Arc<Self>,
        project_id: &str,
        task_id: &str,
        opts: LandRunOpts,
    ) -> LandingTicket {
        if let Some(direct) = self.ports.ci.land_then_measure(project_id, task_id, &opts) {
            return direct;
        }
        if self
            .ports
            .ci
            .enter(project_id, task_id, opts.force, opts.recheck.is_some())
        {
            let ahead = self
                .ports
                .ci
                .pending(project_id)
                .iter()
                .position(|id| id == task_id)
                .unwrap_or(0);
            return LandingTicket {
                task_id: task_id.to_owned(),
                phase: LandingPhase::Queued,
                ahead,
                queued_at: js::iso_time(js::now_ms()),
                settled_at: None,
                error: None,
                outcome: None,
                reason: None,
            };
        }
        self.land_direct(project_id, task_id, opts)
    }

    /// The land itself, behind the CI phase or instead of it.
    pub fn land_direct(
        self: &Arc<Self>,
        project_id: &str,
        task_id: &str,
        opts: LandRunOpts,
    ) -> LandingTicket {
        if let Err(error) = self.ports.host.mark_land_pending(task_id) {
            self.log(&format!(
                "[land] timbro di attesa fallito per {task_id}: {error}"
            )); // allow-italian: line of the server log
        }
        // The request leaves a trace: the queue lives in memory and a restart loses it.
        // One row per card, rewritten at every attempt.
        let receipt = FlowNote {
            task_id,
            author: "system",
            kind: Some("service"),
            content: "Land accodato: la card si chiude solo quando il merge è CONFERMATO su main.", // allow-italian: receipt on the card
            replaces: Some("Land accodato:"), // allow-italian: the opening of that receipt
            ..FlowNote::default()
        };
        match self.ports.cards.add_comment(&receipt) {
            Ok(()) => self.publish(project_id, task_id),
            Err(error) => self.log(&format!(
                "[land] traccia della richiesta non scritta per {task_id}: {error}"
            )), // allow-italian: line of the server log
        }
        let (flow, project, task) = (self.clone(), project_id.to_owned(), task_id.to_owned());
        self.landings.enqueue(project_id, task_id, move || {
            flow.land_task(&project, &task, opts).map(Some)
        })
    }

    /// Reaching Done is not pressing "Landa": the board's switch is read. Off, the
    /// card says the code is still on its branch.
    pub fn enqueue_land_on_done(
        self: &Arc<Self>,
        project_id: &str,
        task_id: &str,
        branch: &str,
    ) -> Option<LandingTicket> {
        // Settings that cannot be read do not merge.
        let on = match self.ports.cards.board_settings(project_id) {
            Ok(settings) => settings.dispatch_auto_merge,
            Err(error) => {
                self.log(&format!(
                    "[land] board settings unreadable for {project_id}: {error}"
                ));
                false
            }
        };
        if on {
            return Some(self.enqueue_land(project_id, task_id, LandRunOpts::default()));
        }
        let note = format!("Chiusa SENZA fondere: il merge automatico è spento per questa board (impostazioni della board, «Fondi su main quando la card arriva in Done»). Il lavoro resta sul branch `{branch}`. Per portarlo su main premi «Landa su main» sulla card, oppure fondilo a mano: `git merge --no-ff {branch}`."); // allow-italian: note on the card
        if let Err(error) = self.note(task_id, None, &note) {
            self.log(&format!(
                "[land] skipped-merge note not written for {task_id}: {error}"
            ));
        }
        self.publish(project_id, task_id);
        // The way out the note names has to exist: the verdict is computed now.
        let (flow, project, task) = (self.clone(), project_id.to_owned(), task_id.to_owned());
        self.ports.host.spawn(Box::new(move || {
            let _ = flow.ports.host.stamp_landing(&task, "ask");
            flow.publish(&project, &task);
        }));
        None
    }
}
