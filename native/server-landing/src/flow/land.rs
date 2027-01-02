//! `landTask` of `tasks-land.ts`: the land of one card, from the guards in front
//! of the merge to what its outcome writes on the board.

use std::path::Path;
use std::sync::Arc;

use topics_server_core::{js, work_branch};

use super::conflict::Seen;
use super::nothing::Empty;
use super::words::*;
use super::{filled, head, lock, open_steps, owned, text, Flow, LandRunOpts};
use crate::api::LandOutcome;
use crate::auto_merge::{land_fallout, AutoMergeResult, WORK_UNCLEAR, CardStatus, DeliverySnapshot, FalloutContext, LandSkipCode, Merged, Skipped};
use crate::github::land_stall::{bar_not_queued_why, clock, land_hand_to_person, StallAnswer};
use crate::ports::flow::{FlowCards, FlowHost, FlowNote, Merger, Retraction};
use crate::ports::{BeforeMerge, Card, CardNote, Cards, LandIntent, Thrown};
use crate::records::queue::LandResult;

/// The card service as `land_hand_to_person` sees it.
pub(super) struct Hand<'a> {
    pub cards: &'a dyn FlowCards,
    pub host: &'a dyn FlowHost,
}

impl LandIntent for Hand<'_> {
    fn clear_land_intent(&self, task_id: &str) -> Result<(), String> {
        self.cards.set_land_intent(task_id, None)
    }
    fn ask_person(&self, project_id: &str, task_id: &str, human_ask: &str) -> Result<Card, String> {
        self.cards.ask_person(project_id, task_id, human_ask).map(Card)
    }
}

impl Cards for Hand<'_> {
    fn card(&self, task_id: &str, project_id: Option<&str>) -> Option<Card> {
        self.cards.get(task_id, project_id).map(|b| b.card())
    }
    fn add_comment(&self, note: &CardNote<'_>) -> Result<(), String> {
        self.cards.add_comment(&FlowNote { task_id: note.task_id, author: note.author, kind: note.kind, content: note.content, ..FlowNote::default() })
    }
    fn publish(&self, project_id: &str, card: &Card) {
        self.host.broadcast(serde_json::json!({ "type": "task:updated", "projectId": project_id, "task": card.0 }));
    }
}

fn result(outcome: LandOutcome, reason: impl Into<Option<String>>) -> LandResult {
    LandResult { outcome: Some(outcome), reason: reason.into() }
}

/// What the lander says about one card, carried through the outcome branches.
struct Run<'a> {
    project: &'a str,
    task: &'a str,
    opts: &'a LandRunOpts,
}

impl Flow {
    fn hand_to_person(&self, project_id: &str, task_id: &str, why: &str) {
        let hand = Hand { cards: self.ports.cards.as_ref(), host: self.ports.host.as_ref() };
        land_hand_to_person(&hand, &hand, project_id, task_id, why);
    }

    /// A land that cannot read whether the work is still on main closes nothing and
    /// drops no decision; past the cap a person decides.
    pub(super) fn wait_for_git(&self, project_id: &str, task_id: &str, automatic_ask: bool) -> Result<(LandOutcome, String), String> {
        let reason = WORK_UNCLEAR.to_owned();
        let task = self.task(task_id, Some(project_id));
        let in_review = task.as_ref().is_some_and(|c| text(c, "status") == Some("review"));
        if let StallAnswer::GiveUp { rounds, since } = self.unread_stall.round(task_id, in_review, js::now_ms()) {
            lock(&self.unread_lands).remove(task_id);
            self.hand_to_person(project_id, task_id, &format!("{WORK_UNCLEAR} dalle {} ({rounds} giri)", clock(since))); // allow-italian: question on the card
            return Ok((LandOutcome::Skipped, reason));
        }
        let Some(task) = task.filter(|_| in_review) else { return Ok((LandOutcome::Skipped, reason)) };
        // An automatic land is offered once per commit: forgotten, the next sweep offers it again.
        if automatic_ask || text(&task, "landIntent") == Some("auto") {
            if let Some(lander) = self.auto_lander() {
                lander.forget(task_id);
            }
        } else {
            if filled(&task, "landIntent").is_none() {
                self.ports.cards.set_land_intent(task_id, Some("human"))?;
            }
            lock(&self.unread_lands).insert(task_id.to_owned());
        }
        let content = format!("Land in attesa: {WORK_UNCLEAR}. La decisione resta, riprovo al prossimo giro."); // allow-italian: note on the card
        self.ports.cards.add_comment(&FlowNote { task_id, author: "system", kind: Some("service"), content: &content, once: true, ..FlowNote::default() })?;
        self.publish(project_id, task_id);
        Ok((LandOutcome::Waiting, reason))
    }

