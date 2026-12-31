//! The board's automatic moves after a delivery: a red card goes back to its
//! agent, and accepted work goes through the CI phase before it lands.
//!
//! The rule of a board is `before` (measure, then land: this file) or `after`
//! (land, then measure: `after.rs`). The queue between the two halves is the
//! host's, built on the hooks of this group.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use async_trait::async_trait;
use serde_json::{json, Value};
use topics_server_core::js::{iso_time, now_ms};
use topics_server_core::rusqlite::{params, OptionalExtension};
use topics_server_core::Db;

use super::js;
use super::main_ci::{MainCiPort, MainCiState};
use super::pictures::CardPictures;
use crate::ports::ci::{
    Board, BounceVerdict, Card, CheckRun, Claims, Contract, Got, Integration, IntegrationQueue, LandOptions, LandingPath, Lands, Measure, Models, NewComment, QueueHooks, Rounds, Task, TaskPatch, TaskUpdate,
    WorkflowRules, STAGE_CI,
};

/// Sends a frame to every connected client (`Events::publish`).
pub type Publish = Arc<dyn Fn(Value) + Send + Sync>;
/// `createIntegrationQueue`.
pub type MakeQueue = Arc<dyn Fn(Arc<dyn QueueHooks>) -> Arc<dyn IntegrationQueue> + Send + Sync>;

/// main's own CI, by project; `None`: this project has none.
#[async_trait]
pub trait MainCi: Send + Sync {
    async fn port(&self, project_id: &str) -> Option<Arc<dyn MainCiPort>>;
}

#[derive(Clone)]
pub struct CiPhaseDeps {
    /// Read only: `tasks` has another writer.
    pub db: Db,
    pub board: Arc<dyn Board>,
    pub rounds: Arc<dyn Rounds>,
    pub claims: Arc<dyn Claims>,
    pub path: Arc<dyn LandingPath>,
    pub lands: Arc<dyn Lands>,
    pub integration: Arc<dyn Integration>,
    pub contract: Arc<dyn Contract>,
    pub models: Arc<dyn Models>,
    pub main_ci: Arc<dyn MainCi>,
    pub pictures: Option<Arc<CardPictures>>,
    pub publish: Publish,
    pub queue: MakeQueue,
    pub collect_ms: Option<u64>,
}

/// When accepted work meets the CI.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CiMode {
    Off,
    Before,
    After,
}

/// Where a card carrying a decision to land goes when it is back in review.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Returned {
    /// In the CI phase.
    Ci,
    /// The automatic land decides again, with all its rules.
    Auto,
    /// A person looks, or it is already closed.
    Person,
    No,
}

/// The words the agent reads when its card is sent back.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum BounceAs {
    #[default]
    Red,
    /// The scheduled review's own send-back.
    Scheduled,
    /// The reply to the agent's own question: sent as it is, no round used.
    Answer,
    /// The bar gave no verdict: sent as it is, no round counts.
    NoOutcome,
}

pub(super) fn updated(project_id: &str, task: Value) -> Value {
    json!({ "type": "task:updated", "projectId": project_id, "task": task })
}

pub(super) fn first_line(text: &str, max: usize) -> String {
    js::cut(text.split('\n').next().unwrap_or_default(), max)
}

fn short(task_id: &str) -> String {
    js::cut(task_id, 8)
}

/// The board's two automatic moves; cheap to clone.
#[derive(Clone)]
pub struct CiPhase(Arc<Phase>);

impl std::ops::Deref for CiPhase {
    type Target = Phase;
    fn deref(&self) -> &Phase {
        &self.0
    }
}

pub struct Phase {
    pub(super) d: CiPhaseDeps,
    /// Itself, for the work that goes on behind an answer.
    pub(super) me: Weak<Phase>,
    /// The commit each card was measured on: it lands only if it still delivers that one.
    measured: Mutex<HashMap<String, String>>,
    before: OnceLock<Arc<dyn IntegrationQueue>>,
    pub(super) after: OnceLock<Arc<dyn IntegrationQueue>>,
}

impl CiPhase {
    pub fn new(deps: CiPhaseDeps) -> Self {
        let phase = Arc::new_cyclic(|me| Phase { d: deps, me: me.clone(), measured: Mutex::default(), before: OnceLock::new(), after: OnceLock::new() });
        let make = &phase.d.queue;
        let _ = phase.before.set(make(Arc::new(BeforeHooks(phase.me.clone()))));
        let _ = phase.after.set(make(Arc::new(super::after::AfterHooks(phase.me.clone()))));
        Self(phase)
    }
}

/// How the measure of a batch finds the commit and the repository of a card.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum MeasureOf {
    /// The delivery of a card in review, in the repository it lives in.
    Delivery,
    /// What a landed card's mark kept.
    Landed,
}

impl Phase {
    // ── small readings ──────────────────────────────────────────────────────

    /// The card, or `None` when there is none or it cannot be read now.
    pub(super) async fn card(&self, project_id: &str, task_id: &str) -> Option<Card> {
        self.d.board.get(task_id, Some(project_id)).await.unwrap_or_else(|e| {
            eprintln!("[ci-phase] {} illeggibile: {e}", short(task_id));
            None
        })
    }

