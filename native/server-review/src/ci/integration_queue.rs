//! `server/services/integration-queue.ts`: accepted work is measured together
//! with main, in batches, then lands.
//!
//! One lane per project. A batch goes onto one integration commit and is
//! measured once: green lands every card, a red batch is halved until the card
//! that breaks it is alone, a conflict goes back to its agent, and an unmeasured
//! batch moves nothing. The lanes live in memory: the cards carry the intent, and
//! the sweep puts back what a restart dropped.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use async_trait::async_trait;
use tokio::runtime::Handle;
use tokio::sync::watch;

use super::js;
use crate::ports::ci::{Got, IntegrationQueue, Measure, QueueHooks};

pub const DEFAULT_MAX_BATCH: usize = 6;
/// How long an idle queue waits for more cards: approvals come in bursts.
pub const DEFAULT_COLLECT_MS: u64 = 60_000;
/// Rounds in a row without a verdict before a person decides.
const MAX_SILENT: u32 = 2;
/// Rounds in a row a landed card is not measured for a fault of the board's own.
const MAX_FAULTED: u32 = 3;

#[derive(Default)]
struct State {
    /// Per project: cards waiting, in arrival order, each one once.
    waiting: HashMap<String, Vec<String>>,
    /// Per project: cards inside the batch being measured.
    measuring: HashMap<String, Vec<String>>,
    /// Per project: closed when its round of batches ends.
    running: HashMap<String, watch::Receiver<()>>,
    /// The largest batch a card may be measured in: halved at every red.
    limit: HashMap<String, usize>,
    silent: HashMap<String, u32>,
    faulted: HashMap<String, u32>,
}

struct Inner {
    hooks: Arc<dyn QueueHooks>,
    landed: bool,
    collect: Duration,
    state: Mutex<State>,
}

struct Queue(Arc<Inner>);

/// `createIntegrationQueue`. Fits `MakeQueue` of the CI phase.
pub fn create_integration_queue(hooks: Arc<dyn QueueHooks>) -> Arc<dyn IntegrationQueue> {
    let landed = hooks.landed();
    let collect = Duration::from_millis(hooks.collect_ms().unwrap_or(DEFAULT_COLLECT_MS));
    Arc::new(Queue(Arc::new(Inner { hooks, landed, collect, state: Mutex::default() })))
}

#[async_trait]
impl IntegrationQueue for Queue {
    fn request(&self, project_id: &str, task_id: &str) {
        let project = project_id.to_string();
        let over = {
            let mut state = self.0.lock();
            if state.measuring.get(project_id).is_some_and(|m| m.iter().any(|id| id == task_id)) {
                return;
            }
            let lane = state.waiting.entry(project.clone()).or_default();
            if !lane.iter().any(|id| id == task_id) {
                lane.push(task_id.to_string());
            }
            if state.running.contains_key(project_id) {
                return;
            }
            let (over, ended) = watch::channel(());
            state.running.insert(project.clone(), ended);
            over
        };
        // Built outside the lock: dropping it takes the lock.
        let run = Run { queue: self.0.clone(), project, ended: false, _over: over };
        match Handle::try_current() {
            Ok(runtime) => drop(runtime.spawn(run.work())),
            Err(e) => eprintln!("[integration] {} waits in the queue, not started: {e}", js::cut(task_id, 8)),
        }
    }

    fn pending(&self, project_id: &str) -> Vec<String> {
        let state = self.0.lock();
        [&state.measuring, &state.waiting].into_iter().filter_map(|lanes| lanes.get(project_id)).flatten().cloned().collect()
    }

    async fn idle(&self, project_id: &str) {
        loop {
            let running = self.0.lock().running.get(project_id).cloned();
            let Some(mut ended) = running else { return };
            // Nothing is ever sent: this returns when the run drops its end.
            let _ = ended.changed().await;
        }
    }
}

/// The one run of a project. However it ends, the project is free again.
struct Run {
    queue: Arc<Inner>,
    project: String,
    /// The run already gave its place back; another one may hold it now.
    ended: bool,
    _over: watch::Sender<()>,
}