    /// A person's land that waits for its checks is asked again by the sweep: on a board with no CI
    /// phase nobody else would. `decided`: the decision is written when the card does not say it.
    fn keep_persons_land(&self, run: &Run<'_>, decided: bool) -> Result<(), String> {
        let intent = self.task(run.task, Some(run.project)).and_then(|c| owned(&c, "landIntent")).filter(|i| !i.is_empty());
        if run.opts.recheck.is_some() || intent.as_deref() == Some("auto") {
            return Ok(());
        }
        if intent.is_none() {
            if !decided {
                return Ok(());
            }
            self.ports.cards.set_land_intent(run.task, Some("human"))?;
        }
        lock(&self.unread_lands).insert(run.task.to_owned());
        Ok(())
    }

    /// Is a land of this card waiting, by its thread: what a restart leaves of `unread_lands`.
    pub(super) fn land_waits_in_thread(&self, project_id: &str, task_id: &str) -> bool {
        let Some(bundle) = self.bundle(task_id, Some(project_id)) else { return false };
        let notes = ["Land in attesa: ", "⚠️ Land "]; // allow-italian: the notes of a land
        let last = bundle.comments.iter().rev().filter_map(|c| text(c, "content")).find(|c| notes.iter().any(|n| c.starts_with(n)));
        last.is_some_and(|c| c.starts_with(notes[0]))
    }

    /// The commit on main, or nothing proven: a missing or failing check is never a yes.
    pub fn land_proof(&self, repo: &str, commit: &str) -> Option<bool> {
        match self.ports.host.confirm_landed_on_main(repo, commit)? {
            Ok(proof) => proof,
            Err(error) => {
                self.log(&format!("[land] verifica su main fallita per {commit} {error}")); // allow-italian: line of the server log
                None
            }
        }
    }

    /// A land waits while the CI of main is red, unless the card is the repair.
    fn red_main_stop(&self, project_id: &str, task_id: &str) -> Option<String> {
        if self.repairs_main_ci(task_id) {
            return None;
        }
        self.main_red_of(project_id).ok().flatten()
    }

    /// Reads the CI of main and remembers the answer for the cards in review.
    fn main_red_of(&self, project_id: &str) -> Result<Option<String>, String> {
        let stop = self.ports.host.main_red_stop(project_id)?;
        let mut red = lock(&self.red_mains);
        if stop.is_some() {
            red.insert(project_id.to_owned());
        } else {
            red.remove(project_id);
        }
        Ok(stop)
    }

    /// Reads again only the mains known red: they turn green with nobody asking for a land.
    pub(super) fn refresh_red_mains(&self) {
        let red: Vec<String> = lock(&self.red_mains).iter().cloned().collect();
        for project_id in red {
            // An unreadable CI leaves it red.
            let _ = self.main_red_of(&project_id);
        }
    }

