//! The scheduled review (`tasks-land.ts`): a card with a green bar is looked at
//! by the clock when its board turned the rule on. One card at a time per pass,
//! and it never lands by itself: the land is asked of the automatic lander.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::{js, reconciler_mode, rusqlite, step_owners};

use super::words::{rest_reason, stays_open_note, REVIEWER_ANSWER_NOTE, REVIEW_CAPPED_NOTE};
use super::{filled, head, lock, owned, text, Flow};
use crate::api::same_commit;
use crate::auto_merge::{auto_land_verdict, person_spoke_since_review, scheduled_review_cmd, SCHEDULED_REVIEW_PREFIX};
use crate::ports::flow::*;
use crate::ports::{PersonPath, ThreadComment, WorkOnMain};

const MAX_SCHEDULED_PASSES: usize = 3;
const MAX_UNMEASURED_PASSES: u32 = 3;
/// Model judgments of the last 24 hours, counted in the database: the server
/// reloads often, and a counter in memory would never hold.
pub(super) const MAX_SENSE_CALLS_PER_DAY: i64 = 60;
const SENSE_WINDOW_MS: i64 = 86_400_000;
const GREEN_START_DELAY: Duration = Duration::from_millis(500);
/// The pace of a card that needs a verdict on a board whose rule is off.
const VERDICT_REVIEW_MINUTES: i64 = 10;

impl Flow {
    pub(super) fn scheduled_minutes(&self, project_id: &str) -> i64 {
        self.ports.cards.workflow_rules(project_id).map_or(0, |r| r.scheduled_review_minutes)
    }

    /// The independent review's pace for this card, 0 = it does not run. Owners
    /// that cannot be read are nobody's yes.
    fn review_minutes_for(&self, card: &Value) -> i64 {
        let (id, project) = (text(card, "id").unwrap_or(""), text(card, "projectId").unwrap_or(""));
        let Ok(settings) = self.ports.cards.board_settings(project) else { return 0 };
        let mut read = None;
        self.ports.store.with(&mut |db| {
            let owners = step_owners::land_owners(db, id, settings.dispatch_auto_merge);
            let chosen = step_owners::review_chosen_on_card(db, id);
            read = owners.and_then(|owners| Ok((owners, chosen?))).ok().filter(|_| !reconciler_mode::is_reconciler_on(db, project));
        });
        // On a board the reconciler acts on, the one reviewer is the reconciler's.
        let Some((owners, chosen)) = read else { return 0 };
        let board = self.scheduled_minutes(project);
        let Some(land) = owners else { return board };
        if land.held || land.owners.review == "person" {
            return 0;
        }
        if board > 0 {
            return board;
        }
        // Off on the board, it still runs where a verdict is needed: the card asked for it, or would merge alone.
        let invisible = || card.get("labels").and_then(Value::as_array).is_some_and(|l| l.iter().any(|l| text(l, "label") == Some("invisibile"))); // allow-italian: the label of the board
        let would_merge = land.owners.approval != "person" && (invisible() || self.ports.host.sight_delegated(id, project));
        if chosen || would_merge { VERDICT_REVIEW_MINUTES } else { 0 }
    }

    fn reviewer_covers(&self, project_id: &str) -> Vec<String> {
        self.ports.cards.workflow_rules(project_id).map(|r| r.reviewer_covers).unwrap_or_default()
    }

    fn sense_calls_today(&self) -> i64 {
        let mut n = 0;
        self.ports.store.with(&mut |db| {
            n = db.query_row("SELECT COUNT(*) FROM scheduled_review_judgments WHERE at >= ?", [js::now_ms() - SENSE_WINDOW_MS], |r| r.get(0)).unwrap_or(0);
        });
        n
    }

    fn record_sense_call(&self) -> Result<(), String> {
        let now = js::now_ms();
        let mut out = Err("the judgment could not be counted".to_string());
        self.ports.store.write(&mut |db| {
            out = db
                .execute("INSERT INTO scheduled_review_judgments (at) VALUES (?)", [now])
                .and_then(|_| db.execute("DELETE FROM scheduled_review_judgments WHERE at < ?", [now - SENSE_WINDOW_MS]))
                .map(|_| ())
                .map_err(|e| e.to_string());
        });
        out
    }

