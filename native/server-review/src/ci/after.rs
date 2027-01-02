//! The `after` rule: the card lands at once and the CI reads main later. A red
//! goes back to who made it, and nothing reverts main by itself: the fix goes
//! forward, and after the third round a person is asked.
//!
//! With it, the watch of main for the red no card owns.

use std::sync::{Arc, Weak};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::OptionalExtension;

use super::js;
use super::quarantine::{queue_red_returned, queue_reds};
use super::main_ci::{
    describe_main_red, main_red_key, main_red_title, quarantine_cards, watch_main_ci, MainCiCommit, MainCiOutcome, MainCiPort, MainCiState, MainCiVerdict, RedKeeper,
};
use super::nightly::{parse_night, Night, GREEN_NIGHT, NIGHTLY_CARD_BAR, NIGHTLY_CARD_TITLE, RED_NIGHT};
use super::phase::{first_line, has_own_code, news, who_decided, CiMode, MeasureOf, Phase};
use crate::ports::ci::{Culprits, Got, LandOptions, Measure, NewComment, NewTask, QueueHooks, Task};

/// What a landed card keeps while main is measured (`tasks.ci_after`). `settled`
/// says how it ended and the mark STAYS: `green`, `bounced` (the red is this
/// card's), `asked` (no verdict was reached: it owns no later red) or `faulted`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AfterMark {
    pub commit: String,
    pub who: Option<String>,
    pub repo: Option<String>,
    pub at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settled: Option<String>,
}

/// A red of main that was there before the card.
struct Preexisting {
    failed_before: Vec<String>,
    by_test: bool,
}

/// Where a landed commit entered main.
struct Entered {
    /// Oldest first.
    history: Vec<MainCiCommit>,
    index: usize,
}

const ONE_LANDED: &str = "la CI dopo il land non si risolve da sola";

fn short(id: &str) -> String {
    js::cut(id, 8)
}

impl Phase {
    pub(super) async fn read_after(&self, task_id: &str) -> Option<AfterMark> {
        serde_json::from_str(&self.column(task_id, "ci_after").await?).ok()
    }

    async fn write_after(&self, task_id: &str, mark: Option<&AfterMark>) {
        let text = mark.and_then(|m| serde_json::to_string(m).ok());
        if let Err(e) = self.d.board.write_ci_after(task_id, text.as_deref()).await {
            eprintln!("[ci-after] {} marca non scritta: {e}", short(task_id));
        }
    }

    /// The measure is over: the mark stays, settled.
    async fn settle_after(&self, task_id: &str, how: &str) {
        if let Some(mark) = self.read_after(task_id).await {
            self.write_after(task_id, Some(&AfterMark { settled: Some(how.into()), ..mark })).await;
        }
    }

    /// Did a land SEE this card's work on main (`unpushed`: on this machine's main, not on origin yet)?
    async fn witnessed_on_main(&self, task_id: &str) -> bool {
        self.flag(task_id, "landing_witnessed").await && matches!(self.column(task_id, "landing_state").await.as_deref(), Some("landed" | "unpushed"))
    }

    fn after_queue(&self) -> &Arc<dyn crate::ports::ci::IntegrationQueue> {
        self.after.get().expect("set when the phase is built")
    }

    pub fn pending_after(&self, project_id: &str) -> Vec<String> {
        self.after_queue().pending(project_id)
    }

    pub async fn idle_after(&self, project_id: &str) {
        self.after_queue().idle(project_id).await;
    }