    /// `Err` is what Bun throws: the queue ticket carries it.
    pub fn land_task(self: &Arc<Self>, project_id: &str, task_id: &str, opts: LandRunOpts) -> Result<LandResult, String> {
        let Some(merger) = self.ports.host.auto_merge() else {
            self.note(task_id, None, "Landing non disponibile: merge automatico non configurato per questo host.")?; // allow-italian: note on the card
            self.publish(project_id, task_id);
            return Ok(result(LandOutcome::Skipped, "auto-merge not configured on this host".to_owned()));
        };
        let Some(task) = self.task(task_id, Some(project_id)) else {
            return Err(format!("task {task_id} non trovato su questa board: land annullato")); // allow-italian: error on the ticket
        };
        let done = text(&task, "status") == Some("done");
        if done && self.ports.ci.landed_on_main(&Card(task.clone())) {
            return Ok(result(LandOutcome::Landed, "already landed: witnessed on main".to_owned()));
        }
        // The backstop of every caller: a UI card with no person's sight-ok never merges.
        let bundle = self.bundle(task_id, Some(project_id));
        if let Some(hold) = self.ports.host.sight_ok_hold(bundle.as_ref(), task_id, project_id)?.filter(|h| !h.is_empty()) {
            return Err(format!("visual_ok_missing: {hold}"));
        }
        let to_merge = owned(&task, "deliveryCommit");
        // Already on main beats the unmeasured-delivery gate: nothing left to measure.
        if let Some(commit) = to_merge.as_deref().filter(|c| !c.is_empty()) {
            if let Some((outcome, reason)) = self.settle_if_already_landed(merger.as_ref(), project_id, task_id, commit, opts.recheck.is_some())? {
                return Ok(result(outcome, reason));
            }
        }
        if let Some(unmeasured) = self.unmeasured_stop(project_id, task_id, opts.force) {
            return Ok(self.refuse_unmeasured(project_id, task_id, unmeasured));
        }
        self.wait_stall.round(task_id, false, js::now_ms());
        let run = Run { project: project_id, task: task_id, opts: &opts };
        let title = text(&task, "text").unwrap_or("").to_owned();
        let delivery = DeliverySnapshot {
            branch: owned(&task, "deliveryBranch"),
            commit: to_merge,
            no_realign: opts.no_realign,
            before_merge: Some(self.before_merge(project_id, task_id, opts.recheck.clone())),
        };
        self.merge_and_record(merger.as_ref(), &run, &title, &delivery).map_err(|message| {
            self.land_failed(project_id, task_id, &message);
            message
        })
    }

    /// The last word before the merge: main's CI (the repair card passes), then
    /// the automatic land's verdict.
    fn before_merge(self: &Arc<Self>, project_id: &str, task_id: &str, recheck: Option<BeforeMerge>) -> BeforeMerge {
        let (flow, project, task) = (self.clone(), project_id.to_owned(), task_id.to_owned());
        Arc::new(move |sha: Option<&str>| {
            if let Some(stop) = flow.red_main_stop(&project, &task).filter(|s| !s.is_empty()) {
                return Ok(Some(stop));
            }
            match &recheck {
                Some(recheck) => Ok(recheck(sha).unwrap_or_else(|Thrown(error)| Some(format!("the recheck failed: Error: {error}")))),
                None => Ok(None),
            }
        })
    }

    /// The land refused before the merge: a wait keeps the decision, a refusal says why.
    fn refuse_unmeasured(self: &Arc<Self>, project_id: &str, task_id: &str, unmeasured: String) -> LandResult {
        let still_measuring = unmeasured == CHECKS_RUNNING_STOP;
        let no_ci_verdict = unmeasured == CHECKS_NO_CI_VERDICT_STOP;
        let never_measured = unmeasured == CHECKS_NEVER_MEASURED_STOP;
        let never = if never_measured { self.task(task_id, Some(project_id)) } else { None };
        // A delivery with no bar is queued for one and the decision kept, when a bar can be queued.
        let queued = never.as_ref().filter(|c| self.ports.review.unmeasured_in_review(c));
        let not_queued_why = never.as_ref().filter(|_| queued.is_none()).map(|c| bar_not_queued_why(&Card(c.clone())));
        if let Some(card) = queued {
            // The measure is what matters.
            let _ = self.ports.cards.set_land_intent(task_id, Some("human"));
            self.ports.review.remeasure_in_review(card);
        }
        let content = if still_measuring {
            "Misura in corso: atterra da sola quando finisce verde.".to_owned() // allow-italian: note on the card
        } else if never_measured && queued.is_some() {
            "La consegna non aveva nessun check: ho accodato la barra sul suo commit. Niente è stato fuso; atterra da sola appena la barra è verde.".to_owned() // allow-italian: note on the card
        } else if no_ci_verdict {
            CI_NO_VERDICT_LAND_NOTE.to_owned()
        } else {
            let why = not_queued_why.map(|w| format!(" ({w})")).unwrap_or_default();
            format!("Land rifiutato prima del merge: {unmeasured}{why}. La card resta in review.") // allow-italian: note on the card
        };
        let written = self.ports.cards.add_comment(&FlowNote {
            task_id,
            author: "system",
            kind: Some("service"),
            content: &content,
            replaces: no_ci_verdict.then_some("CI senza verdetto su"), // allow-italian: the line it replaces
            once: !still_measuring && !no_ci_verdict,
        });
        match written {
            Ok(()) => self.publish(project_id, task_id),
            Err(error) => self.log(&format!("[land] nota di rifiuto non scritta per {task_id}: {error}")), // allow-italian: line of the server log
        }
        // A wait is not a refusal, but not forever: past the cap a person decides.
        let waits = still_measuring || no_ci_verdict || (never_measured && queued.is_some());
        if let StallAnswer::GiveUp { rounds, since } = self.wait_stall.round(task_id, waits, js::now_ms()) {
            self.hand_to_person(project_id, task_id, &format!("il land aspetta un verdetto della barra dalle {} ({rounds} giri) e non arriva: {unmeasured}", clock(since))); // allow-italian: question on the card
            return result(LandOutcome::Skipped, unmeasured);
        }
        let outcome = if waits { LandOutcome::Waiting } else { LandOutcome::Skipped };
        let reason = match not_queued_why {
            Some(why) => format!("{unmeasured}: {why}"),
            None => unmeasured,
        };
        result(outcome, reason)
    }