    /// The card's rows, or those of the card read in full (a list carries none).
    fn rows_of(&self, card: &Value) -> Option<Vec<Value>> {
        match card.get("checks").and_then(Value::as_array) {
            Some(rows) => Some(rows.clone()),
            None => self.task(text(card, "id").unwrap_or(""), text(card, "projectId")).and_then(|t| t.get("checks").and_then(Value::as_array).cloned()),
        }
    }

    fn board_has_bar(&self, card: &Value) -> bool {
        match self.ports.cards.board_settings(text(card, "projectId").unwrap_or("")) {
            Ok(settings) => !settings.review_checks.is_empty() || self.rows_of(card).is_some_and(|r| !r.is_empty()),
            Err(_) => true,
        }
    }

    /// A pass the card is due for although its bar says nothing.
    pub(super) fn covered_without_bar(&self, card: &Value) -> bool {
        if self.reviewer_covers(text(card, "projectId").unwrap_or("")).is_empty() {
            return false;
        }
        if filled(card, "deliveryBranch").is_none() && filled(card, "deliveryCommit").is_none() {
            return true;
        }
        matches!(text(card, "checksState"), None | Some("unknown")) && !self.board_has_bar(card)
    }

    /// A bar that just turned green: the pass starts now, not at the next sweep.
    pub fn start_scheduled_pass_on_green(self: &Arc<Self>, card: &Value) {
        if text(card, "status") != Some("review") || text(card, "landIntent") == Some("human") {
            return;
        }
        let flow = self.clone();
        let (id, project) = (owned(card, "id").unwrap_or_default(), owned(card, "projectId").unwrap_or_default());
        // The leg that measured the green still holds its lane: the pass starts after.
        self.ports.host.after(
            GREEN_START_DELAY,
            Box::new(move || {
                let fresh = flow.task(&id, Some(&project));
                if let Some(fresh) = fresh.filter(|f| text(f, "status") == Some("review") && text(f, "checksState") == Some("pass") && text(f, "landIntent") != Some("human")) {
                    flow.start_scheduled_pass(&fresh, true);
                }
            }),
        );
    }