    /// The land of the `after` rule: the usual land, then the measure queue once
    /// main has CONFIRMED it. `None`: this board or card does not take it.
    pub async fn land_then_measure(&self, project_id: &str, task_id: &str, options: &LandOptions) -> Option<Value> {
        if self.board_ci_mode(project_id).await != CiMode::After {
            return None;
        }
        let cur = self.task(project_id, task_id).await.filter(has_own_code)?;
        if self.landed_on_main(&cur).await {
            return None;
        }
        let who = who_decided(options);
        // Kept across a red: the fixed delivery lands again without asking anybody.
        let decided = self.d.board.set_land_intent(task_id, Some(who), false).await.ok()?;
        let who = decided.text("landIntent").unwrap_or(who).to_string();
        // Asked before the land, which takes the branch and its worktree away.
        let repo = self.integration_repo(task_id).await;
        let commit = cur.text("deliveryCommit").unwrap_or_default().to_string();
        let ticket = self.d.lands.land_direct(project_id, task_id, options).await;
        let (me, project, id) = (self.me.clone(), project_id.to_string(), task_id.to_string());
        tokio::spawn(async move {
            let Some(phase) = me.upgrade() else { return };
            match phase.d.lands.when_landed(&id).await {
                None => return,
                Some(Err(e)) => return eprintln!("[ci-after] {} non messa in misura: {e}", short(&id)),
                Some(Ok(_)) => {}
            }
            // A refusal or a conflict: the land already said it.
            if !phase.witnessed_on_main(&id).await {
                return;
            }
            let mark = AfterMark { commit, who: Some(who), repo, at: iso_time(now_ms()), settled: None };
            phase.write_after(&id, Some(&mark)).await;
            let _ = phase.d.board.set_land_intent(&id, None, false).await;
            phase.after_queue().request(&project, &id);
        });
        Some(ticket)
    }

    /// The card goes back to a person, main stays as it is.
    async fn ask_person_after(&self, project_id: &str, task_id: &str, question: String) {
        let asked = match self.patch(project_id, task_id, Some("review"), Some(question.clone()), Some(ONE_LANDED)).await {
            Ok(task) => Ok(task),
            Err(_) => self.patch(project_id, task_id, None, Some(question), None).await,
        };
        match asked {
            Ok(task) => self.tell(project_id, task),
            Err(e) => eprintln!("[ci-after] {} non restituita a una persona: {e}", short(task_id)),
        }
    }

    /// The push that carried `commit` into main, among its recent ones.
    async fn entered(&self, port: &dyn MainCiPort, commit: &str) -> Option<Entered> {
        let mut history = port.recent().await.ok()?;
        history.reverse();
        let index = place(port, &history, commit).await?;
        Some(Entered { history, index })
    }

    /// Was main already red, on the same tests (or the same job when no report
    /// names them), before this card's commit entered it? `None`: no, or cannot tell.
    async fn was_preexisting_red(&self, project_id: &str, task_id: &str) -> Option<Preexisting> {
        let port = self.main_port(project_id).await?;
        let commit = match self.read_after(task_id).await {
            Some(mark) => mark.commit,
            None => self.task(project_id, task_id).await?.text("deliveryCommit")?.to_string(),
        };
        if commit.is_empty() {
            return None;
        }
        let Entered { history, index } = self.entered(&*port, &commit).await?;
        let before = history.get(index.checked_sub(1)?)?;
        let mine = port.verdict(&history[index].sha).await.ok().filter(|v| v.state == MainCiState::Fail)?;
        let before = port.verdict(&before.sha).await.ok().filter(|v| v.state == MainCiState::Fail)?;
        if let (Some(now), Some(then)) = (mine.failed_tests.filter(|t| !t.is_empty()), before.failed_tests) {
            return now.iter().all(|t| then.contains(t)).then_some(Preexisting { failed_before: then, by_test: true });
        }
        mine.failed.iter().any(|j| before.failed.contains(j)).then_some(Preexisting { failed_before: before.failed, by_test: false })
    }