    pub(super) async fn task(&self, project_id: &str, task_id: &str) -> Option<Task> {
        self.card(project_id, task_id).await.map(|c| c.task)
    }

    pub(super) fn tell(&self, project_id: &str, task: Task) {
        (self.d.publish)(updated(project_id, task.0));
    }

    pub(super) async fn tell_fresh(&self, project_id: &str, task_id: &str) {
        if let Some(task) = self.task(project_id, task_id).await {
            self.tell(project_id, task);
        }
    }

    pub(super) async fn note(&self, task_id: &str, words: impl Into<String>) -> Got<()> {
        self.d.board.add_comment(NewComment::service(task_id, words)).await
    }

    pub(super) async fn patch(&self, project_id: &str, task_id: &str, status: Option<&str>, human_ask: Option<String>, reason: Option<&str>) -> Got<Task> {
        let patch = TaskPatch { status: status.map(str::to_string), human_ask, preview_image: None };
        let update = TaskUpdate { task_id: task_id.into(), actor: "human".into(), by: "system".into(), project_id: Some(project_id.into()), patch, status_reason: reason.map(str::to_string) };
        self.d.board.update(update).await
    }

    /// Puts a question for a person on the card.
    pub(super) async fn ask(&self, project_id: &str, task_id: &str, question: String) -> Got<()> {
        let asked = self.patch(project_id, task_id, None, Some(question), None).await?;
        self.tell(project_id, asked);
        Ok(())
    }

    /// One text column of a card; `None` when it is null, absent or unreadable.
    pub(super) async fn column(&self, task_id: &str, column: &'static str) -> Option<String> {
        let id = task_id.to_string();
        self.d.db.read(move |db| db.query_row(&format!("SELECT {column} FROM tasks WHERE id = ?"), [id], |r| r.get::<_, Option<String>>(0)).optional()).await.ok().flatten().flatten()
    }

    pub(super) async fn flag(&self, task_id: &str, column: &'static str) -> bool {
        let id = task_id.to_string();
        let value = self.d.db.read(move |db| db.query_row(&format!("SELECT {column} FROM tasks WHERE id = ?"), [id], |r| r.get::<_, Option<i64>>(0)).optional()).await;
        value.ok().flatten().flatten().unwrap_or_default() != 0
    }

    /// Is this card's work ON MAIN? Only a `landed` that a land SAW counts: a
    /// deduced one is not a merge.
    pub async fn landed_on_main(&self, task: &Task) -> bool {
        task.text("landingState") == Some("landed") && self.flag(task.id(), "landing_witnessed").await
    }

    async fn rules(&self, project_id: &str) -> Option<WorkflowRules> {
        self.d.board.rules(project_id).await.ok()
    }

    /// The board's card reconciler acts: its own count caps the send-backs.
    async fn reconciler_on(&self, project_id: &str) -> bool {
        let project = project_id.to_string();
        self.d.db.read(move |db| Ok(topics_server_core::reconciler_mode::is_reconciler_on(db, &project))).await.unwrap_or(false)
    }

    /// A person holds the card or does its work: no agent to send it to. A card
    /// whose owners cannot be read is not sent.
    async fn agent_barred(&self, task_id: &str) -> bool {
        let id = task_id.to_string();
        self.d.db.read(move |db| topics_server_core::step_owners::agent_barred(db, &id)).await.unwrap_or_else(|e| {
            eprintln!("[red-bounce] owners of {} unreadable: {e}", short(task_id));
            true
        })
    }

    /// The board's reviewer covers classes: a CI outcome goes to the agent, never to a person.
    async fn reviewer_owns_ci(&self, project_id: &str) -> bool {
        self.rules(project_id).await.is_some_and(|r| !r.reviewer_covers.is_empty())
    }

    /// The mode as far as the board can act: `Off` without CI rows, a repository
    /// and the merge switch, whatever its rules say.
    pub async fn board_ci_mode(&self, project_id: &str) -> CiMode {
        if !self.d.lands.offers().integration_repo {
            return CiMode::Off;
        }
        let mode = match self.rules(project_id).await.as_ref().map(|r| r.ci_phase.as_str()) {
            Some("before") => CiMode::Before,
            Some("after") => CiMode::After,
            _ => return CiMode::Off,
        };
        let ready = self.d.board.settings(project_id).await.is_ok_and(|s| s.dispatch_auto_merge && s.review_checks.iter().any(|c| self.d.contract.is_ci_check(&c.cmd)));
        if ready {
            mode
        } else {
            CiMode::Off
        }
    }

    /// Does accepted work wait for the CI BEFORE it lands?
    pub async fn board_has_ci_phase(&self, project_id: &str) -> bool {
        self.board_ci_mode(project_id).await == CiMode::Before
    }

    pub(super) fn before(&self) -> &Arc<dyn IntegrationQueue> {
        self.before.get().expect("set when the phase is built")
    }

    /// Cards queued or being measured before their land.
    pub fn pending(&self, project_id: &str) -> Vec<String> {
        self.before().pending(project_id)
    }

    // ── a red that is not the card's own ────────────────────────────────────