impl Drop for Run {
    fn drop(&mut self) {
        if !self.ended {
            let mut state = self.queue.lock();
            state.measuring.remove(&self.project);
            state.running.remove(&self.project);
        }
    }
}

impl Run {
    async fn work(mut self) {
        tokio::time::sleep(self.queue.collect).await;
        loop {
            let batch = self.queue.take_batch(&self.project).await;
            if batch.is_empty() {
                if self.leave_when_empty() {
                    return;
                }
                continue;
            }
            if let Err(e) = self.queue.round(&self.project, batch).await {
                eprintln!("[integration] round of {} stopped: {e}", self.project);
                return;
            }
        }
    }

    /// Checks the lane and frees the project in one step: a card asked in
    /// between is either seen here or starts a run of its own.
    fn leave_when_empty(&mut self) -> bool {
        let mut state = self.queue.lock();
        if state.waiting.get(&self.project).is_some_and(|lane| !lane.is_empty()) {
            return false;
        }
        state.running.remove(&self.project);
        drop(state);
        self.ended = true;
        true
    }
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn unlimit(&self, task_id: &str) {
        self.lock().limit.remove(task_id);
    }

    /// Takes these cards out of the lane.
    fn leave_lane(&self, project_id: &str, gone: &[String]) {
        if let Some(lane) = self.lock().waiting.get_mut(project_id) {
            lane.retain(|id| !gone.contains(id));
        }
    }

    async fn wanted(&self, project_id: &str, task_id: &str) -> bool {
        self.hooks.still_wanted(project_id, task_id).await
    }

    async fn land(&self, project_id: &str, task_id: &str) {
        if let Err(e) = self.hooks.land(project_id, task_id).await {
            eprintln!("[integration] land fallito per {task_id}: {e}");
        }
    }

    async fn bounce(&self, project_id: &str, task_id: &str, why: &str) {
        if let Err(e) = self.hooks.bounce(project_id, task_id, why).await {
            eprintln!("[integration] rimando fallito per {task_id}: {e}");
        }
    }

    /// The next batch. The first card's limit decides the size, so a bisected
    /// half is measured on its own.
    ///
    /// The hooks are async here and sync in Bun: only the cards that were in the
    /// lane at the start are looked at, later ones wait for the next batch.
    async fn take_batch(&self, project_id: &str) -> Vec<String> {
        let mut lane = self.lock().waiting.get(project_id).cloned().unwrap_or_default();
        for i in (0..lane.len()).rev() {
            if self.wanted(project_id, &lane[i]).await {
                continue;
            }
            let id = lane.remove(i);
            self.leave_lane(project_id, std::slice::from_ref(&id));
            eprintln!("[integration] {} tolta dalla fila: non è più attesa", js::cut(&id, 8));
            self.hooks.dropped(project_id, &id).await;
        }
        let Some(first) = lane.first() else { return Vec::new() };
        let mut batch = vec![first.clone()];
        if !self.hooks.solo(project_id, first).await {
            let size = self.lock().limit.get(first).map_or(DEFAULT_MAX_BATCH, |limit| DEFAULT_MAX_BATCH.min(*limit));
            // The cards with a proven bar go past the unproven ones, which wait their own round.
            for id in &lane[1..] {
                if batch.len() >= size {
                    break;
                }
                if !self.hooks.solo(project_id, id).await {
                    batch.push(id.clone());
                }
            }
        }
        self.leave_lane(project_id, &batch);
        batch
    }

    /// Lands without a measure the cards that need none; returns the others.
    async fn land_unmeasured(&self, project_id: &str, batch: Vec<String>) -> Vec<String> {
        let mut merged = Vec::new();
        for id in &batch {
            if self.hooks.already_merged(project_id, id).await {
                merged.push(id.clone());
            }
        }
        for id in &merged {
            self.unlimit(id);
            if self.wanted(project_id, id).await {
                self.land(project_id, id).await;
            }
        }
        let batch: Vec<String> = batch.into_iter().filter(|id| !merged.contains(id)).collect();
        // Behind a certain merge queue, its merge group is the measure.
        let mut direct = Vec::new();
        for id in &batch {
            if self.hooks.via_merge_queue(project_id, id).await {
                direct.push(id.clone());
            }
        }
        for id in &direct {
            self.unlimit(id);
            if self.wanted(project_id, id).await {
                let words = "La merge queue di GitHub è accesa su main: salto la misura di integrazione e la card va in PR e coda, dove il gruppo di merge rifà la suite su main più questa card.";
                self.hooks.note(id, words).await;
                self.land(project_id, id).await;
            }
        }
        batch.into_iter().filter(|id| !direct.contains(id)).collect()
    }