    pub(super) fn start_scheduled_pass(self: &Arc<Self>, card: &Value, immediate: bool) {
        let id = owned(card, "id").unwrap_or_default();
        let project = owned(card, "projectId").unwrap_or_default();
        let minutes = self.review_minutes_for(card);
        let running = {
            let sweeping = lock(&self.sweeping);
            if minutes <= 0 || sweeping.passes.len() >= MAX_SCHEDULED_PASSES || sweeping.passes.contains(&id) {
                return;
            }
            sweeping.passes.len()
        };
        // The pass runs tests and a model session: it yields to the memory brake.
        if self.ports.review.memory_brake_holds() {
            return;
        }
        // It takes a lane of the checks gate only while one is free.
        if self.options.checks_lanes.saturating_sub(self.ports.gate.running_count() + running) < 1 {
            return;
        }
        if self.sense_calls_today() >= MAX_SENSE_CALLS_PER_DAY {
            self.log(&format!("[scheduled-review] daily cap of {MAX_SENSE_CALLS_PER_DAY} model judgments reached: pass skipped for {}", head(&id, 8)));
            return;
        }
        let mut stamp: (Option<String>, i64, Option<String>) = (None, 0, None);
        self.ports.store.with(&mut |db| {
            let read = db.query_row("SELECT ai_review_reminded_at, archived, prior_commit FROM tasks WHERE id = ?", [&id], |r: &rusqlite::Row<'_>| {
                Ok((r.get(0)?, r.get::<_, Option<i64>>(1)?.unwrap_or(0), r.get(2)?))
            });
            if let Ok(found) = read {
                stamp = found;
            }
        });
        if stamp.1 != 0 || self.judged_with_nothing_to_land(&project, &id) {
            return;
        }
        let commit = owned(card, "deliveryCommit");
        let judged = commit.as_deref().filter(|c| !c.is_empty()).is_some_and(|c| {
            let cmd = scheduled_review_cmd(c);
            self.rows_of(card).is_some_and(|rows| rows.iter().any(|r| r.get("ok") == Some(&Value::Bool(true)) && text(r, "cmd") == Some(&cmd)))
        });
        let scheduled = ScheduledCard {
            id: id.clone(),
            project_id: project.clone(),
            status: owned(card, "status").unwrap_or_default(),
            human_ask: owned(card, "humanAsk"),
            delivery_branch: owned(card, "deliveryBranch"),
            delivery_commit: commit.clone(),
            checks_state: owned(card, "checksState"),
            checks_commit: owned(card, "checksCommit"),
            last_pass_at: stamp.0,
            review_at: owned(card, "reviewAt").or_else(|| owned(card, "updatedAt")),
            // A send-back keeps the commit as `prior_commit`: delivered again, it asks for more.
            sent_back_on_commit: same_commit(stamp.2.as_deref(), commit.as_deref()),
            judged_commit: judged,
            human_ask_class: owned(card, "humanAskClass"),
            title: owned(card, "text").unwrap_or_default(),
            description: owned(card, "description").unwrap_or_default(),
            board_has_bar: self.board_has_bar(card),
            land_intent: owned(card, "landIntent"),
            stage: owned(card, "stage"),
        };
        let no_delivery = !self.reviewer_covers(&project).is_empty();
        if !self.ports.scheduled.due(&scheduled, js::now_ms(), minutes, immediate, no_delivery) {
            return;
        }
        let under_measure = commit.unwrap_or_default();
        let tries = self.unmeasured_tries(&id, &under_measure);
        if tries >= MAX_UNMEASURED_PASSES {
            return;
        }
        lock(&self.sweeping).passes.insert(id.clone());
        let (flow, card) = (self.clone(), card.clone());
        self.ports.host.spawn(Box::new(move || {
            match flow.run_scheduled_pass(&card, &scheduled) {
                Ok(outcome) => {
                    // Handed to a person: the card says so for as long as it holds this commit.
                    if outcome == "person" && !under_measure.is_empty() {
                        if let Err(error) = flow.ports.cards.mark_review_person(&id, &under_measure) {
                            flow.log(&format!("[scheduled-review] {}: {error}", head(&id, 8)));
                        }
                    }
                    if outcome != "unmeasured" {
                        lock(&flow.sweeping).unmeasured.remove(&id);
                    } else {
                        lock(&flow.sweeping).unmeasured.insert(id.clone(), (under_measure.clone(), tries + 1));
                        if tries + 1 == MAX_UNMEASURED_PASSES {
                            flow.give_up_on_reading(&id, &project, &under_measure);
                        }
                    }
                }
                Err(error) => flow.log(&format!("[scheduled-review] {}: {error}", head(&id, 8))),
            }
            lock(&flow.sweeping).passes.remove(&id);
        }));
    }

    /// Passes in a row that could not measure this commit; after a restart,
    /// read back from the table of outcomes.
    fn unmeasured_tries(&self, id: &str, commit: &str) -> u32 {
        if let Some((known, count)) = lock(&self.sweeping).unmeasured.get(id) {
            return if known == commit { *count } else { 0 };
        }
        let mut tries = 0;
        self.ports.store.with(&mut |db| {
            let sql = "SELECT outcome FROM scheduled_review_outcomes WHERE task_id = ? AND commit_sha IS ? ORDER BY rowid DESC LIMIT ?";
            let read = db.prepare(sql).and_then(|mut rows| {
                let found = rows.query_map(rusqlite::params![id, Some(commit).filter(|c| !c.is_empty()), MAX_UNMEASURED_PASSES], |r| r.get::<_, String>(0))?;
                found.collect::<rusqlite::Result<Vec<_>>>()
            });
            tries = read.map_or(0, |found| found.iter().take_while(|o| *o == "unmeasured").count() as u32);
        });
        tries
    }

    /// No pass will read this commit again: the card says why and becomes a person's.
    fn give_up_on_reading(&self, id: &str, project: &str, commit: &str) {
        if self.task(id, Some(project)).is_none_or(|f| text(&f, "status") != Some("review") || self.ports.scheduled.in_ci_phase(&f)) {
            return;
        }
        let mut reason = None;
        self.ports.store.with(&mut |db| {
            let sql = "SELECT reason FROM scheduled_review_outcomes WHERE task_id = ? AND commit_sha IS ? ORDER BY rowid DESC LIMIT 1";
            reason = db.query_row(sql, rusqlite::params![id, Some(commit).filter(|c| !c.is_empty())], |r| r.get::<_, Option<String>>(0)).ok().flatten();
        });
        let start = format!("{REVIEW_CAPPED_NOTE} `{}`", head(commit, 8));
        let why = reason.filter(|r| !r.is_empty()).unwrap_or_else(|| "il repository della card non si legge".into()); // allow-italian: note on the card
        let content = format!("{start}: non è riuscito a leggere il lavoro in {MAX_UNMEASURED_PASSES} tentativi, serve una persona. Ultimo motivo: {why}"); // allow-italian: note on the card
        let note = FlowNote { task_id: id, author: "system", kind: Some("service"), content: &content, replaces: Some(&start), once: true };
        if let Err(error) = self.ports.cards.add_comment(&note) {
            self.log(&format!("[scheduled-review] {}: {error}", head(id, 8)));
        }
        if !commit.is_empty() {
            if let Err(error) = self.ports.cards.mark_review_person(id, commit) {
                self.log(&format!("[scheduled-review] {}: {error}", head(id, 8)));
            }
        }
        self.publish(project, id);
    }

    fn run_scheduled_pass(self: &Arc<Self>, card: &Value, scheduled: &ScheduledCard) -> Result<String, String> {
        let commit = scheduled.delivery_commit.clone().unwrap_or_default();
        let repo = if commit.is_empty() { String::new() } else { self.ports.host.integration_repo(&scheduled.id).unwrap_or_default() };
        if !commit.is_empty() && repo.is_empty() {
            return Ok("unmeasured".into());
        }
        let doors = Doors { flow: self, card, scheduled, repo, commit };
        self.ports.scheduled.review(scheduled, &doors)
    }
}