    /// The jobs red on the newest commit of main whose CI concluded: empty is green, `None` unknown.
    async fn main_failed_jobs(&self, project_id: &str) -> Option<Vec<String>> {
        let port = self.main_port(project_id).await?;
        for c in port.recent().await.ok()? {
            let v = port.verdict(&c.sha).await.ok()?;
            match v.state {
                MainCiState::Pending | MainCiState::None => {}
                MainCiState::Pass => return Some(Vec::new()),
                MainCiState::Fail => return Some(v.failed),
            }
        }
        None
    }

    pub(super) async fn main_port(&self, project_id: &str) -> Option<Arc<dyn MainCiPort>> {
        if !self.d.lands.offers().main_ci {
            return None;
        }
        self.d.main_ci.port(project_id).await
    }

    /// How many OTHER cards of the project are red on each of `checks`, inside the window.
    async fn others_red_on(&self, project_id: &str, task_id: &str, checks: &[String]) -> HashMap<String, i64> {
        let (project, task) = (project_id.to_string(), task_id.to_string());
        let rows = self.d.db.read(move |db| {
            let sql = "SELECT checks_json, updated_at FROM tasks WHERE project_id = ? AND id <> ? AND archived = 0 AND status = 'review' AND checks_state = 'fail'";
            db.prepare(sql)?.query_map(params![project, task], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?)))?.collect::<Result<Vec<_>, _>>()
        });
        let since = now_ms() - self.d.rounds.inherited_window_ms();
        let mut count: HashMap<String, i64> = checks.iter().map(|c| (c.clone(), 0)).collect();
        for (json, at) in rows.await.unwrap_or_default() {
            if at.and_then(|at| js::date_parse(&at)).is_some_and(|at| at < since) {
                continue;
            }
            let runs: Value = json.and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default();
            for (check, n) in &mut count {
                let red = |c: &Value| c["ok"] == false && c["notMeasured"] != true && c["name"] == check.as_str();
                *n += i64::from(runs.as_array().is_some_and(|runs| runs.iter().any(red)));
            }
        }
        count
    }

    /// The failing check of this card that main (or enough other cards) shows red too.
    pub async fn inherited_red_of(&self, project_id: &str, task: &Task) -> Option<String> {
        let main_failed = self.main_failed_jobs(project_id).await;
        self.inherited_red(project_id, task, main_failed.as_deref()).await
    }

    async fn inherited_red(&self, project_id: &str, task: &Task, main_failed: Option<&[String]>) -> Option<String> {
        let failed: Vec<String> = task.checks().into_iter().filter(|r| !r.ok && r.not_measured != Some(true)).map(|r| r.name).collect();
        let others = self.others_red_on(project_id, task.id(), &failed).await;
        self.d.rounds.inherited_red(&failed, main_failed.unwrap_or_default(), &others)
    }

    /// The card's own red as a comment for the agent; `None` when green or inherited.
    pub async fn red_comment_of(&self, task_id: &str) -> Option<String> {
        let task = self.d.board.get(task_id, None).await.ok()??.task;
        if task.text("checksState") != Some("fail") || self.inherited_red_of(task.project_id(), &task).await.is_some() {
            return None;
        }
        Some(self.checks_comment(&task))
    }

    fn checks_comment(&self, task: &Task) -> String {
        self.d.rounds.checks_comment(&task.checks(), task.text("checksCommit"))
    }

    /// A red that is not the card's own waits instead of bouncing, until main no
    /// longer shows it: then the card is measured again from scratch. `true`: it stays put.
    async fn hold_inherited_red(&self, project_id: &str, task: &Task) -> Got<bool> {
        let rounds = &self.d.rounds;
        let waited = rounds.inherited_check(task.text("waitReason"));
        let main_failed = self.main_failed_jobs(project_id).await;
        if let Some(waited) = waited {
            if main_failed.is_none_or(|failed| rounds.main_shows_red(&waited, &failed)) {
                return Ok(true);
            }
            self.d.board.clear_wait_and_checks(task.id()).await?;
            self.tell_fresh(project_id, task.id()).await;
            return Ok(true);
        }
        let Some(check) = self.inherited_red(project_id, task, main_failed.as_deref()).await else { return Ok(false) };
        self.d.board.set_wait(task.id(), &format!("{}{check}", rounds.inherited_wait()), &iso_time(now_ms())).await?;
        self.tell_fresh(project_id, task.id()).await;
        eprintln!("[red-bounce] {} in attesa: rosso ereditato ({check})", short(task.id()));
        Ok(true)
    }

    // ── back to the agent ───────────────────────────────────────────────────

    /// A red card goes back to its agent by itself. `true`: the card left review.
    pub async fn bounce_red(&self, project_id: &str, task_id: &str) -> Got<bool> {
        let Some(Card { task, comments }) = self.card(project_id, task_id).await else { return Ok(false) };
        let rounds = &self.d.rounds;
        let checks = task.checks();
        let field = |name: &str| task.0.get(name).cloned().unwrap_or_default();
        let card = json!({
            "status": task.status(),
            "archived": self.flag(task_id, "archived").await,
            "checksState": field("checksState"),
            "checksCommit": field("checksCommit"),
            "deliveryCommit": field("deliveryCommit"),
            "humanAsk": field("humanAsk"),
            "failedCheck": checks.iter().find(|r| !r.ok).map(|r| r.name.as_str()),
        });
        let mut verdict = rounds.verdict(&card, &comments, self.d.lands.turn_is_live(&task).await);
        if verdict.exhausted && self.reconciler_on(project_id).await {
            verdict = BounceVerdict { bounce: true, round: rounds.bounces_since_human(&comments) + 1, exhausted: false };
        }
        if !verdict.bounce {
            if verdict.exhausted && task.filled("humanAsk").is_none() {
                if self.reviewer_owns_ci(project_id).await {
                    // Nobody is asked: the agent gets the log again and is told to change approach.
                    let round = rounds.bounces_since_human(&comments) + 1;
                    return Ok(self.send_back(project_id, task_id, &rounds.exhausted_message(round, &self.checks_comment(&task))).await);
                }
                // The card stays in review either way.
                let _ = self.ask(project_id, task_id, "Tre giri rossi di fila senza uscirne: guarda il log dei check e decidi come procedere.".into()).await;
            }
            return Ok(false);
        }
        if self.hold_inherited_red(project_id, &task).await? {
            return Ok(false);
        }
        let message = rounds.bounce_message(verdict.round, &self.checks_comment(&task), &rounds.fail_lines(&checks));
        Ok(self.send_back(project_id, task_id, &message).await)
    }

    /// A card in review that cannot land as it stands goes back with `why`, on
    /// the same round count as a red. `true`: the card left review.
    pub async fn bounce_with_reason(&self, project_id: &str, task_id: &str, why: &str, how: BounceAs) -> bool {
        let Some(Card { task, comments }) = self.card(project_id, task_id).await else { return false };
        if task.status() != "review" || self.d.lands.turn_is_live(&task).await || (how != BounceAs::Answer && task.asks_a_person()) {
            return false;
        }
        let rounds = &self.d.rounds;
        let done = rounds.bounces_since_human(&comments);
        let message = match how {
            BounceAs::Answer | BounceAs::NoOutcome => why.to_string(),
            _ if done >= rounds.max_auto_bounces() && !self.reconciler_on(project_id).await => return false,
            BounceAs::Scheduled => rounds.scheduled_message(done + 1, why),
            BounceAs::Red => rounds.bounce_message(done + 1, why, &[]),
        };
        self.send_back(project_id, task_id, &message).await
    }

    /// The moves a person's reject makes, made by the system: the review decision,
    /// then the resume of the bound session, or the queue when nobody is bound.
    /// The decision to land survives it.
    async fn send_back(&self, project_id: &str, task_id: &str, message: &str) -> bool {
        if self.agent_barred(task_id).await {
            return false;
        }
        // A node's mirror is restarted only by its origin board (a new run): the origin may have closed it already.
        let mirror = self.card(project_id, task_id).await.is_some_and(|c| c.task.text("claudeTaskId").is_some_and(|k| k.starts_with("node-run:")));
        if mirror {
            return false;
        }
        let task = match self.d.board.review_decision(task_id, "reject", Some(message), project_id).await {
            Ok(task) => task,
            Err(e) => {
                eprintln!("[red-bounce] {} non rimandata: {e}", short(task_id));
                return false;
            }
        };
        self.tell(project_id, task.clone());
        if task.status() != "in_progress" {
            return false; // the bounce cap refused: the card waits in review for its owner
        }
        eprintln!("[red-bounce] {} rimandata all'agente", short(task_id));
        if !self.d.lands.offers().dispatcher {
            return true;
        }
        if task.filled("assignedTopicId").is_some() {
            let (lands, id, message) = (self.d.lands.clone(), task_id.to_string(), message.to_string());
            tokio::spawn(async move {
                if let Err(e) = lands.resume(&id, &message).await {
                    eprintln!("[red-bounce] resume fallito per {id}: {e}");
                }
            });
            return true;
        }
        match self.patch(project_id, task_id, Some("todo"), None, None).await {
            Ok(queued) => {
                // The requeue is what matters, the note is not.
                let _ = self.note(task_id, self.d.rounds.fresh_session_note()).await;
                let ready = queued.status() == "todo";
                self.tell(project_id, queued);
                if ready {
                    self.d.lands.enter_todo(project_id, task_id).await;
                }
            }
            Err(e) => eprintln!("[red-bounce] {} non rimessa in coda: {e}", short(task_id)),
        }
        true
    }

    // ── the phase ───────────────────────────────────────────────────────────

    /// A land asked for enters the phase: the card keeps its status, moves to the
    /// CI column and carries who decided. `false`: no phase here, the caller lands.
    pub async fn enter_ci_phase(&self, project_id: &str, task_id: &str, options: &LandOptions) -> bool {
        match self.board_ci_mode(project_id).await {
            CiMode::After => return self.land_then_measure(project_id, task_id, options).await.is_some_and(|ticket| !ticket.is_null()),
            CiMode::Off => return false,
            CiMode::Before => {}
        }
        let Some(cur) = self.task(project_id, task_id).await else { return false };
        // An analysis has nothing to measure; code already on main has nothing to integrate.
        if !has_own_code(&cur) || self.landed_on_main(&cur).await {
            return false;
        }
        let Ok(task) = self.d.board.set_land_intent(task_id, Some(who_decided(options)), true).await else { return false };
        // A `landed` left over from a deduction must not survive a land that is only asked.
        self.d.lands.mark_land_pending(task_id).await;
        if !self.pending(project_id).iter().any(|id| id == task_id) {
            let words = "Fase CI: la misuro insieme a main e alle altre card accettate, con la CI della board. Se è verde atterra da sola; se si rompe torna all'agente e poi qui, senza ripassare dalla review.";
            let _ = self.d.board.add_comment(NewComment::service(task_id, words).replacing(&["Fase CI:"])).await;
        }
        let fresh = self.task(project_id, task_id).await.unwrap_or(task);
        self.tell(project_id, fresh);
        self.before().request(project_id, task_id);
        true
    }

    fn remember(&self, task_id: &str, commit: &str) {
        self.measured.lock().unwrap_or_else(|p| p.into_inner()).insert(task_id.into(), commit.into());
    }

    fn forget(&self, task_id: &str) -> Option<String> {
        self.measured.lock().unwrap_or_else(|p| p.into_inner()).remove(task_id)
    }

    async fn delivery_commit(&self, project_id: &str, task_id: &str) -> Option<String> {
        self.task(project_id, task_id).await?.filled("deliveryCommit").map(str::to_string)
    }

    /// Builds the integration commit of these cards on main and reads the board's CI rows on it.
    pub(super) async fn measure_cards(&self, project_id: &str, task_ids: &[String], of: MeasureOf) -> Got<Measure> {
        let mut cards = Vec::new();
        for id in task_ids {
            let commit = match of {
                MeasureOf::Delivery => self.delivery_commit(project_id, id).await,
                MeasureOf::Landed => self.read_after(id).await.map(|m| m.commit).filter(|c| !c.is_empty()),
            };
            cards.extend(commit.map(|c| (id.clone(), c)));
        }
        if of == MeasureOf::Delivery {
            cards.iter().for_each(|(id, commit)| self.remember(id, commit));
        }
        let repo = match cards.first() {
            None => None,
            Some((id, _)) => {
                let kept = if of == MeasureOf::Landed { self.read_after(id).await.and_then(|m| m.repo) } else { None };
                match kept {
                    Some(repo) => Some(repo),
                    // Bun defect, reproduced: before the land it calls the door without
                    // asking whether there is one, and the measure fails.
                    None if of != MeasureOf::Landed && !self.d.lands.offers().integration_repo => return Err("deps.integrationRepo is not a function".into()),
                    None => self.integration_repo(id).await,
                }
            }
        };
        let Some(repo) = repo.filter(|r| !r.is_empty()) else {
            return Ok(Measure { verdict: "unmeasured".into(), why: Some("il repository della card non si trova".into()), ..Measure::default() });
        };
        let checks: Vec<_> = self.d.board.settings(project_id).await?.review_checks.into_iter().filter(|c| self.d.contract.is_ci_check(&c.cmd)).collect();
        Ok(self.d.integration.measure(&repo, &cards, &checks).await)
    }

    pub(super) async fn integration_repo(&self, task_id: &str) -> Option<String> {
        if !self.d.lands.offers().integration_repo {
            return None;
        }
        self.d.lands.integration_repo(task_id).await
    }

    /// The phase stops for this card: the decision goes back to a person, with the reason.
    async fn give_up(&self, project_id: &str, task_id: &str, why: &str) {
        let given = async {
            self.d.board.set_land_intent(task_id, None, false).await?;
            self.ask(project_id, task_id, format!("Fase CI ferma: {}", first_line(why, 220))).await
        };
        if let Err(e) = given.await {
            eprintln!("[integration] {} non restituita a una persona: {e}", short(task_id));
        }
    }

    /// Lands a card the CI cleared, unless it moved on in the meantime.
    async fn land_measured(&self, project_id: &str, task_id: &str) {
        let measured = self.forget(task_id);
        let now = self.delivery_commit(project_id, task_id).await;
        if measured.is_none() || measured != now {
            self.before().request(project_id, task_id);
            return;
        }
        // A person who wrote on the card during the phase waits for an answer, not for a merge.
        if let Some(since) = self.column(task_id, "land_intent_at").await.filter(|s| !s.is_empty()) {
            let comments = self.card(project_id, task_id).await.map(|c| c.comments).unwrap_or_default();
            if comments.iter().any(|c| self.d.rounds.is_person_word(c) && c["createdAt"].as_str().is_some_and(|at| at > since.as_str())) {
                return self.give_up(project_id, task_id, "hai scritto sulla card mentre era in fase CI: non la atterro finché non rispondi").await;
            }
        }
        if self.waits_for_the_scheduled_review(project_id, task_id).await {
            let words = "Fase CI verde, ma il ripasso a orario non ha ancora liberato questo commit: non atterra finché la sua riga non c'è. Al prossimo ripasso, se lo libera, atterra da sola.";
            if self.d.board.set_land_intent(task_id, None, false).await.is_ok() {
                let _ = self.note(task_id, words).await;
            }
            return;
        }
        self.d.lands.land_direct(project_id, task_id, &LandOptions::default()).await;
        let settled = self.d.lands.when_landed(task_id).await.and_then(Result::ok);
        let Some(after) = self.task(project_id, task_id).await else { return };
        // The pull request waits for GitHub: the decision stays and the next sweep resumes it.
        if settled.is_some_and(|s| s["outcome"] == "waiting") {
            return;
        }
        if after.status() == "done" {
            let _ = self.d.board.set_land_intent(task_id, None, false).await;
            return;
        }
        // Back with the agent, on main but with open steps, or already asked by the land.
        if after.status() != "review" || self.landed_on_main(&after).await || after.asks_a_person() {
            return;
        }
        // The land refused: measuring again would pay a CI run for the same refusal.
        self.give_up(project_id, task_id, "il land dopo la CI verde non è andato: leggi l'ultima riga del sistema nel thread").await;
    }

    /// With the scheduled review on, an automatic decision lands only the commit the review cleared.
    async fn waits_for_the_scheduled_review(&self, project_id: &str, task_id: &str) -> bool {
        let Some(cur) = self.task(project_id, task_id).await.filter(|t| t.text("landIntent") == Some("auto")) else { return false };
        if !self.rules(project_id).await.is_some_and(|r| r.scheduled_review_minutes > 0.0) && !self.reconciler_on(project_id).await {
            return false;
        }
        let cleared = |commit: &str| {
            let cmd = self.d.rounds.scheduled_review_cmd(commit);
            cur.checks().iter().any(|r: &CheckRun| r.ok && r.cmd == cmd)
        };
        !cur.filled("deliveryCommit").is_some_and(cleared)
    }

    async fn bounce_measured(&self, project_id: &str, task_id: &str, why: &str) {
        self.forget(task_id);
        let Some(card) = self.card(project_id, task_id).await else { return };
        let rounds = &self.d.rounds;
        let done = rounds.bounces_since_human(&card.comments);
        if done < rounds.max_auto_bounces() {
            self.send_back(project_id, task_id, &rounds.bounce_message(done + 1, why, &[])).await;
        } else if self.reviewer_owns_ci(project_id).await {
            self.send_back(project_id, task_id, &rounds.exhausted_message(done + 1, why)).await;
        } else if self.d.board.set_land_intent(task_id, None, false).await.is_ok() {
            // Three rounds without an exit: the person decides, with the reason in front.
            let _ = self.ask(project_id, task_id, format!("Tre giri nella fase CI senza uscirne: {}", first_line(why, 200))).await;
        }
    }

    /// Out of the lane: the card leaves the CI column and says why.
    async fn dropped(&self, project_id: &str, task_id: &str) {
        let Some(task) = self.task(project_id, task_id).await.filter(|t| t.text("stage") == Some(STAGE_CI)) else { return };
        let ask = js::trim(task.text("humanAsk").unwrap_or_default());
        let reason = if ask.is_empty() { "nessuna domanda registrata: la card non è più attesa dalla coda".into() } else { js::cut(ask, 300) };
        let left = async {
            self.d.board.leave_ci_stage(task_id).await?;
            self.note(task_id, format!("Tolta dalla fase CI: {reason}")).await
        };
        if left.await.is_ok() {
            self.tell_fresh(project_id, task_id).await;
        }
    }

    async fn still_wanted(&self, project_id: &str, task_id: &str) -> bool {
        let Some(t) = self.task(project_id, task_id).await else { return false };
        if t.status() != "review" || t.filled("landIntent").is_none() || t.filled("deliveryCommit").is_none() || self.landed_on_main(&t).await {
            return false;
        }
        if matches!(t.text("checksState"), Some("fail" | "running")) || t.asks_a_person() || self.d.lands.turn_is_live(&t).await {
            return false;
        }
        !self.flag(task_id, "archived").await
    }

    /// No green bar on the card's own exact commit: measured alone.
    async fn solo(&self, project_id: &str, task_id: &str) -> bool {
        self.task(project_id, task_id).await.is_none_or(|t| {
            let commit = t.filled("deliveryCommit");
            t.text("checksState") != Some("pass") || commit.is_none() || t.text("checksCommit") != commit
        })
    }

    async fn on_green(&self, task_id: &str) {
        self.d.path.record(task_id, "ci_green").await;
        if let Some(pictures) = self.d.pictures.clone() {
            let (id, repo) = (task_id.to_string(), self.integration_repo(task_id).await);
            tokio::spawn(async move { pictures.attach(&id, None, repo.as_deref()).await });
        }
    }

    // ── back in review ──────────────────────────────────────────────────────

    /// A card carrying a decision to land, back in review. A person's decision
    /// holds for what they saw: a new commit that touches a person's place goes
    /// back to the person.
    pub async fn return_to_ci_phase(&self, project_id: &str, task_id: &str) -> Returned {
        self.come_back(project_id, task_id).await.unwrap_or(Returned::No)
    }

    /// The same for a caller that lands by itself on a board with no CI phase:
    /// `None` = every guard passed, and the land is the caller's.
    pub async fn return_or_land(&self, project_id: &str, task_id: &str) -> Option<Returned> {
        match self.come_back(project_id, task_id).await {
            None if self.board_ci_mode(project_id).await != CiMode::Off => Some(Returned::No),
            answer => answer,
        }
    }

    /// `None`: the guards passed and no phase took the card.
    async fn come_back(&self, project_id: &str, task_id: &str) -> Option<Returned> {
        let Some(t) = self.task(project_id, task_id).await else { return Some(Returned::No) };
        let (Some(intent), Some(commit)) = (t.filled("landIntent"), t.filled("deliveryCommit")) else { return Some(Returned::No) };
        if t.status() != "review" {
            return Some(Returned::No);
        }
        // The decision was "this goes to main", and it is there: the card closes.
        if self.landed_on_main(&t).await {
            let closed = async {
                let done = self.d.board.review_decision(task_id, "approve", None, project_id).await?;
                self.d.board.set_land_intent(task_id, None, false).await?;
                let fresh = self.task(project_id, task_id).await.unwrap_or(done);
                self.tell(project_id, fresh);
                Ok::<_, String>(())
            };
            if let Err(e) = closed.await {
                eprintln!("[integration] {} già su main ma non chiusa: {e}", short(task_id));
            }
            return Some(Returned::Person);
        }
        if t.asks_a_person() || matches!(t.text("checksState"), Some("fail" | "running")) {
            return Some(Returned::No);
        }
        if intent == "auto" {
            return Some(Returned::Auto);
        }
        if let Some(from) = t.filled("landIntentCommit").filter(|from| *from != commit) {
            // A delivery other than the one approved must be green on its own commit first.
            let measured = t.text("checksCommit");
            if t.text("checksState") != Some("pass") || measured != Some(commit) {
                self.d.rounds.note_stale_checks(task_id, measured, commit).await;
                return Some(Returned::No);
            }
            let files = if self.d.lands.offers().files_between { self.d.lands.files_between(task_id, from, commit).await } else { Some(Vec::new()) };
            let extra = self.rules(project_id).await.map(|r| r.person_paths);
            let touched: Option<Vec<String>> = files.zip(extra).map(|(files, extra)| files.into_iter().filter(|f| self.d.rounds.is_person_place(f, &extra)).collect());
            if touched.as_ref().is_none_or(|t| !t.is_empty()) {
                let what = match touched {
                    None => "non so dire cosa è cambiato dopo il tuo ok".to_string(),
                    Some(files) => format!("dopo il tuo ok ha cambiato {}", files[..files.len().min(3)].join(", ")),
                };
                if self.d.board.set_land_intent(task_id, None, false).await.is_ok() {
                    let _ = self.ask(project_id, task_id, format!("L'agente {what}: guardalo e riapprova.")).await;
                }
                return Some(Returned::Person);
            }
        }
        self.enter_ci_phase(project_id, task_id, &LandOptions::default()).await.then_some(Returned::Ci)
    }

    /// Warns who is about to read "already on main" when main does not have the
    /// commit the delivery named. A denial with no commit is trusted on its words
    /// alone; a claim that resolves true still wins.
    async fn note_false_main_claim(&self, project_id: &str, task_id: &str) -> Option<()> {
        let claims = &self.d.claims;
        let Card { task, comments } = self.card(project_id, task_id).await?;
        let commit = task.filled("deliveryCommit")?;
        let repo = self.integration_repo(task_id).await.filter(|r| !r.is_empty())?;
        let words = claims.words(&comments);
        let false_shas = if claims.claimed_shas(&words).is_empty() {
            claims.denies_the_land(&words).then(Vec::new)?
        } else {
            claims.false_claims(&repo, &words).await.filter(|shas| !shas.is_empty())?
        };
        let (commits, files) = claims.since_main(&repo, commit).await.filter(|(commits, _)| *commits != 0)?;
        self.note(task_id, claims.note(&false_shas, commits, files)).await.ok()
    }

    /// After a delivery enters review: a card already decided goes back to the
    /// phase, any other is offered to the automatic land.
    pub async fn after_delivery(&self, project_id: &str, task_id: &str) -> Got<()> {
        self.note_false_main_claim(project_id, task_id).await;
        match self.return_to_ci_phase(project_id, task_id).await {
            Returned::Ci | Returned::Person => Ok(()),
            Returned::Auto | Returned::No => self.d.lands.try_auto_land(project_id, task_id).await,
        }
    }

    /// The `before` queue lives in memory and a restart drops it: every card in
    /// the `ci` stage that is in no queue goes back through the door a card
    /// returning to review uses. Returns how many were put back.
    pub async fn resume_ci_queue(&self) -> Got<usize> {
        let rows = self.d.db.read(|db| {
            let sql = "SELECT id, project_id FROM tasks WHERE archived = 0 AND status = 'review' AND stage = ? AND land_intent IS NOT NULL";
            db.prepare(sql)?.query_map([STAGE_CI], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<Result<Vec<_>, _>>()
        });
        let mut resumed = 0;
        for (id, project) in rows.await.unwrap_or_default() {
            if self.board_ci_mode(&project).await != CiMode::Before || self.pending(&project).contains(&id) {
                continue;
            }
            let Some(t) = self.task(&project, &id).await else { continue };
            if t.filled("deliveryCommit").is_none() || t.asks_a_person() || self.d.lands.turn_is_live(&t).await {
                continue;
            }
            // A red goes back to its agent; a missing or running verdict is measured by the queue.
            if t.text("checksState") == Some("fail") && self.bounce_red(&project, &id).await? {
                resumed += 1;
                continue;
            }
            // A land that is open or waits on GitHub is already handled.
            if self.d.lands.land_status(&id).await.is_some_and(|l| l.phase != "settled" || l.outcome.as_deref() == Some("waiting")) {
                continue;
            }
            let how = match self.return_to_ci_phase(&project, &id).await {
                Returned::No | Returned::Person => continue,
                Returned::Auto => {
                    self.d.lands.try_auto_land(&project, &id).await?;
                    "auto"
                }
                Returned::Ci => "ci",
            };
            eprintln!("[ci-phase] {} era in fase CI prima del riavvio: ripresa ({how})", short(&id));
            resumed += 1;
        }
        Ok(resumed)
    }
}