    /// Inside the `try` of Bun: an `Err` here is a land that failed half way.
    fn merge_and_record(self: &Arc<Self>, merger: &dyn Merger, run: &Run<'_>, title: &str, delivery: &DeliverySnapshot) -> Result<LandResult, String> {
        let (project, task) = (run.project, run.task);
        let res = merger.try_merge(task, title, delivery).map_err(|e| e.0)?;
        let skipped = match &res {
            AutoMergeResult::Skipped(skipped) => Some(skipped),
            _ => None,
        };
        let code = skipped.and_then(|s| s.code);
        if code == Some(LandSkipCode::WorkUnclear) {
            let (outcome, reason) = self.wait_for_git(project, task, run.opts.recheck.is_some())?;
            return Ok(result(outcome, reason));
        }
        // The automatic land stopped itself right before the merge: nobody pressed "Landa".
        if code == Some(LandSkipCode::AutoLandStopped) {
            let reason = skipped.map(|s| s.reason.clone()).unwrap_or_default();
            let said = self.note(task, Some("service"), &format!("L'atterraggio automatico si è fermato prima del merge: {reason}. La card resta in review: su un commit nuovo con la barra verde l'atterraggio riparte da quello, altrimenti la chiude una persona.")); // allow-italian: note on the card
            match said {
                Ok(()) => self.publish(project, task),
                Err(error) => self.log(&format!("[land] nota di arresto non scritta per {task}: {error}")), // allow-italian: line of the server log
            }
            return Ok(result(LandOutcome::Skipped, reason));
        }
        let waiting = matches!(code, Some(LandSkipCode::PullRequestWaitingCi | LandSkipCode::ChecksOnNewBase));
        if waiting {
            self.keep_persons_land(run, code == Some(LandSkipCode::ChecksOnNewBase))?;
        }
        if let Some(lander) = self.auto_lander() {
            // The sweep asks again, and finds the pull request merged.
            if waiting {
                lander.forget(task);
            }
            // A land stopped on a stale base judged nothing: retried up to a cap.
            let stale = lander.stale_base_round(task, code == Some(LandSkipCode::BaseUnrefreshed), None);
            if let (false, Some(skipped)) = (stale.retry, skipped) {
                let since = clock(stale.since.unwrap_or_default());
                let why = format!("la macchina {} non riesce ad aggiornare main dalle {since} ({} land di fila fermi): {}", self.ports.host.hostname(), stale.rounds.unwrap_or_default(), skipped.reason); // allow-italian: question on the card
                self.hand_to_person(project, task, &why);
            }
        }
        // What landed is main merged into the delivery; the checks measured the delivery.
        if let AutoMergeResult::Merged(Merged { realigned: Some(realigned), .. }) = &res {
            if !realigned.is_empty() {
                let measured = self.task(task, Some(project)).is_some_and(|c| filled(&c, "checksState").is_some_and(|s| s != "running"));
                let tail = if measured { format!(" {REALIGNED_MEASURED_NOTE}") } else { String::new() };
                self.note(task, Some("service"), &format!("Riallineato prima del land: {realigned}.{tail}"))?; // allow-italian: note on the card
                if let Err(error) = self.ports.cards.clear_checks_commit(task) {
                    self.log(&format!("[land] checks_commit non azzerato per {task}: {error}")); // allow-italian: line of the server log
                }
            }
        }
        let drift = match &res {
            AutoMergeResult::Merged(m) => m.delivery_drift.as_deref(),
            AutoMergeResult::Nothing { delivery_drift, .. } => delivery_drift.as_deref(),
            _ => None,
        };
        if let Some(drift) = drift.filter(|d| !d.is_empty()) {
            self.note(task, None, &format!("⚠️ Land ≠ consegna: {drift}."))?; // allow-italian: note on the card
        }
        // Main is asked, not the merge.
        let mut proof = None;
        let mut push_failure = None;
        match &res {
            AutoMergeResult::Merged(merged) => {
                proof = self.land_proof(&merged.repo_path, &merged.commit);
                if proof == Some(false) {
                    return self.not_on_main(run, merged);
                }
                push_failure = self.close_landed(merger, run, merged, proof)?;
            }
            AutoMergeResult::Nothing { on_main, empty_against_main, undone_on_main, .. } => {
                // A branch delivered by a node has no checkout here: the land's own reading of the repo answers for it.
                let verified_empty = !undone_on_main && (on_main.is_some() || *empty_against_main || self.branch_has_no_own_commits(task));
                self.ports.host.reap_after_land(task, "nothing")?;
                let reason = if *undone_on_main { "il commit consegnato è entrato su main e poi è stato annullato" } else if on_main.is_some() { "il commit consegnato ha sui suoi file lo stesso contenuto di main" } else { "il ramo non porta commit che main non abbia" }; // allow-italian: reason on the card
                let empty = Empty { automatic: run.opts.recheck.is_some(), verified_empty, signer: run.opts.signer.as_deref(), landed_on: on_main.as_ref().map(|o| o.commit.as_str()) };
                self.settle_nothing(project, task, reason, &empty);
                if let Some(on) = on_main {
                    if self.task(task, Some(project)).is_some_and(|c| text(&c, "status") == Some("done")) {
                        // The twin pull request will not land: close it.
                        let comment = format!("Closed by the Topics board: the card's work is already on main as {}, this delivery is a duplicate.", head(&on.commit, 10));
                        self.sweep_remote(project, task, comment, on.repo_path.clone(), None);
                    }
                }
            }
            AutoMergeResult::Conflict { conflict_files, merge_conflict_files, realign_conflict, .. } => {
                let seen = Seen { realign: realign_conflict.as_ref(), pull_request: conflict_files.as_deref(), merge: merge_conflict_files.as_deref() };
                self.land_conflict(project, task, delivery.commit.as_deref(), seen)?;
            }
            AutoMergeResult::Skipped(skipped) if waiting => self.say_waiting(run, skipped),
            AutoMergeResult::Skipped(skipped) => self.land_skipped(run, skipped)?,
        }
        // The outcome the land SAW is written now; what it does not know it asks.
        let verdict = match &res {
            AutoMergeResult::Merged(_) if proof != Some(true) => "unverifiable",
            AutoMergeResult::Merged(_) if push_failure.is_some() => "unpushed",
            AutoMergeResult::Merged(_) => "landed",
            AutoMergeResult::Conflict { .. } => "unlanded",
            AutoMergeResult::Skipped(_) if code != Some(LandSkipCode::NoBranch) && !waiting => "unlanded",
            _ => "ask",
        };
        // A waiting land has no verdict yet: a stamp would show a debt on a queued card.
        if !waiting {
            let _ = self.ports.host.stamp_landing(task, verdict);
        }
        self.publish(project, task);
        let outcome = match verdict {
            _ if waiting => LandOutcome::Waiting,
            "ask" => LandOutcome::Skipped,
            "landed" | "unpushed" => LandOutcome::Landed,
            "unverifiable" => LandOutcome::Unverifiable,
            _ => LandOutcome::Unlanded,
        };
        let reason = match &res {
            AutoMergeResult::Conflict { conflict_files, merge_conflict_files, realign_conflict, .. } => Some(match (realign_conflict, conflict_files) {
                (Some(rc), _) => format!("il ramo era indietro di {} commit e il realign ha fatto conflitto", rc.behind), // allow-italian: reason on the ticket
                (None, Some(files)) if files.is_empty() => "la PR della card è in conflitto con main".to_owned(), // allow-italian: reason on the ticket
                (None, Some(files)) => format!("la PR della card è in conflitto con main ({})", files.iter().take(20).cloned().collect::<Vec<_>>().join(", ")), // allow-italian: reason on the ticket
                (None, None) => {
                    let on = merge_conflict_files.as_ref().map(|files| format!(" ({})", files.iter().take(20).cloned().collect::<Vec<_>>().join(", "))).unwrap_or_default();
                    format!("il merge ha fatto conflitto con main{on}") // allow-italian: reason on the ticket
                }
            }),
            AutoMergeResult::Skipped(s) if verdict == "unlanded" => Some(s.reason.clone()),
            // An empty reason must never read as "accepted": nothing was landed.
            AutoMergeResult::Skipped(_) if code == Some(LandSkipCode::NoBranch) => Some("nessun ramo di consegna: non c'è niente da atterrare e la card NON risulta su main".to_owned()), // allow-italian: reason on the ticket
            _ => None,
        };
        Ok(LandResult { outcome: Some(outcome), reason })
    }

