//! The CI phase: accepted work is measured together with main, in batches, then
//! lands (`server/services/integration-queue.ts`).
//!
//! Per project, up to `max_batch` cards are merged on main in one commit and
//! measured once. Green lands them one after the other; red with one card sends
//! it back; red with more halves the batch until the card that breaks it is
//! alone; a conflict goes back and the others go on; unmeasured moves nothing.
//! The queue lives in memory: the cards carry the intent, the sweep asks again.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::Deserialize;
use tokio::sync::watch;

use crate::js_compat::utf16_prefix;
use crate::ports::{IntegrationBoard, PortError};

pub const DEFAULT_MAX_BATCH: usize = 6;
pub const DEFAULT_COLLECT_MS: u64 = 60_000;
const MAX_SILENT: u32 = 2;
const MAX_FAULTED: u32 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IntegrationVerdict {
    Pass,
    Fail,
    Unmeasured,
    Empty,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationConflict {
    pub task_id: String,
    pub why: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct IntegrationMeasure {
    /// The cards inside the measured commit, in the order they were merged.
    pub measured: Vec<String>,
    /// Cards that could not be merged on main and the cards before them.
    pub conflicts: Vec<IntegrationConflict>,
    pub verdict: IntegrationVerdict,
    pub commit: Option<String>,
    /// What failed, or why nothing was measured.
    pub why: Option<String>,
    /// The measure could not happen because of the board's own machinery.
    pub fault: Option<String>,
}

/// Who broke a red batch, each with its own reason when there is one.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct Guilty {
    pub guilty: Vec<String>,
    pub why: HashMap<String, String>,
}

#[derive(Default)]
struct State {
    /// Per project: cards waiting, in arrival order.
    waiting: HashMap<String, Vec<String>>,
    /// Per project: cards inside the batch being measured.
    measuring: HashMap<String, Vec<String>>,
    /// The largest batch a card may be measured in: halved at every red it was part of.
    limit: HashMap<String, usize>,
    /// Closed when the project's run ends.
    running: HashMap<String, watch::Receiver<()>>,
    /// Rounds in a row a card came back unmeasured.
    silent: HashMap<String, u32>,
    /// Rounds in a row a landed card met a fault of the board's own.
    faulted: HashMap<String, u32>,
}

struct Inner<B> {
    board: B,
    max_batch: usize,
    collect: Duration,
    state: Mutex<State>,
}

pub struct IntegrationQueue<B>(Arc<Inner<B>>);

impl<B> Clone for IntegrationQueue<B> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

fn short(id: &str) -> String {
    utf16_prefix(id, 8)
}

/// `String(error)` of an `Error`.
fn thrown(error: &str) -> String {
    format!("Error: {error}")
}

impl<B: IntegrationBoard> IntegrationQueue<B> {
    /// `collect_ms`: how long an idle queue waits for more cards before it measures.
    pub fn new(board: B, max_batch: Option<usize>, collect_ms: Option<u64>) -> Self {
        Self(Arc::new(Inner {
            board,
            max_batch: max_batch.unwrap_or(DEFAULT_MAX_BATCH).max(1),
            collect: Duration::from_millis(collect_ms.unwrap_or(DEFAULT_COLLECT_MS)),
            state: Mutex::default(),
        }))
    }

    pub fn board(&self) -> &B {
        &self.0.board
    }

    /// Put the card in its project's queue, unless it is there, and start the
    /// queue if idle. Needs a tokio runtime.
    pub fn request(&self, project_id: &str, task_id: &str) {
        let mut state = self.0.state();
        let has = |cards: Option<&Vec<String>>| cards.is_some_and(|c| c.iter().any(|id| id == task_id));
        if has(state.waiting.get(project_id)) || has(state.measuring.get(project_id)) {
            return;
        }
        state.waiting.entry(project_id.to_string()).or_default().push(task_id.to_string());
        if state.running.contains_key(project_id) {
            return;
        }
        let (running, ended) = watch::channel(());
        state.running.insert(project_id.to_string(), ended);
        let run = Run { inner: self.0.clone(), project_id: project_id.to_string(), stopped: false, _running: running };
        // A closing runtime drops the run here, and its end takes the state.
        drop(state);
        tokio::spawn(run.go());
    }

    /// Cards queued or being measured on `project_id`.
    pub fn pending(&self, project_id: &str) -> Vec<String> {
        let state = self.0.state();
        [&state.measuring, &state.waiting].into_iter().filter_map(|m| m.get(project_id)).flatten().cloned().collect()
    }

    /// Ends when the project's queue has stopped.
    pub async fn idle(&self, project_id: &str) {
        loop {
            let ended = self.0.state().running.get(project_id).cloned();
            let Some(mut ended) = ended else { return };
            // Nothing is ever sent: this ends when the run drops its side.
            while ended.changed().await.is_ok() {}
        }
    }
}

/// One run of a project's queue. Dropped on every way out, a panic included.
struct Run<B: IntegrationBoard> {
    inner: Arc<Inner<B>>,
    project_id: String,
    stopped: bool,
    _running: watch::Sender<()>,
}

impl<B: IntegrationBoard> Drop for Run<B> {
    fn drop(&mut self) {
        if self.stopped {
            return;
        }
        let mut state = self.inner.state();
        state.running.remove(&self.project_id);
        state.measuring.remove(&self.project_id);
    }
}

impl<B: IntegrationBoard> Run<B> {
    /// Stops unless a card arrived meanwhile: a request sees either a run that
    /// will still look at the lane, or none and starts its own.
    fn stop(&mut self) -> bool {
        let mut state = self.inner.state();
        if state.waiting.get(&self.project_id).is_some_and(|lane| !lane.is_empty()) {
            return false;
        }
        state.waiting.remove(&self.project_id);
        state.running.remove(&self.project_id);
        self.stopped = true;
        true
    }

    async fn go(mut self) {
        tokio::time::sleep(self.inner.collect).await;
        loop {
            let done = match self.inner.take_batch(&self.project_id) {
                Ok(batch) if batch.is_empty() => {
                    if self.stop() {
                        return;
                    }
                    Ok(())
                }
                Ok(batch) => self.inner.round(&self.project_id, batch).await,
                Err(error) => Err(error),
            };
            if let Err(error) = done {
                self.inner.board.crashed(&self.project_id, &error);
                return;
            }
        }
    }
}

impl<B: IntegrationBoard> Inner<B> {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn lane_at(&self, project: &str, i: usize) -> Option<String> {
        self.state().waiting.get(project)?.get(i).cloned()
    }

    /// Requests only append and one run at a time removes, so an index stays good
    /// while the board is asked with the lock released.
    fn leave_lane(&self, project: &str, i: usize) {
        if let Some(lane) = self.state().waiting.get_mut(project).filter(|lane| i < lane.len()) {
            lane.remove(i);
        }
    }

    /// The first card's limit decides the size, so a bisected half is measured on its own.
    fn take_batch(&self, project: &str) -> Result<Vec<String>, PortError> {
        let waiting = self.state().waiting.get(project).map_or(0, Vec::len);
        for i in (0..waiting).rev() {
            let Some(id) = self.lane_at(project, i) else { continue };
            if self.board.still_wanted(project, &id)? {
                continue;
            }
            self.leave_lane(project, i);
            self.board.log(&format!("[integration] {} tolta dalla fila: non è più attesa", short(&id))); // allow-italian: the log line of the board
            self.board.dropped(project, &id);
        }
        let Some(first) = self.lane_at(project, 0) else { return Ok(Vec::new()) };
        if self.board.solo(project, &first)? {
            self.leave_lane(project, 0);
            return Ok(vec![first]);
        }
        let size = self.limit_of(&first).min(self.max_batch);
        // The cards with a proven bar are batched past the unproven ones, which wait their own round.
        let mut batch = Vec::new();
        let mut i = 0;
        while batch.len() < size {
            let Some(id) = self.lane_at(project, i) else { break };
            if self.board.solo(project, &id)? {
                i += 1;
                continue;
            }
            self.leave_lane(project, i);
            batch.push(id);
        }
        Ok(batch)
    }

    fn limit_of(&self, id: &str) -> usize {
        self.state().limit.get(id).copied().unwrap_or(self.max_batch)
    }

    fn clear_limit(&self, id: &str) {
        self.state().limit.remove(id);
    }

    async fn land(&self, project: &str, id: &str) {
        if let Err(error) = self.board.land(project, id).await {
            self.board.log(&format!("[integration] land fallito per {id}: {}", thrown(&error))); // allow-italian: the log line of the board
        }
    }

    async fn bounce(&self, project: &str, id: &str, why: &str) {
        if let Err(error) = self.board.bounce(project, id, why).await {
            self.board.log(&format!("[integration] rimando fallito per {id}: {}", thrown(&error))); // allow-italian: the log line of the board
        }
    }

    async fn round(&self, project: &str, mut batch: Vec<String>) -> Result<(), PortError> {
        let board = &self.board;
        // Cards already merged, or behind a certain merge queue, land at once: nothing to measure here.
        if !board.landed() {
            let mut merged = Vec::new();
            for id in &batch {
                if board.already_merged(project, id).await.unwrap_or(false) {
                    merged.push(id.clone());
                }
            }
            self.land_now(project, &mut batch, merged, false).await?;
            if batch.is_empty() {
                return Ok(());
            }
            let mut direct = Vec::new();
            for id in &batch {
                if board.via_merge_queue(project, id).await.unwrap_or(false) {
                    direct.push(id.clone());
                }
            }
            self.land_now(project, &mut batch, direct, true).await?;
            if batch.is_empty() {
                return Ok(());
            }
        }
        self.state().measuring.insert(project.to_string(), batch.clone());
        let measured = board.measure(project, &batch).await;
        self.state().measuring.remove(project);
        let out = measured.unwrap_or_else(|why| IntegrationMeasure {
            measured: Vec::new(),
            conflicts: Vec::new(),
            verdict: IntegrationVerdict::Unmeasured,
            commit: None,
            why: Some(why),
            fault: None,
        });
        if out.verdict != IntegrationVerdict::Unmeasured {
            let mut state = self.state();
            for id in &batch {
                state.silent.remove(id);
                state.faulted.remove(id);
            }
        }
        for conflict in &out.conflicts {
            let id = &conflict.task_id;
            if !board.still_wanted(project, id)? {
                continue;
            }
            board.log(&format!("[integration] {} in conflitto: torna all'agente", short(id))); // allow-italian: the log line of the board
            self.clear_limit(id);
            self.bounce(project, id, &conflict.why).await;
        }
        let commit = out.commit.as_deref().filter(|c| !c.is_empty());
        let sha = commit.map_or_else(|| "il commit di integrazione".to_string(), |c| format!("`{}`", short(c))); // allow-italian: words of the card's note
        match out.verdict {
            IntegrationVerdict::Pass => self.green(project, &out, &sha).await,
            IntegrationVerdict::Fail => self.red(project, &out, &sha).await,
            IntegrationVerdict::Unmeasured => self.unmeasured(project, &batch, &out, commit.map(|_| sha.as_str())),
            IntegrationVerdict::Empty => Ok(()),
        }
    }

    async fn land_now(&self, project: &str, batch: &mut Vec<String>, cards: Vec<String>, by_queue: bool) -> Result<(), PortError> {
        batch.retain(|id| !cards.contains(id));
        for id in cards {
            self.clear_limit(&id);
            if !self.board.still_wanted(project, &id)? {
                continue;
            }
            if by_queue {
                self.board.note(&id, "La merge queue di GitHub è accesa su main: salto la misura di integrazione e la card va in PR e coda, dove il gruppo di merge rifà la suite su main più questa card."); // allow-italian: the note on the card
            }
            self.land(project, &id).await;
        }
        Ok(())
    }

    async fn green(&self, project: &str, out: &IntegrationMeasure, sha: &str) -> Result<(), PortError> {
        let n = out.measured.len();
        for id in &out.measured {
            self.clear_limit(id);
            if !self.board.still_wanted(project, id)? {
                continue;
            }
            self.board.on_green(id);
            let text = if self.board.landed() {
                let whose = if n == 1 { "il lavoro di questa card".to_string() } else { format!("il lavoro di queste {n} card") }; // allow-italian: the note on the card
                format!("CI verde su {sha}: main con {whose}, misurata dopo l'atterraggio.") // allow-italian: the note on the card
            } else {
                let whose = if n == 1 { "questa card".to_string() } else { format!("queste {n} card") }; // allow-italian: the note on the card
                format!("CI verde su {sha}: main più {whose}, misurati insieme. Atterra adesso.") // allow-italian: the note on the card
            };
            self.board.note(id, &text);
            self.land(project, id).await;
        }
        Ok(())
    }

    async fn red(&self, project: &str, out: &IntegrationMeasure, sha: &str) -> Result<(), PortError> {
        let why = out.why.clone().unwrap_or_else(|| format!("la CI di {sha} è rossa")); // allow-italian: the reason the agent reads
        if let [id] = out.measured.as_slice() {
            self.clear_limit(id);
            if self.board.still_wanted(project, id)? {
                self.bounce(project, id, &why).await;
            }
            return Ok(());
        }
        if self.board.landed() {
            return self.red_on_main(project, &out.measured, &why, sha).await;
        }
        // Halve: the two halves go back to the front, the first measured next.
        let n = out.measured.len();
        {
            let mut state = self.state();
            for id in &out.measured {
                let limit = state.limit.get(id).copied().unwrap_or(self.max_batch).min(n.div_ceil(2));
                state.limit.insert(id.clone(), limit);
            }
        }
        for id in &out.measured {
            self.board.note(id, &format!("CI rossa su {sha} con {n} card insieme: la divido in due per trovare quella che la rompe.")); // allow-italian: the note on the card
        }
        self.state().waiting.entry(project.to_string()).or_default().splice(0..0, out.measured.iter().cloned());
        Ok(())
    }

    /// The cards are on main already: only who broke it goes back, or everyone when nobody can tell.
    async fn red_on_main(&self, project: &str, measured: &[String], why: &str, sha: &str) -> Result<(), PortError> {
        let found = match self.board.bisect(project, measured, why).await {
            Ok(found) => found,
            Err(error) => {
                self.board.log(&format!("[integration] bisect fallito: {}", thrown(&error))); // allow-italian: the log line of the board
                None
            }
        };
        let found = found.filter(|f| !f.guilty.is_empty() && f.guilty.iter().all(|id| measured.contains(id)));
        let culprits = found.as_ref().map(|f| {
            let mut seen: Vec<&String> = Vec::new();
            for id in &f.guilty {
                if !seen.contains(&id) {
                    seen.push(id);
                }
            }
            seen.iter().map(|id| short(id)).collect::<Vec<_>>().join(", ")
        });
        for id in measured {
            self.clear_limit(id);
            if !self.board.still_wanted(project, id)? {
                continue;
            }
            match (&found, &culprits) {
                (Some(found), _) if found.guilty.contains(id) => {
                    self.bounce(project, id, found.why.get(id).map_or(why, String::as_str)).await;
                }
                (Some(_), Some(culprits)) => {
                    self.board.note(id, &format!("CI rossa su {sha}: l'ha rotta un'altra card del lotto ({culprits}), non questa. Resta atterrata.")); // allow-italian: the note on the card
                    self.land(project, id).await;
                }
                _ => {
                    let others: Vec<String> = measured.iter().filter(|x| *x != id).map(|x| short(x)).collect();
                    let whose = if others.len() == 1 { "un'altra card".to_string() } else { format!("altre {} card", others.len()) }; // allow-italian: the reason the agent reads
                    let with = if others.is_empty() {
                        String::new()
                    } else {
                        format!("\n\nÈ atterrata insieme a {whose} ({}): il rosso può essere di una di loro. Guarda se il test che fallisce tocca il tuo lavoro; se è chiaramente di un'altra, scrivilo con human_ask invece di cambiare codice che non è tuo.", others.join(", ")) // allow-italian: the reason the agent reads
                    };
                    self.bounce(project, id, &format!("{why}{with}")).await;
                }
            }
        }
        Ok(())
    }

    fn unmeasured(&self, project: &str, batch: &[String], out: &IntegrationMeasure, sha: Option<&str>) -> Result<(), PortError> {
        let landed = self.board.landed();
        let count = |counts: &mut HashMap<String, u32>, id: &str| {
            let n = counts.entry(id.to_string()).or_default();
            *n += 1;
            *n
        };
        for id in if out.measured.is_empty() { batch } else { &out.measured } {
            if let Some(fault) = out.fault.as_deref().filter(|f| landed && !f.is_empty()) {
                // The work is on main and the fault is ours: the card stays where it is, with the reason on it.
                let n = {
                    let mut state = self.state();
                    state.silent.remove(id);
                    count(&mut state.faulted, id)
                };
                if n >= MAX_FAULTED && self.board.abandons() {
                    self.state().faulted.remove(id);
                    self.board.log(&format!("[integration] {} not measured {n} rounds in a row for a board fault, mark closed: {fault}", short(id)));
                    self.board.abandon(project, id, fault)?;
                    continue;
                }
                self.board.note(id, &format!("CI non misurata: {fault}. Il lavoro è già su main e la card resta chiusa; la misura non è partita per un guasto della board, non per colpa del codice.")); // allow-italian: the note on the card
                continue;
            }
            let n = count(&mut self.state().silent, id);
            let why = out.why.as_deref().unwrap_or("nessun esito"); // allow-italian: the note on the card
            if n >= MAX_SILENT {
                if let Some(done) = self.board.give_up(project, id, &format!("la CI non ha dato un esito {n} volte di fila ({why})")) { // allow-italian: the reason the person reads
                    self.state().silent.remove(id);
                    done?;
                    continue;
                }
            }
            let on = sha.map(|sha| format!(" su {sha}")).unwrap_or_default(); // allow-italian: the note on the card
            let next = if landed { "Riprovo" } else { "Resta nella fase CI e riprovo" }; // allow-italian: the note on the card
            self.board.note(id, &format!("CI non misurata{on}: {why}. {next} alla prossima spazzata.")); // allow-italian: the note on the card
        }
        Ok(())
    }
}