    /// `Err` ends the run: the cards still waiting stay in the lane.
    async fn round(&self, project_id: &str, mut batch: Vec<String>) -> Got<()> {
        if !self.landed {
            batch = self.land_unmeasured(project_id, batch).await;
            if batch.is_empty() {
                return Ok(());
            }
        }
        self.lock().measuring.insert(project_id.to_string(), batch.clone());
        let measured = self.hooks.measure(project_id, &batch).await;
        self.lock().measuring.remove(project_id);
        let out = measured.unwrap_or_else(|why| Measure { verdict: "unmeasured".into(), why: Some(why), ..Measure::default() });
        if out.verdict != "unmeasured" {
            let mut state = self.lock();
            for id in &batch {
                state.silent.remove(id);
                state.faulted.remove(id);
            }
        }
        for c in &out.conflicts {
            if !self.wanted(project_id, &c.task_id).await {
                continue;
            }
            eprintln!("[integration] {} in conflitto: torna all'agente", js::cut(&c.task_id, 8));
            self.unlimit(&c.task_id);
            self.bounce(project_id, &c.task_id, &c.why).await;
        }
        let commit = out.commit.as_deref().filter(|c| !c.is_empty()).map(|c| format!("`{}`", js::cut(c, 8)));
        match out.verdict.as_str() {
            "pass" => self.passed(project_id, &out, &named(commit)).await,
            "fail" => self.failed(project_id, &out, &named(commit)).await,
            "unmeasured" => return self.unmeasured(project_id, &out, commit, &batch).await,
            _ => {}
        }
        Ok(())
    }

    async fn passed(&self, project_id: &str, out: &Measure, sha: &str) {
        let count = out.measured.len();
        for id in &out.measured {
            self.unlimit(id);
            if !self.wanted(project_id, id).await {
                continue;
            }
            self.hooks.on_green(id).await;
            let words = if self.landed {
                let work = if count == 1 { "il lavoro di questa card".to_string() } else { format!("il lavoro di queste {count} card") };
                format!("CI verde su {sha}: main con {work}, misurata dopo l'atterraggio.")
            } else {
                let cards = if count == 1 { "questa card".to_string() } else { format!("queste {count} card") };
                format!("CI verde su {sha}: main più {cards}, misurati insieme. Atterra adesso.")
            };
            self.hooks.note(id, &words).await;
            self.land(project_id, id).await;
        }
    }

    async fn failed(&self, project_id: &str, out: &Measure, sha: &str) {
        let cards = &out.measured;
        let why = out.why.clone().unwrap_or_else(|| format!("la CI di {sha} è rossa"));
        if let [id] = cards.as_slice() {
            self.unlimit(id);
            if self.wanted(project_id, id).await {
                self.bounce(project_id, id, &why).await;
            }
            return;
        }
        if self.landed {
            return self.failed_on_main(project_id, cards, sha, &why).await;
        }
        // Halve: the two halves go back to the front, the first measured next.
        let half = cards.len().div_ceil(2);
        {
            let mut state = self.lock();
            for id in cards {
                let limit = state.limit.get(id).map_or(DEFAULT_MAX_BATCH, |limit| *limit).min(half);
                state.limit.insert(id.clone(), limit);
            }
        }
        for id in cards {
            let words = format!("CI rossa su {sha} con {} card insieme: la divido in due per trovare quella che la rompe.", cards.len());
            self.hooks.note(id, &words).await;
        }
        let mut state = self.lock();
        let lane = state.waiting.entry(project_id.to_string()).or_default();
        // One of these may have been asked again since its measure ended.
        lane.retain(|id| !cards.contains(id));
        lane.splice(0..0, cards.iter().cloned());
    }