    /// The merge exited zero and main says no: the card does not close, the worktree stays.
    fn not_on_main(&self, run: &Run<'_>, merged: &Merged) -> Result<LandResult, String> {
        let (commit, repo) = (&merged.commit, &merged.repo_path);
        let reason = format!("il merge e' uscito zero ma il commit {commit} NON risulta su main in {repo}"); // allow-italian: reason on the ticket
        self.note(run.task, None, &format!("⚠️ Land NON confermato: il merge è uscito zero ma il commit `{commit}` NON risulta su main in `{repo}`. La card resta dov'è e il branch è stato conservato. Controlla su quale ramo è il checkout, poi rilancia «Landa su main»."))?; // allow-italian: note on the card
        let _ = self.ports.host.stamp_landing(run.task, "unlanded");
        self.publish(run.project, run.task);
        Ok(result(LandOutcome::Unlanded, reason))
    }

    /// The remote half of the reap, not awaited: the queue of the project does not wait for `gh`.
    fn sweep_remote(&self, project: &str, task: &str, comment: String, cwd: String, landed: Option<String>) {
        let host = self.ports.host.clone();
        let (project, task) = (project.to_owned(), task.to_owned());
        self.ports.host.spawn(Box::new(move || {
            if let Err(error) = host.sweep_remote_delivery(&project, &task, &comment, &cwd, landed.as_deref()) {
                host.log(&format!("[land] remote cleanup after a land failed for {task}: {error}"));
            }
        }));
    }