/// The cards the phase takes: in review, with code of their own.
pub(super) fn has_own_code(task: &Task) -> bool {
    task.status() == "review" && task.filled("deliveryBranch").is_some() && task.filled("deliveryCommit").is_some()
}

/// The automatic land comes with its last look; a person's gesture does not.
pub(super) fn who_decided(options: &LandOptions) -> &'static str {
    if options.recheck {
        "auto"
    } else {
        "human"
    }
}

/// One slot per kind of news: a CI that stays unmeasured is retried at every
/// sweep and must not pile a row each time.
pub(super) async fn news(phase: &Phase, task_id: &str, text: &str) {
    // The words of the merge queue have a slot of their own.
    const QUEUE: &str = "La merge queue di GitHub"; // allow-italian: the opening of the note on the card
    let slot: &[&str] = if text.starts_with(QUEUE) { &[QUEUE] } else { &["CI non misurata", "CI rossa su", "CI verde su"] };
    let _ = phase.d.board.add_comment(NewComment::service(task_id, text).replacing(slot)).await;
}

struct BeforeHooks(Weak<Phase>);

#[async_trait]
impl QueueHooks for BeforeHooks {
    fn landed(&self) -> bool {
        false
    }
    fn collect_ms(&self) -> Option<u64> {
        self.0.upgrade()?.d.collect_ms
    }
    async fn measure(&self, project_id: &str, task_ids: &[String]) -> Got<Measure> {
        let phase = self.0.upgrade().ok_or("the CI phase is gone")?;
        phase.measure_cards(project_id, task_ids, MeasureOf::Delivery).await
    }
    async fn land(&self, project_id: &str, task_id: &str) -> Got<()> {
        if let Some(phase) = self.0.upgrade() {
            phase.land_measured(project_id, task_id).await;
        }
        Ok(())
    }
    async fn bounce(&self, project_id: &str, task_id: &str, why: &str) -> Got<()> {
        if let Some(phase) = self.0.upgrade() {
            phase.bounce_measured(project_id, task_id, why).await;
        }
        Ok(())
    }
    async fn give_up(&self, project_id: &str, task_id: &str, why: &str) {
        if let Some(phase) = self.0.upgrade() {
            phase.give_up(project_id, task_id, why).await;
        }
    }
    async fn still_wanted(&self, project_id: &str, task_id: &str) -> bool {
        match self.0.upgrade() {
            Some(phase) => phase.still_wanted(project_id, task_id).await,
            None => false,
        }
    }
    async fn note(&self, task_id: &str, text: &str) {
        if let Some(phase) = self.0.upgrade() {
            news(&phase, task_id, text).await;
        }
    }
    async fn solo(&self, project_id: &str, task_id: &str) -> bool {
        match self.0.upgrade() {
            Some(phase) => phase.solo(project_id, task_id).await,
            None => true,
        }
    }
    async fn dropped(&self, project_id: &str, task_id: &str) {
        if let Some(phase) = self.0.upgrade() {
            phase.dropped(project_id, task_id).await;
        }
    }
    async fn on_green(&self, task_id: &str) {
        if let Some(phase) = self.0.upgrade() {
            phase.on_green(task_id).await;
        }
    }
    /// Already merged through its pull request: the land closes it on that proof.
    async fn already_merged(&self, project_id: &str, task_id: &str) -> bool {
        let Some(phase) = self.0.upgrade().filter(|p| p.d.lands.offers().landed_by_pull_request) else { return false };
        let Some(commit) = phase.delivery_commit(project_id, task_id).await else { return false };
        let merged = phase.d.lands.landed_by_pull_request(task_id, &commit).await.unwrap_or(false);
        if merged {
            phase.remember(task_id, &commit);
        }
        merged
    }
    /// With the queue certainly on, its merge group is the measure. Only `on` counts.
    async fn via_merge_queue(&self, project_id: &str, task_id: &str) -> bool {
        let Some(phase) = self.0.upgrade().filter(|p| p.d.lands.offers().merge_queue_mode) else { return false };
        if phase.d.lands.merge_queue_mode(task_id).await.as_deref() != Ok("on") {
            return false;
        }
        let Some(commit) = phase.delivery_commit(project_id, task_id).await else { return false };
        phase.remember(task_id, &commit);
        true
    }
}