    /// A red on main after the land: the card leaves `done` and goes back to its
    /// agent, on the same round count as a red before the land. Its work is
    /// already on main, so the agent fixes forward.
    async fn bounce_after_land(&self, project_id: &str, task_id: &str, why: &str) {
        if let Some(pre) = self.was_preexisting_red(project_id, task_id).await {
            self.settle_after(task_id, "green").await;
            let Some(task) = self.task(project_id, task_id).await else { return };
            let before = pre.failed_before.join(", ");
            let words = if pre.by_test {
                format!(
                    "La CI di main è rossa, ma sugli stessi test di prima ({}): non è il rosso di questa card, resta atterrata.",
                    if before.is_empty() { "nessuno nominato" } else { &before }
                )
            } else {
                format!(
                    "La CI di main è rossa, ma lo era già prima di questa card ({}, nomi dei test non disponibili): non è il rosso di questa card, resta atterrata.",
                    if before.is_empty() { "stesso job" } else { &before }
                )
            };
            let _ = self.note(task_id, words).await;
            return self.tell(project_id, task);
        }
        let mark = self.read_after(task_id).await;
        self.settle_after(task_id, "bounced").await;
        let Some(card) = self.card(project_id, task_id).await else { return };
        let rounds = &self.d.rounds;
        let done = rounds.bounces_since_human(&card.comments);
        if done >= rounds.max_auto_bounces() {
            self.settle_after(task_id, "asked").await;
            let question = format!(
                "Tre giri di CI rossa dopo il land senza uscirne: {}. Il lavoro è già su main: lascia riprovare l'agente rispondendo qui, oppure annulla il land con `git revert -m 1 <commit>` (il commit è nella riga «Mergiato su main» di questa card).",
                first_line(why, 200)
            );
            return self.ask_person_after(project_id, task_id, question).await;
        }
        match self.reopen_on_main_red(project_id, task_id, mark.and_then(|m| m.who), done + 1, why).await {
            Ok(todo) => {
                eprintln!("[ci-after] {} rimandata all'agente: CI rossa su main", short(task_id));
                if todo && self.d.lands.offers().dispatcher {
                    self.d.lands.enter_todo(project_id, task_id).await;
                }
            }
            Err(e) => {
                eprintln!("[ci-after] {} non rimandata: {e}", short(task_id));
                let question = format!("La CI è rossa su main dopo il land e non sono riuscito a rimandare la card all'agente: {}", first_line(why, 200));
                self.ask_person_after(project_id, task_id, question).await;
            }
        }
    }

    /// Back in the queue with a fresh session: the worktree the old one ran in is gone.
    async fn reopen_on_main_red(&self, project_id: &str, task_id: &str, who: Option<String>, round: i64, why: &str) -> Got<bool> {
        let rounds = &self.d.rounds;
        // Its own comment: in front of the bounce message it would hide the words the rounds are counted by.
        let mark = format!("{}: il lavoro di questa card è già su main, il compito è un commit di correzione sopra, sul passo rosso nominato qui sotto.", rounds.main_red_note());
        let message = format!(
            "{}\n\nIl compito è un commit di correzione SOPRA main sul passo rosso nominato qui sopra: \
controlla il passo rosso nominato su origin/main di adesso: se è ancora rosso, correggi in avanti con un commit nuovo; \
se è verde (riparato altrove), dillo con il link della run e rimetti in review senza commit. \
ATTENZIONE: il tuo lavoro è GIÀ SU MAIN (la riga «Mergiato su main» di questa card dice il commit) e il tuo ramo è stato rimosso. \
Parti dal main aggiornato (`git fetch origin main`, ramo nuovo da `origin/main`), correggi IN AVANTI con un commit nuovo, niente revert. \
Quando rimetti in review atterra da sola, senza passare da una persona.",
            rounds.bounce_message(round, why, &[])
        );
        self.note(task_id, mark).await?;
        self.d.board.add_comment(NewComment { kind: None, ..NewComment::service(task_id, message) }).await?;
        let queued = self.patch(project_id, task_id, Some("todo"), None, Some("la CI su main è rossa dopo il land")).await?;
        let _ = self.note(task_id, rounds.fresh_session_note()).await;
        let todo = queued.status() == "todo";
        // The decision survives the round: the next green delivery lands by itself.
        let back = match who.filter(|w| !w.is_empty()) {
            Some(who) => self.d.board.set_land_intent(task_id, Some(&who), false).await.unwrap_or(queued),
            None => queued,
        };
        self.tell(project_id, back);
        Ok(todo)
    }