    /// A merge confirmed on main (or unreadable): the card closes, the agent stops,
    /// the release and the push follow. The answer is why the push failed.
    fn close_landed(self: &Arc<Self>, merger: &dyn Merger, run: &Run<'_>, merged: &Merged, proof: Option<bool>) -> Result<Option<String>, String> {
        let (project, task, commit, repo) = (run.project, run.task, merged.commit.as_str(), merged.repo_path.as_str());
        if proof.is_none() {
            self.note(task, None, "⚠️ Il merge è uscito zero ma non ho potuto RILEGGERE main per confermarlo: la card è chiusa, il verdetto di atterraggio resta «non verificabile». Controlla a mano se il lavoro è su main.")?; // allow-italian: note on the card
        }
        self.note(task, Some("service"), &format!("Mergiato su main (commit {commit})."))?; // allow-italian: note on the card
        // The preview goes once the merge is confirmed, not before.
        let _ = self.ports.host.teardown_preview(task);
        let was_done = self.task(task, Some(project)).is_some_and(|c| text(&c, "status") == Some("done"));
        let closed = self.ports.cards.settle_landed(task, &format!("landed: the code is on main ({commit})"))?;
        if let Some(closed) = &closed {
            let done = text(closed, "status") == Some("done");
            if done && !was_done {
                self.stop_card_processes(task);
            }
            if !done {
                // The merge happened even when the card does not close: its open steps are named.
                let open = open_steps(&self.bundle(task, Some(project)).map(|b| b.children).unwrap_or_default());
                if !open.is_empty() {
                    self.note(task, None, &format!("Il lavoro è su main, ma la card NON si chiude: restano {} sottotask aperti ({}). Chiudili o archiviali, poi approva questa card.", open.len(), open.join(", ")))?; // allow-italian: note on the card
                }
            } else if let Some(dispatcher) = &self.ports.dispatcher {
                dispatcher.on_blocker_done(task);
            }
            // After the close, never before: the turn's end would resume the agent.
            if self.cut_live_turn(closed, "il lavoro di questa card è atterrato su main: il turno non serve più", "superseded") { // allow-italian: reason kept on the attempt
                self.note(task, None, "Fermato l'agente che stava ancora lavorando su questa card: il suo lavoro è appena atterrato su main.")?; // allow-italian: note on the card
            }
        }
        self.ports.host.reap_after_land(task, "landed")?;
        let mut push_failure = None;
        if proof == Some(true) {
            self.ports.host.release_after_land(repo, commit);
            if let Some(Some(reason)) = self.ports.host.push_main_after_land(repo) {
                self.note(task, None, &format!("⚠️ Su main in locale ma NON su origin: {reason}. Il lavoro non è perso (è nel main di questa macchina); il controllo periodico ritenta il push, solo fast-forward, ogni 10 minuti."))?; // allow-italian: note on the card
                push_failure = Some(reason);
            }
            // `landed` leaves that one pull request alone: GitHub marks it merged once main is pushed.
            let comment = format!("Closed by the Topics board: the card landed on main as {commit} from another branch, this one will not land.");
            self.sweep_remote(project, task, comment, repo.to_owned(), Some(merged.branch.clone()));
        }
        if merged.landed_not_live {
            self.note(task, None, &format!("⚠️ Landato su main ma NON ancora attivo: il server di produzione gira dal checkout fermo su '{}', non su main. Per attivarlo riporta quel checkout su main (git switch main) oppure fai girare il server da un checkout dedicato su main.", merged.checkout_branch))?; // allow-italian: note on the card
        } else if !self.release_landed_main(task, repo, Some(commit))? {
            self.say_what_to_rebuild(merger, run, merged)?;
        }
        Ok(push_failure)
    }