struct Doors<'a> {
    flow: &'a Arc<Flow>,
    card: &'a Value,
    scheduled: &'a ScheduledCard,
    repo: String,
    commit: String,
}

impl Doors<'_> {
    fn comments(&self) -> Vec<Value> {
        self.flow.bundle(&self.scheduled.id, Some(&self.scheduled.project_id)).map(|b| b.comments).unwrap_or_default()
    }

    /// The card closed on proof, with no merge.
    fn approve(&self, note: &str) -> bool {
        let (id, project) = (&self.scheduled.id, &self.scheduled.project_id);
        let done = self.flow.note(id, Some("service"), note).and_then(|()| self.flow.ports.cards.approve(id, project, "system"));
        match done {
            Ok(done) => {
                self.flow.updated_frame(project, &done);
                true
            }
            Err(_) => false,
        }
    }

    /// Said in the thread: the table of outcomes is read by nobody who opens the card.
    fn note_taken_back(&self) {
        let (id, project) = (&self.scheduled.id, &self.scheduled.project_id);
        if self.decided_since() {
            return;
        }
        let content = format!("Il commit consegnato `{}` è entrato su main e poi è stato annullato o riscritto, in tutto o in parte. La card resta in review.", head(&self.commit, 10)); // allow-italian: note on the card
        match self.flow.ports.cards.add_comment(&FlowNote { task_id: id, author: "system", content: &content, once: true, ..FlowNote::default() }) {
            Ok(()) => self.flow.publish(project, id),
            Err(error) => self.flow.log(&format!("[scheduled-review] {} nota non scritta: {error}", head(id, 8))), // allow-italian: line of the server log
        }
    }

    fn note_stays_open(&self, sha: &str) {
        let (id, project) = (&self.scheduled.id, &self.scheduled.project_id);
        if self.decided_since() {
            return;
        }
        let content = stays_open_note(&rest_reason(sha));
        match self.flow.ports.cards.add_comment(&FlowNote { task_id: id, author: "system", content: &content, once: true, ..FlowNote::default() }) {
            Ok(()) => self.flow.publish(project, id),
            Err(error) => self.flow.log(&format!("[scheduled-review] {} nota non scritta: {error}", head(id, 8))), // allow-italian: line of the server log
        }
    }

    fn marker(&self) -> String {
        format!("Ripasso a orario su `{}`", head(&self.commit, 8)) // allow-italian: the mark of a pass on the thread
    }
}