    /// Who broke a red batch: each card landed as its own push, whose CI already
    /// ran; the oldest red one is the culprit. `None`: no answer, no guess.
    async fn bisect_after_land(&self, project_id: &str, task_ids: &[String]) -> Option<Culprits> {
        let port = self.main_port(project_id).await?;
        let mut marks = Vec::new();
        for id in task_ids {
            marks.push((id, self.read_after(id).await.map(|m| m.commit).filter(|c| !c.is_empty())?));
        }
        let mut history = port.recent().await.ok().filter(|h| !h.is_empty())?;
        history.reverse();
        let mut located = Vec::new();
        for (id, commit) in marks {
            located.push((id, &history[place(&*port, &history, &commit).await?]));
        }
        located.sort_by(|a, b| a.1.at.total_cmp(&b.1.at));
        for (id, landed) in located {
            let v = port.verdict(&landed.sha).await.ok()?;
            match v.state {
                MainCiState::Pending | MainCiState::None => return None,
                MainCiState::Pass => {}
                MainCiState::Fail => {
                    let jobs = if v.failed.is_empty() { String::new() } else { format!(" ({})", v.failed.join(", ")) };
                    let url = v.url.filter(|u| !u.is_empty()).map(|u| format!(": {u}")).unwrap_or_default();
                    let why = format!("la CI del push su main `{}` è rossa{jobs}{url}", js::cut(&landed.sha, 8));
                    return Some(Culprits { guilty: vec![id.clone()], why: [(id.clone(), why)].into() });
                }
            }
        }
        None
    }

    /// Every landed card whose mark is not settled goes back in the queue: it
    /// lives in memory and a restart drops it. Returns how many were asked.
    pub async fn resume_after_measures(&self) -> usize {
        let rows = self.d.db.read(|db| {
            let sql = r#"SELECT id, project_id FROM tasks WHERE ci_after IS NOT NULL AND ci_after NOT LIKE '%"settled"%'"#;
            db.prepare(sql)?.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<Result<Vec<_>, _>>()
        });
        let mut asked = 0;
        for (id, project) in rows.await.unwrap_or_default() {
            // A board that turned the CI off since does not measure.
            if self.board_ci_mode(&project).await == CiMode::Off {
                self.write_after(&id, None).await;
                continue;
            }
            self.after_queue().request(&project, &id);
            asked += 1;
        }
        asked
    }

    // ── the watch of main ───────────────────────────────────────────────────