    /// A red batch already on main: halving would measure the same commit again.
    async fn failed_on_main(&self, project_id: &str, cards: &[String], sha: &str, why: &str) {
        let found = self.hooks.bisect(project_id, cards).await.filter(|f| !f.guilty.is_empty() && f.guilty.iter().all(|id| cards.contains(id)));
        if let Some(found) = found {
            let mut seen = HashSet::new();
            let guilty: Vec<&String> = found.guilty.iter().filter(|id| seen.insert(id.as_str())).collect();
            let culprits = shorts(guilty.iter().copied());
            for id in cards {
                self.unlimit(id);
                if !self.wanted(project_id, id).await {
                    continue;
                }
                if guilty.contains(&id) {
                    self.bounce(project_id, id, found.why.get(id).map_or(why, String::as_str)).await;
                    continue;
                }
                self.hooks.note(id, &format!("CI rossa su {sha}: l'ha rotta un'altra card del lotto ({culprits}), non questa. Resta atterrata.")).await;
                self.land(project_id, id).await;
            }
            return;
        }
        // No answer on who broke it: every card goes back, each reading who landed with it.
        for id in cards {
            self.unlimit(id);
            if !self.wanted(project_id, id).await {
                continue;
            }
            let others: Vec<&String> = cards.iter().filter(|other| *other != id).collect();
            let company = match others.len() {
                0 => String::new(),
                n => format!(
                    "\n\nÈ atterrata insieme a {} ({}): il rosso può essere di una di loro. Guarda se il test che fallisce tocca il tuo lavoro; se è chiaramente di un'altra, scrivilo con human_ask invece di cambiare codice che non è tuo.",
                    if n == 1 { "un'altra card".to_string() } else { format!("altre {n} card") },
                    shorts(others.iter().copied())
                ),
            };
            self.bounce(project_id, id, &format!("{why}{company}")).await;
        }
    }

    async fn unmeasured(&self, project_id: &str, out: &Measure, commit: Option<String>, batch: &[String]) -> Got<()> {
        let fault = out.fault.as_deref().filter(|f| !f.is_empty() && self.landed);
        let why = out.why.as_deref().unwrap_or("nessun esito");
        let place = commit.map(|c| format!(" su {c}")).unwrap_or_default();
        let cards: &[String] = if out.measured.is_empty() { batch } else { &out.measured };
        for id in cards {
            if let Some(fault) = fault {
                // The work is on main and the fault is ours: the card stays where it is, with the reason on it.
                let rounds = {
                    let mut state = self.lock();
                    state.silent.remove(id);
                    count(&mut state.faulted, id)
                };
                if rounds >= MAX_FAULTED {
                    if let Some(closed) = self.hooks.abandon(project_id, id, fault).await {
                        self.lock().faulted.remove(id);
                        eprintln!("[integration] {} not measured {rounds} rounds in a row for a board fault, mark closed: {fault}", js::cut(id, 8));
                        closed?;
                        continue;
                    }
                }
                let words = format!("CI non misurata: {fault}. Il lavoro è già su main e la card resta chiusa; la misura non è partita per un guasto della board, non per colpa del codice.");
                self.hooks.note(id, &words).await;
                continue;
            }
            let rounds = count(&mut self.lock().silent, id);
            if rounds >= MAX_SILENT {
                self.lock().silent.remove(id);
                self.hooks.give_up(project_id, id, &format!("la CI non ha dato un esito {rounds} volte di fila ({why})")).await;
                continue;
            }
            let next = if self.landed { "Riprovo" } else { "Resta nella fase CI e riprovo" };
            self.hooks.note(id, &format!("CI non misurata{place}: {why}. {next} alla prossima spazzata.")).await;
        }
        Ok(())
    }
}

fn named(commit: Option<String>) -> String {
    commit.unwrap_or_else(|| "il commit di integrazione".into())
}

fn shorts<'a>(ids: impl Iterator<Item = &'a String>) -> String {
    ids.map(|id| js::cut(id, 8)).collect::<Vec<_>>().join(", ")
}

/// One more round in a row for this card.
fn count(rounds: &mut HashMap<String, u32>, task_id: &str) -> u32 {
    let n = rounds.entry(task_id.to_string()).or_default();
    *n += 1;
    *n
}