impl ScheduledDoors for Doors<'_> {
    fn files(&self) -> Result<Option<Vec<String>>, String> {
        self.flow.ports.host.delivery_files(&self.scheduled.id, &self.commit).unwrap_or(Ok(None))
    }
    fn person_paths(&self) -> Result<Vec<PersonPath>, String> {
        Ok(self.flow.ports.cards.workflow_rules(&self.scheduled.project_id)?.person_paths)
    }
    fn inspect(&self, files: &[String], unit_ran_in_ci: bool) -> Result<Value, String> {
        self.flow.ports.scheduled.inspect(&self.repo, &self.scheduled.id, &self.commit, files, unit_ran_in_ci)
    }
    fn false_main_claims(&self) -> Result<Option<Vec<String>>, String> {
        self.flow.ports.scheduled.false_main_claims(&self.repo, &self.comments())
    }
    /// Ancestry outlives a revert: only the whole work still there closes a card.
    fn on_main(&self) -> Result<Option<ScheduledOnMain>, String> {
        let inside = self.flow.ports.scheduled.on_main(&self.repo, &self.commit)?;
        Ok(match inside {
            Some(true) => Some(match self.flow.ports.host.work_still_on_main(&self.repo, &self.commit) {
                Some(WorkOnMain::Gone) => {
                    self.note_taken_back();
                    ScheduledOnMain::Undone
                }
                Some(WorkOnMain::Unclear) => ScheduledOnMain::Unclear,
                Some(WorkOnMain::There) | None => ScheduledOnMain::Yes,
            }),
            Some(false) => Some(ScheduledOnMain::No),
            None => None,
        })
    }
    fn outside_main(&self) -> OutsideMain {
        let Some(branch) = filled(self.card, "deliveryBranch") else { return OutsideMain::Nothing };
        let outside = self.flow.ports.host.branch_outside_main(&self.repo, branch, &self.commit).unwrap_or(OutsideMain::Nothing);
        if let OutsideMain::Commit(sha) = &outside {
            self.note_stays_open(sha);
        }
        outside
    }
    fn bounced_before(&self) -> Option<String> {
        self.flow.ports.scheduled.earlier_send_back(&self.comments(), &self.marker(), &self.repo, self.scheduled.delivery_branch.as_deref().unwrap_or(""))
    }
    /// The diff is read, the reviewer asked, and a diff it could not see whole is never cleared.
    fn sense(&self, _files: &[String], options: Option<&Value>) -> Result<Value, String> {
        // Every model judgment counts against the day's cap.
        self.flow.record_sense_call()?;
        let port = &self.flow.ports.scheduled;
        let unmeasured = |why: &str| Ok(json!({ "kind": "unmeasured", "why": why }));
        let diff = if self.commit.is_empty() {
            String::new()
        } else {
            match port.delivery_diff(&self.repo, &self.commit) {
                Some(diff) => diff,
                None => return unmeasured("the diff from the merge-base could not be read"),
            }
        };
        let chunk = options.and_then(|o| o.get("chunk")).filter(|c| !c.is_null());
        let shown = match chunk {
            Some(chunk) => {
                let at = chunk.get("index").and_then(Value::as_u64).and_then(|i| usize::try_from(i).ok()).and_then(|i| i.checked_sub(1));
                match port.split_diff(&diff).and_then(|pieces| at.and_then(|at| pieces.get(at).cloned())) {
                    Some(piece) => piece,
                    None => return unmeasured("the diff piece could not be cut"),
                }
            }
            None => diff.clone(),
        };
        let cwd = crate::history::TempDir::new("scheduled-review-").map_err(|e| e.to_string())?;
        let rules = self.flow.ports.thread_rules.as_ref();
        let lines = self.comments().iter().map(|m| format!("{}: {}", rules.author_kind(text(m, "author")), text(m, "content").unwrap_or(""))).collect::<Vec<_>>().join("\n\n");
        // The writer is the card's own model, or the board's dispatch model.
        let board_model = self.flow.ports.cards.board_settings(&self.scheduled.project_id).ok().and_then(|s| s.dispatch_model).filter(|m| !m.is_empty() && m != "auto");
        let model = owned(self.card, "model").or(board_model);
        let reviewer_models = self.flow.ports.cards.workflow_rules(&self.scheduled.project_id)?.reviewer_models;
        let cwd_text = cwd.path().to_string_lossy().into_owned();
        let verdict = port.run_sense(&SenseAsk {
            task_id: &self.scheduled.id,
            repo: &self.repo,
            branch: self.scheduled.delivery_branch.as_deref().unwrap_or(""),
            title: text(self.card, "text").unwrap_or(""),
            description: text(self.card, "description").unwrap_or(""),
            thread: &lines,
            human_ask: self.scheduled.human_ask.as_deref().unwrap_or(""),
            diff: &shown,
            options,
            card_model: model.as_deref(),
            reviewer_models: &reviewer_models,
            cwd: &cwd_text,
        })?;
        if chunk.is_none() && text(&verdict, "kind") == Some("ok") && port.diff_is_clipped(&diff) {
            return Ok(json!({ "kind": "person", "why": "the diff is larger than the reviewer can read whole" }));
        }
        Ok(verdict)
    }
    fn covers(&self) -> Vec<String> {
        self.flow.reviewer_covers(&self.scheduled.project_id)
    }
    fn diff_chunks(&self) -> Result<Option<usize>, String> {
        let port = &self.flow.ports.scheduled;
        let Some(diff) = port.delivery_diff(&self.repo, &self.commit) else { return Ok(None) };
        if !port.diff_is_clipped(&diff) {
            return Ok(Some(1));
        }
        Ok(Some(port.split_diff(&diff).map_or(0, |pieces| pieces.len())))
    }
    fn thread(&self) -> Value {
        self.flow.ports.scheduled.thread_lines(&self.comments())
    }
    fn record(&self, entry: &OutcomeRecord) {
        let mut failed = None;
        self.flow.ports.store.write(&mut |db| {
            failed = db
                .execute(
                    "INSERT INTO scheduled_review_outcomes (task_id, commit_sha, outcome, reason, at) VALUES (?, ?, ?, ?, ?)",
                    rusqlite::params![entry.task_id, entry.commit, entry.outcome, entry.reason, entry.at],
                )
                .err()
                .map(|e| e.to_string());
        });
        if let Some(error) = failed {
            self.flow.log(&format!("[scheduled-review] {} esito non scritto in tabella: {error}", head(&entry.task_id, 8))); // allow-italian: line of the server log
        }
    }
    fn turn_is_live(&self) -> bool {
        self.flow.card_turn_is_live(self.card)
    }
    fn decided_since(&self) -> bool {
        self.flow
            .task(&self.scheduled.id, Some(&self.scheduled.project_id))
            .is_none_or(|f| text(&f, "status") != Some("review") || self.flow.ports.scheduled.in_ci_phase(&f))
    }
    fn bounce(&self, why: &str) -> bool {
        self.flow.ports.ci.bounce_with_reason(&self.scheduled.project_id, &self.scheduled.id, why, "scheduled")
    }
    fn answer(&self, answer: &str) -> bool {
        self.flow.ports.ci.bounce_with_reason(&self.scheduled.project_id, &self.scheduled.id, &format!("{REVIEWER_ANSWER_NOTE}: {answer}"), "answer")
    }
    fn rounds_spent(&self) -> bool {
        self.flow.capped_out(&self.scheduled.project_id, &self.scheduled.id)
    }
    /// The person speaking resets the rounds: the model is then asked again.
    fn left_at_cap(&self) -> bool {
        if self.commit.is_empty() || !self.rounds_spent() {
            return false;
        }
        let mut left = false;
        self.flow.ports.store.with(&mut |db| {
            let read = db.query_row("SELECT ai_review_person_commit FROM tasks WHERE id = ?", [&self.scheduled.id], |r| r.get::<_, Option<String>>(0));
            left = read.ok().flatten().as_deref() == Some(self.commit.as_str());
        });
        left
    }
    fn say_capped(&self, why: &str) {
        let start = format!("{REVIEW_CAPPED_NOTE} `{}`", head(&self.commit, 8));
        let content = format!("{start}: i rimandi automatici sono finiti, serve una persona. Motivo: {why}"); // allow-italian: note on the card
        let note = FlowNote { task_id: &self.scheduled.id, author: "system", kind: Some("service"), content: &content, replaces: Some(&start), once: true };
        if let Err(error) = self.flow.ports.cards.add_comment(&note) {
            self.flow.log(&format!("[scheduled-review] {}: {error}", head(&self.scheduled.id, 8)));
        }
    }
    fn close(&self, proof: &str) -> bool {
        let Some(bundle) = self.flow.bundle(&self.scheduled.id, Some(&self.scheduled.project_id)) else { return false };
        // The verdict the land asks: a person who spoke, a question, open steps still hold.
        let (Ok(card), Ok(board)) = (self.flow.verdict_card(&bundle), self.flow.auto_land_board(&self.scheduled.project_id)) else { return false };
        let thread: Vec<ThreadComment> = bundle.comments.iter().map(thread_comment).collect();
        if auto_land_verdict(self.flow.ports.thread_rules.as_ref(), &card, &board, &thread, false).is_err() {
            return false;
        }
        self.approve(&format!("Chiusa dal ripasso a orario senza land: {proof}.")) // allow-italian: note on the card
    }
    fn close_with_proof(&self, proof: &str) -> bool {
        let Some(bundle) = self.flow.bundle(&self.scheduled.id, Some(&self.scheduled.project_id)) else { return false };
        if text(&bundle.task, "status") != Some("review") {
            return false;
        }
        // Read again at the moment of closing.
        let thread: Vec<ThreadComment> = bundle.comments.iter().map(thread_comment).collect();
        // A card a person took, or whose approval asks them, stays theirs. Unread owners hold it too.
        let Ok(card) = self.flow.verdict_card(&bundle) else { return false };
        if card.held == Some(true)
            || card.owners.as_ref().is_some_and(|o| o.approval == "ai_ask")
            || matches!(card.auto_merge_intent.as_deref(), Some("no" | "ai_ask"))
        {
            return false;
        }
        if self.flow.archived(&self.scheduled.id)
            || !crate::records::text::js_trim(text(&bundle.task, "humanAsk").unwrap_or("")).is_empty()
            || person_spoke_since_review(self.flow.ports.thread_rules.as_ref(), text(&bundle.task, "reviewAt"), &thread)
        {
            return false;
        }
        self.approve(&format!("Chiusa dal ripasso a orario senza land: la card non ha un commit e nel thread c'è la prova ({proof}).")) // allow-italian: note on the card
    }
    fn clear(&self, note: &str) {
        // A row names the commit it clears: with none there is nothing to clear.
        if self.commit.is_empty() {
            return;
        }
        let (id, project) = (&self.scheduled.id, &self.scheduled.project_id);
        let Some(fresh) = self.flow.task(id, Some(project)).filter(|f| text(f, "status") == Some("review")) else { return };
        let mut runs: Vec<Value> = fresh.get("checks").and_then(Value::as_array).cloned().unwrap_or_default();
        runs.retain(|r| !text(r, "cmd").unwrap_or("").starts_with(SCHEDULED_REVIEW_PREFIX));
        runs.push(json!({ "name": "Revisione a orario", "cmd": scheduled_review_cmd(&self.commit), "ok": true, "code": 0, "ms": 0, "timedOut": false, "tail": head(note, 4_000) })); // allow-italian: name of the row on the card
        let record = ChecksRecord { task_id: id, state: text(&fresh, "checksState"), commit: text(&fresh, "checksCommit"), runs: Some(runs), progress: None, ci: None };
        match self.flow.ports.cards.record_checks(&record) {
            Ok(updated) => self.flow.updated_frame(project, &updated),
            Err(error) => self.flow.log(&format!("[scheduled-review] {}: {error}", head(id, 8))),
        }
    }
    fn land(&self) -> Result<bool, String> {
        let Some(lander) = self.flow.auto_lander() else { return Ok(false) };
        let outcome = lander.try_land(&self.scheduled.project_id, &self.scheduled.id, true).map_err(|e| e.0)?;
        Ok(outcome != crate::auto_merge::AutoLandOutcome::Refused)
    }
    fn stamp(&self, at: &str) {
        if let Err(error) = self.flow.ports.cards.stamp_review_pass(&self.scheduled.id, at) {
            self.flow.log(&format!("[scheduled-review] {}: {error}", head(&self.scheduled.id, 8)));
        }
    }
    fn log(&self, line: &str) {
        self.flow.log(line);
    }
}