    /// Does a card of the `after` rule already carry this red? A mark that ended
    /// without proof of guilt owns nothing.
    async fn owned_by_after_card(&self, project_id: &str, sha: &str, port: &dyn MainCiPort) -> bool {
        let project = project_id.to_string();
        let rows = self.d.db.read(move |db| {
            db.prepare("SELECT ci_after FROM tasks WHERE project_id = ? AND ci_after IS NOT NULL")?.query_map([project], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()
        });
        let recent = now_ms() - 48 * 3_600_000;
        for text in rows.await.unwrap_or_default() {
            let Ok(mark) = serde_json::from_str::<AfterMark>(&text) else { continue };
            let closed = matches!(mark.settled.as_deref(), Some("green" | "faulted" | "asked"));
            if closed || mark.commit.is_empty() || js::date_parse(&mark.at).is_some_and(|at| at < recent) {
                continue;
            }
            if port.enters_at(&mark.commit, sha).await.unwrap_or(false) {
                return true;
            }
        }
        false
    }

    async fn is_open(&self, key: &str) -> Got<bool> {
        let key = key.to_string();
        let found = self.d.db.read(move |db| db.query_row("SELECT 1 FROM tasks WHERE claude_task_id = ?", [key], |_| Ok(())).optional());
        found.await.map(|r| r.is_some()).map_err(|e| e.to_string())
    }

    /// When the repair of a queue red was closed (`None`: never, or a repair of it is open), and whether one is open.
    async fn repair_of(&self, test: &str, since: &str) -> Got<(Option<String>, bool)> {
        let (test, since) = (test.to_string(), since.to_string());
        let found = self.d.db.read(move |db| {
            let open = db
                .query_row("SELECT 1 FROM tasks WHERE claude_task_id LIKE 'ci-queue-red:%' AND instr(claude_task_id, ':' || ?1 || ':') > 0 AND status != 'done' AND archived = 0 LIMIT 1", [&test], |_| Ok(()))
                .optional()?
                .is_some();
            if open {
                return Ok((None, true));
            }
            let closed = db
                .query_row("SELECT completed_at FROM tasks WHERE claude_task_id LIKE 'ci-queue-red:%' AND instr(claude_task_id, ':' || ?1 || ':') > 0 AND status = 'done' AND completed_at >= ?2 ORDER BY completed_at DESC LIMIT 1", [&test, &since], |r| r.get::<_, String>(0))
                .optional()?;
            Ok((closed, false))
        });
        found.await.map_err(|e| e.to_string())
    }

    /// Opens a card of the board's own, unless its cause already has one.
    async fn open_card(&self, task: NewTask) -> Got<Option<Task>> {
        if self.is_open(&task.idempotency_key).await? || self.d.board.merged_into_twin(&task.project_id, &task.text, &task.description, &task.created_by, &task.fingerprint).await? {
            return Ok(None);
        }
        let project = task.project_id.clone();
        let created = self.d.board.create(task).await?;
        self.tell(&project, created.clone());
        Ok(Some(created))
    }

    /// The CI of main of this project, looked at for the red no card owns: one
    /// card per commit. `None`: this board does not watch it.
    pub async fn watch_main(&self, project_id: &str) -> Got<Option<MainCiOutcome>> {
        let board = &self.d.board;
        if !self.d.lands.offers().main_ci || board.rules(project_id).await.map_or(true, |r| r.ci_phase == "off") {
            return Ok(None);
        }
        if !board.settings(project_id).await.is_ok_and(|s| s.review_checks.iter().any(|c| self.d.contract.is_ci_check(&c.cmd))) {
            return Ok(None);
        }
        let Some(port) = self.main_port(project_id).await else { return Ok(None) };
        if let Err(e) = self.open_quarantine_cards(project_id, &*port).await {
            eprintln!("[ci-quarantine] {project_id}: {e}");
        }
        if let Err(e) = self.keep_nightly_card(project_id, &*port).await {
            eprintln!("[e2e-nightly] {project_id}: {e}");
        }
        watch_main_ci(&*port, &Keeper { phase: self, project_id }, now_ms()).await.map(Some)
    }

    /// One card per file the CI quarantined, and one for the cap, each opened once.
    async fn open_quarantine_cards(&self, project_id: &str, port: &dyn MainCiPort) -> Got<()> {
        let state = port.quarantine().await?;
        let reds = queue_reds(state.as_deref());
        for mut c in quarantine_cards(project_id, state.as_deref(), now_ms())? {
            let red = reds.iter().find(|q| {
                c.fingerprint.as_deref() == Some(format!("ci-queue-red:{project_id}:{}", q.id).as_str()) || c.key == format!("ci-queue-red-stuck:{project_id}:{}:{}", q.id, q.since)
            });
            if let Some(red) = red {
                let (closed_at, open) = self.repair_of(&red.id, &red.since).await?;
                // A closed repair stays closed until the red comes back; an open one is not asked for twice.
                if closed_at.as_deref().is_some_and(|at| !queue_red_returned(state.as_deref(), &red.id, at)) {
                    continue;
                }
                if c.fingerprint.is_some() {
                    if open {
                        continue;
                    }
                    if let Some(at) = closed_at {
                        c.key = format!("{}:returned:{at}", c.key);
                    }
                }
            }
            let task = NewTask {
                fingerprint: c.fingerprint.unwrap_or_else(|| c.key.clone()),
                project_id: project_id.into(),
                text: c.title,
                status: "todo".into(),
                created_by: "cron:ci-quarantine".into(),
                idempotency_key: c.key.clone(),
                model: self.d.models.newest("sonnet"),
                description: c.description,
                bar: c.bar,
            };
            if let Some(task) = self.open_card(task).await? {
                eprintln!("[ci-quarantine] {}: aperta {}", c.key, short(task.id()));
            }
        }
        Ok(())
    }

    /// The open card of this cause, and whether this night was already said on one of its cards.
    async fn nightly_card(&self, fingerprint: &str, marker: &str) -> Got<(Option<(String, String)>, bool)> {
        let (fingerprint, marker) = (fingerprint.to_string(), marker.to_string());
        let found = self.d.db.read(move |db| {
            let open = db
                .query_row("SELECT id, status FROM tasks WHERE fingerprint = ? AND status != 'done' AND archived = 0 ORDER BY created_at LIMIT 1", [&fingerprint], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            let sql = "SELECT 1 FROM tasks t WHERE t.fingerprint = ?1 AND (instr(COALESCE(t.description, ''), ?2) > 0 \
                       OR EXISTS (SELECT 1 FROM task_comments c WHERE c.task_id = t.id AND instr(c.content, ?2) > 0)) LIMIT 1";
            let told = db.query_row(sql, [&fingerprint, &marker], |_| Ok(())).optional()?.is_some();
            Ok((open, told))
        });
        found.await.map_err(|e| e.to_string())
    }

    /// Was a card of this cause closed after `at`? That night did not measure the repair.
    async fn closed_after(&self, fingerprint: &str, at: &str) -> Got<bool> {
        let fingerprint = fingerprint.to_string();
        let found = self.d.db.read(move |db| {
            db.query_row("SELECT max(completed_at) FROM tasks WHERE fingerprint = ? AND status = 'done'", [fingerprint], |r| r.get::<_, Option<String>>(0))
        });
        let closed = found.await.map_err(|e| e.to_string())?;
        Ok(closed.as_deref().and_then(js::date_parse).zip(js::date_parse(at)).is_some_and(|(closed, started)| closed >= started))
    }

    async fn say_night(&self, project_id: &str, task_id: &str, opening: &str, words: String) -> Got<()> {
        self.d.board.add_comment(NewComment::service(task_id, words).replacing(&[opening])).await?;
        self.tell_fresh(project_id, task_id).await;
        Ok(())
    }

    /// The one card of the red e2e nightly (`nightly.rs`), brought up to the last night.
    async fn keep_nightly_card(&self, project_id: &str, port: &dyn MainCiPort) -> Got<()> {
        let Some(night) = parse_night(port.nightly().await?.as_deref()) else { return Ok(()) };
        let fingerprint = format!("e2e-nightly:{project_id}");
        let (open, told) = self.nightly_card(&fingerprint, &night.marker()).await?;
        if told {
            return Ok(());
        }
        match open {
            Some((id, status)) if night.green() => {
                if status == "review" {
                    return self.say_night(project_id, &id, GREEN_NIGHT, night.held_note()).await;
                }
                let closed = self.d.board.close_by_system(project_id, &id, &night.green_note()).await?;
                self.tell(project_id, closed);
                self.say_night(project_id, &id, GREEN_NIGHT, night.green_note()).await
            }
            Some((id, _)) => self.say_night(project_id, &id, RED_NIGHT, night.red_note()).await,
            None if night.green() || self.closed_after(&fingerprint, &night.at).await? => Ok(()),
            None => self.open_nightly_card(project_id, fingerprint, &night).await,
        }
    }

    /// A new card, or the one that closed lately taken up again by the recurrence gate.
    async fn open_nightly_card(&self, project_id: &str, fingerprint: String, night: &Night) -> Got<()> {
        let task = NewTask {
            fingerprint: fingerprint.clone(),
            project_id: project_id.into(),
            text: NIGHTLY_CARD_TITLE.into(),
            status: "todo".into(),
            created_by: "cron:e2e-nightly".into(),
            idempotency_key: format!("{fingerprint}:{}", night.run_id),
            model: self.d.models.newest("sonnet"),
            description: night.description(),
            bar: NIGHTLY_CARD_BAR.into(),
        };
        let id = match self.open_card(task).await? {
            Some(task) => task.id().to_string(),
            None => {
                let Some((id, _)) = self.nightly_card(&fingerprint, &night.marker()).await?.0 else { return Ok(()) };
                self.say_night(project_id, &id, RED_NIGHT, night.red_note()).await?;
                id
            }
        };
        eprintln!("[e2e-nightly] run {}: rossa, la segue {}", night.run_id, short(&id));
        if self.d.lands.offers().dispatcher {
            self.d.lands.enter_todo(project_id, &id).await;
        }
        Ok(())
    }

    /// Every project with a board gets its main looked at; one failing never
    /// stops the others. Returns how many cards were opened.
    pub async fn watch_main_all(&self) -> usize {
        if !self.d.lands.offers().main_ci {
            return 0;
        }
        let projects = self.d.db.read(|db| db.prepare("SELECT DISTINCT project_id FROM tasks WHERE archived = 0")?.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>());
        let mut opened = 0;
        for project in projects.await.unwrap_or_default() {
            match self.watch_main(&project).await {
                Ok(outcome) => opened += usize::from(outcome == Some(MainCiOutcome::Opened)),
                Err(e) => eprintln!("[main-ci] {project}: controllo fallito: {e}"),
            }
        }
        opened
    }

    // ── the sweep ───────────────────────────────────────────────────────────

    /// What the periodic sweep asks: the lost queues back in, main's own CI and
    /// the stalled cards looked at. One failing never stops the others.
    pub async fn sweep_after_land(&self) {
        if let Err(e) = self.resume_ci_queue().await {
            eprintln!("[ci-phase] ripresa della coda fallita: {e}");
        }
        self.resume_after_measures().await;
        self.watch_main_all().await;
        if let Err(e) = self.raise_stalled_path(now_ms()).await {
            eprintln!("[landing-path] allarme fallito: {e}");
        }
    }

    /// A card in the CI phase whose thread has been silent past the threshold, and
    /// that GitHub's merge queue does not hold, is raised to a person with its
    /// cause, without leaving the queue. A question already raised comes down once
    /// the pull request is in GitHub's queue.
    pub async fn raise_stalled_path(&self, now: i64) -> Got<usize> {
        for old in self.d.path.queued_stall_asks().await? {
            self.swap_stall_ask(&old.project_id, &old.task_id, Some(&old.ask), "").await;
        }
        let projects = self.d.db.read(|db| {
            let sql = "SELECT DISTINCT project_id FROM tasks WHERE archived = 0 AND stage = 'ci' AND land_intent IS NOT NULL";
            db.prepare(sql)?.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()
        });
        let projects = projects.await.map_err(|e| e.to_string())?;
        let queued: Vec<(String, String)> = projects.into_iter().flat_map(|p| self.pending(&p).into_iter().map(move |id| (p.clone(), id))).collect();
        let mut raised = 0;
        for c in self.d.path.stalled(now, &queued).await? {
            let question = format!("Fase CI ferma da {} min (oltre {}): {}", c.silent_minutes, self.d.path.stall_minutes(), c.cause);
            raised += usize::from(self.swap_stall_ask(&c.project_id, &c.task_id, None, &js::cut(&question, 400)).await);
        }
        Ok(raised)
    }

    /// `false`: the card refused it, or its question changed meanwhile.
    async fn swap_stall_ask(&self, project_id: &str, task_id: &str, from: Option<&str>, to: &str) -> bool {
        match self.d.path.swap_ask(project_id, task_id, from, to).await {
            Ok(Some(task)) => {
                self.tell(project_id, task);
                true
            }
            Ok(None) => false,
            Err(e) => {
                eprintln!("[landing-path] {} non segnalata: {e}", short(task_id));
                false
            }
        }
    }
}

/// Which of `history` (oldest first) carried `commit` into main.
async fn place(port: &dyn MainCiPort, history: &[MainCiCommit], commit: &str) -> Option<usize> {
    for (i, c) in history.iter().enumerate() {
        if port.enters_at(commit, &c.sha).await.unwrap_or(false) {
            return Some(i);
        }
    }
    None
}

struct Keeper<'a> {
    phase: &'a Phase,
    project_id: &'a str,
}

#[async_trait]
impl RedKeeper for Keeper<'_> {
    async fn owned(&self, sha: &str, port: &dyn MainCiPort) -> bool {
        self.phase.owned_by_after_card(self.project_id, sha, port).await
    }