    /// The rebuild is for the app THIS server serves, not for every repository with a `client/`.
    fn say_what_to_rebuild(&self, merger: &dyn Merger, run: &Run<'_>, merged: &Merged) -> Result<(), String> {
        let task = run.task;
        let serves = self.ports.host.is_server_repo(&merged.repo_path);
        if merged.touched_client && serves {
            self.publish(run.project, task);
            let build = merger.build_client(&merged.repo_path).map_err(|e| e.0)?;
            let (kind, content) = match &build.artifact {
                _ if build.code == 0 => ("service", "Client ricostruito: la modifica è visibile (hard refresh se non appare).".to_owned()), // allow-italian: note on the card
                Some(artifact) if !artifact.is_empty() => ("comment", format!("⚠️ Client NON servibile dopo due build: manca {artifact}. L'app serve da `public/`: lancia `bun run build:client` e guarda l'errore.")), // allow-italian: note on the card
                _ => ("comment", format!("Build client fallita (exit {}). Lancia `bun run build:client` a mano.", build.code)), // allow-italian: note on the card
            };
            self.note(task, Some(kind), &content)?;
            if build.code != 0 {
                let tail = build.artifact.clone().unwrap_or_else(|| {
                    let from = build.stderr.chars().count().saturating_sub(2000);
                    build.stderr.chars().skip(from).collect()
                });
                self.log(&format!("[land] build:client failed for {task} {tail}"));
            }
        }
        if merged.touched_native && serves {
            self.note(task, None, "Il landing tocca desktop-tauri/: per vederlo nel shell nativo serve un rebuild dell'app (cargo build + relaunch).")?; // allow-italian: note on the card
        }
        if merged.touched_server && serves {
            self.note(task, Some("service"), "Il landing tocca il server: andrà live al prossimo reload del server (hot-reload watch attivo, o riavvio manuale).")?; // allow-italian: note on the card
        }
        Ok(())
    }

    /// The pull request's checks are still running: a land in progress, said once per reason.
    fn say_waiting(&self, run: &Run<'_>, skipped: &Skipped) {
        let waiting = format!("Land in attesa: {}", skipped.reason); // allow-italian: note on the card
        for line in [skipped.note.as_deref(), Some(waiting.as_str())].into_iter().flatten().filter(|l| !l.is_empty()) {
            let said = self.bundle(run.task, Some(run.project)).is_some_and(|b| b.comments.iter().any(|c| text(c, "content") == Some(line)));
            if said {
                continue;
            }
            if let Err(error) = self.note(run.task, Some("service"), line) {
                self.log(&format!("[land] nota di attesa non scritta per {}: {error}", run.task)); // allow-italian: line of the server log
            }
        }
    }