    /// Another red while a main-red card is still open is a comment on it, not a new card.
    async fn open(&self, commit: &MainCiCommit, verdict: &MainCiVerdict) -> Got<bool> {
        let task = NewTask {
            fingerprint: format!("main-ci:{}", self.project_id),
            project_id: self.project_id.into(),
            text: main_red_title(&commit.sha),
            status: "todo".into(),
            created_by: "cron:main-ci".into(),
            idempotency_key: main_red_key(self.project_id, &commit.sha),
            model: self.phase.d.models.newest("sonnet"),
            description: describe_main_red(commit, verdict),
            bar: "La CI del push su main è verde su un commit che contiene la riparazione.".into(),
        };
        let Some(task) = self.phase.open_card(task).await? else { return Ok(false) };
        eprintln!("[main-ci] {} rossa senza una card che la possieda: aperta {}", short(&commit.sha), short(task.id()));
        if self.phase.d.lands.offers().dispatcher {
            self.phase.d.lands.enter_todo(self.project_id, task.id()).await;
        }
        Ok(true)
    }
}

pub(super) struct AfterHooks(pub(super) Weak<Phase>);

#[async_trait]
impl QueueHooks for AfterHooks {
    fn landed(&self) -> bool {
        true
    }
    fn collect_ms(&self) -> Option<u64> {
        self.0.upgrade()?.d.collect_ms
    }
    async fn measure(&self, project_id: &str, task_ids: &[String]) -> Got<Measure> {
        let phase = self.0.upgrade().ok_or("the CI phase is gone")?;
        phase.measure_cards(project_id, task_ids, MeasureOf::Landed).await
    }
    /// Green: nothing left to do but drop the mark, the queue writes the note.
    async fn land(&self, project_id: &str, task_id: &str) -> Got<()> {
        if let Some(phase) = self.0.upgrade() {
            phase.settle_after(task_id, "green").await;
            phase.tell_fresh(project_id, task_id).await;
        }
        Ok(())
    }
    async fn bounce(&self, project_id: &str, task_id: &str, why: &str) -> Got<()> {
        if let Some(phase) = self.0.upgrade() {
            phase.bounce_after_land(project_id, task_id, why).await;
        }
        Ok(())
    }
    async fn give_up(&self, project_id: &str, task_id: &str, why: &str) {
        if let Some(phase) = self.0.upgrade() {
            phase.settle_after(task_id, "asked").await;
            phase.ask_person_after(project_id, task_id, format!("La CI dopo il land non dà un esito: {}. Il lavoro è già su main.", first_line(why, 220))).await;
        }
    }
    async fn still_wanted(&self, _project_id: &str, task_id: &str) -> bool {
        let Some(phase) = self.0.upgrade() else { return false };
        phase.read_after(task_id).await.is_some_and(|m| m.settled.is_none_or(|s| s.is_empty())) && !phase.flag(task_id, "archived").await
    }
    async fn note(&self, task_id: &str, text: &str) {
        if let Some(phase) = self.0.upgrade() {
            news(&phase, task_id, text).await;
        }
    }
    /// The board could not measure it, round after round: the mark closes, one
    /// note says so, the card stays done.
    async fn abandon(&self, _project_id: &str, task_id: &str, why: &str) -> Option<Got<()>> {
        let phase = self.0.upgrade()?;
        phase.settle_after(task_id, "faulted").await;
        let words = format!(
            "CI dopo il land non misurata, smetto di riprovare: {}. Il lavoro è già su main e la card resta chiusa; il guasto è della board, la CI di main lo misura comunque al push.",
            js::cut(why, 220)
        );
        Some(phase.d.board.add_comment(NewComment::service(task_id, words).replacing(&["CI non misurata"])).await.map(|_| ()))
    }
    async fn bisect(&self, project_id: &str, task_ids: &[String]) -> Option<Culprits> {
        self.0.upgrade()?.bisect_after_land(project_id, task_ids).await
    }
}