    fn land_skipped(&self, run: &Run<'_>, skipped: &Skipped) -> Result<(), String> {
        let (project, task) = (run.project, run.task);
        self.note(task, None, &format!("⚠️ Land NON riuscito: {}. Il branch del task NON è su main. Risolvi e rilancia \"Landa su main\".", skipped.reason))?; // allow-italian: note on the card
        let current = self.task(task, Some(project));
        let fall = land_fallout(
            skipped.code,
            &FalloutContext {
                delivery_commit: current.as_ref().map(|c| owned(c, "deliveryCommit")),
                // Only when the land looked for it: `prior_branch` is never cleared.
                prior_branch: current.as_ref().filter(|c| text(c, "deliveryBranch").is_none_or(|b| b.trim().is_empty())).and_then(|c| owned(c, "priorBranch")),
                reason: Some(skipped.reason.clone()),
                work: self.ports.host.integration_repo(task).map(|repo| work_branch::of(Path::new(&repo))),
            },
        );
        let Some(to) = fall.status else {
            let empty = Empty { automatic: run.opts.recheck.is_some(), verified_empty: true, signer: run.opts.signer.as_deref(), landed_on: None };
            self.settle_nothing(project, task, "non c'era nessun ramo da atterrare", &empty); // allow-italian: reason on the card
            return Ok(());
        };
        let to = match to {
            CardStatus::InProgress => "in_progress",
            CardStatus::Review => "review",
        };
        let Some(current) = current else { return Ok(()) };
        let status = text(&current, "status");
        if closed_on_purpose(&current) {
            self.note(task, None, &stayed_closed_line(&current))?;
        } else if matches!(status, Some("done" | "review")) && status != Some(to) {
            if let Err(error) = self.ports.cards.retract(&Retraction { task_id: task, project_id: project, status: to, status_reason: Some(&fall.reason) }) {
                self.log(&format!("[land] impossibile spostare {task} dopo il land fallito: {error}")); // allow-italian: line of the server log
            }
            if let Some(resume) = fall.resume.filter(|r| !r.is_empty()) {
                if self.task(task, Some(project)).is_some_and(|c| text(&c, "status") == Some(to)) {
                    let message = if skipped.code == Some(LandSkipCode::MergeGroupRed) { format!("{resume}\n\n{}", skipped.reason) } else { resume };
                    self.send_back_after_land(project, task, &message);
                }
            }
        }
        Ok(())
    }

    /// An exception in the middle of a land: said on the card, stamped `unlanded`,
    /// and the card leaves Done (but one a person closed stays closed).
    fn land_failed(&self, project: &str, task: &str, message: &str) {
        self.log(&format!("[land] failed for {task} Error: {message}"));
        if let Err(error) = self.note(task, None, &format!("⚠️ Land NON riuscito (errore interno): {message}. Il branch del task NON è su main. Rilancia \"Landa su main\" quando la causa è risolta.")) { // allow-italian: note on the card
            self.log(&format!("[land] impossibile commentare l'errore di {task} {error}")); // allow-italian: line of the server log
        }
        let _ = self.ports.host.stamp_landing(task, "unlanded");
        let current = self.task(task, Some(project));
        if let Some(kept) = current.as_ref().filter(|c| closed_on_purpose(c)).map(stayed_closed_line) {
            if let Err(error) = self.note(task, None, &kept) {
                self.log(&format!("[land] impossibile commentare {task}: {error}")); // allow-italian: line of the server log
            }
        } else if current.is_some_and(|c| text(&c, "status") == Some("done")) {
            let back = Retraction { task_id: task, project_id: project, status: "in_progress", status_reason: Some("il land è fallito con un errore interno") }; // allow-italian: history of the card
            if let Err(error) = self.ports.cards.retract(&back) {
                self.log(&format!("[land] impossibile ritirare {task} da done: {error}")); // allow-italian: line of the server log
                return;
            }
        }
        self.publish(project, task);
    }
}
