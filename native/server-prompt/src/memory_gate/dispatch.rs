//! The dispatcher's memory inputs: `dispatch-memory-history`, `-inputs`,
//! `-reference`, `-queue`, `-start` and `memory-pressure` of `server/services`.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::ports::{MemoryQueuePorts, MemoryStartPorts, QueueCard};

use super::util::{descending, locale_compare, re, sort_js};

// ── History ─────────────────────────────────────────────────────────────

pub const DISPATCH_MEMORY_HISTORY_CADENCE_MS: f64 = 60_000.0;
pub const DISPATCH_MEMORY_HISTORY_WINDOW_MS: f64 = 2.0 * 60.0 * 60_000.0;
const MAX_POINTS: usize = 121;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoryPoint {
    pub at: f64,
    #[serde(rename = "freeGB")]
    pub free_gb: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub running: Option<f64>,
}

/// Bounded, process-local memory readings for the dispatch dashboard.
#[derive(Default)]
pub struct DispatchMemoryHistory {
    points: VecDeque<HistoryPoint>,
}

impl DispatchMemoryHistory {
    fn drop_older(&mut self, cutoff: f64) {
        while self.points.front().is_some_and(|p| p.at < cutoff) {
            self.points.pop_front();
        }
    }

    pub fn record(&mut self, at: f64, free_gb: f64, running: Option<f64>) -> bool {
        if !at.is_finite() || !free_gb.is_finite() || free_gb < 0.0 {
            return false;
        }
        if self.points.back().is_some_and(|last| at - last.at < DISPATCH_MEMORY_HISTORY_CADENCE_MS) {
            return false;
        }
        self.drop_older(at - DISPATCH_MEMORY_HISTORY_WINDOW_MS);
        self.points.push_back(HistoryPoint { at, free_gb, running });
        while self.points.len() > MAX_POINTS {
            self.points.pop_front();
        }
        true
    }

    pub fn read(&mut self, now: f64) -> Vec<HistoryPoint> {
        self.drop_older(now - DISPATCH_MEMORY_HISTORY_WINDOW_MS);
        self.points.iter().cloned().collect()
    }
}

// ── Inputs ──────────────────────────────────────────────────────────────

/// How a family of processes is named on the dashboard.
pub fn memory_consumer_label(name: &str) -> String {
    let normalized = crate::jsx::trim(name).to_lowercase();
    match normalized.as_str() {
        "claude" => "app Claude".into(),
        "claude-code" | "claude code" | "claude-cli" => "sessione Claude".into(), // allow-italian
        n if n.contains("jarvis") => "Jarvis".into(),
        _ => format!("app {}", crate::jsx::trim(name)),
    }
}

/// `memoryConsumers()` of `createDispatchMemoryInputs`: `(label, gb)`.
pub fn memory_consumers(owners: &[super::owners::MemoryFamily]) -> Vec<(String, f64)> {
    owners.iter().map(|f| (memory_consumer_label(&f.name), f.gb)).collect()
}

/// `isCliRuntime()`.
pub fn is_cli_runtime(runtime: &str) -> bool {
    runtime == "cli"
}

/// `pinMemoryForE2E`: the held memory the e2e server reports instead of the real one.
pub fn pinned_held_memory(topics_e2e: Option<&str>) -> Option<Value> {
    (topics_e2e == Some("1")).then(|| json!({ "measurable": false, "latestGB": null, "heldGB": null, "coveredMs": 0 }))
}

// ── Opaque references ───────────────────────────────────────────────────

const PREFIX: &str = "MQ_";

pub fn encode_memory_queue_ref(value: &str) -> String {
    let hex: String = value.bytes().map(|b| format!("{b:02X}")).collect();
    let groups: Vec<&str> = (0..hex.len()).step_by(4).map(|i| &hex[i..hex.len().min(i + 4)]).collect();
    format!("{PREFIX}{}", groups.join("_"))
}

/// A value without the prefix is a legacy id and comes back as it is.
pub fn decode_memory_queue_ref(value: &str) -> Option<String> {
    let Some(rest) = value.strip_prefix(PREFIX) else { return Some(value.to_string()) };
    let groups: Vec<&str> = rest.split('_').collect();
    if groups.iter().any(|g| !matches!(g.len(), 2 | 4) || !g.bytes().all(|b| b.is_ascii_digit() || (b'A'..=b'F').contains(&b))) {
        return None;
    }
    let hex = groups.concat();
    let bytes: Option<Vec<u8>> = (0..hex.len() / 2).map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()).collect();
    let text = String::from_utf8(bytes?).ok()?;
    // `TextDecoder` drops a leading byte order mark.
    Some(text.strip_prefix('\u{feff}').map(str::to_string).unwrap_or(text))
}

fn matches(pattern: &str, text: &str) -> bool {
    re(pattern).is_some_and(|p| p.is_match(text))
}

pub fn memory_queue_title(value: &str) -> String {
    if matches("(?i-u)[0-9a-f]{8,}|runtime|pavimento|prezza|nativo", value) { // allow-italian
        "Card attiva".into() // allow-italian
    } else {
        value.to_string()
    }
}

pub fn memory_queue_consumer_label(value: &str) -> String {
    if matches(r"(?i-u)[0-9a-f]{8,}|\b(?:pid|process(?:o)?|id)\b|runtime|pavimento|prezza|nativo", value) { // allow-italian
        "Applicazione".into() // allow-italian
    } else {
        value.to_string()
    }
}

// ── Queue ───────────────────────────────────────────────────────────────

/// `DispatchMemoryQueueSnapshot` of `shared/board.ts`.
pub fn memory_queue_snapshot(ports: &dyn MemoryQueuePorts) -> Result<Value, String> {
    let memory = ports.memory_reading();
    let held = ports.held_latest_gb();
    let price_of = |task: &QueueCard| ports.cost_gb(Some(task)).or_else(|_| ports.cost_gb(None));
    let active: Vec<(QueueCard, f64)> = (|| -> Result<_, String> {
        let ids = ports.active_task_ids()?;
        let cards = ports.queue_cards(&ids)?;
        let by_id: HashMap<&str, &QueueCard> = cards.iter().map(|c| (c.id.as_str(), c)).collect();
        ids.iter()
            .filter_map(|id| by_id.get(id.as_str()))
            .map(|card| Ok(((*card).clone(), price_of(card)?)))
            .collect()
    })()
    .unwrap_or_default();
    let waiting: Vec<QueueCard> = (|| -> Result<_, String> {
        let cards = ports.queue_cards(&ports.waiter_ids()?)?;
        let mut waiting = Vec::new();
        for card in cards {
            if card.queueable && ports.can_wait(&card)? {
                waiting.push(card);
            }
        }
        sort_js(&mut waiting, |a, b| descending(a.priority, b.priority).then_with(|| locale_compare(&a.created_at, &b.created_at)));
        Ok(waiting)
    })()
    .unwrap_or_default();
    let mut boards: Vec<String> = Vec::new();
    for card in &waiting {
        if !boards.contains(&card.project_id) {
            boards.push(card.project_id.clone());
        }
    }
    let waiting: Vec<&QueueCard> =
        ports.board_order(&boards)?.iter().flat_map(|board| waiting.iter().filter(move |c| &c.project_id == board)).collect();
    let total = active.len() + waiting.len();
    let mut queue = Vec::new();
    for (index, card) in waiting.iter().enumerate() {
        queue.push(json!({
            "taskId": encode_memory_queue_ref(&card.id),
            "boardId": encode_memory_queue_ref(&card.project_id),
            "reason": "waiting-memory",
            "position": active.len() + index + 1,
            "total": total,
            "costGB": price_of(card)?,
        }));
    }
    let mut consumers: Vec<(String, f64)> = ports
        .memory_consumers()
        .unwrap_or_default()
        .into_iter()
        .filter(|(label, gb)| !crate::jsx::trim(label).is_empty() && gb.is_finite() && *gb > 0.0)
        .collect();
    sort_js(&mut consumers, |a, b| descending(a.1, b.1));
    consumers.truncate(3);
    let history: Vec<Value> = ports
        .memory_history()
        .unwrap_or_default()
        .into_iter()
        .map(|p| {
            let mut point = json!({ "at": crate::jsx::iso_time(p.at as i64), "freeGB": p.free_gb });
            if let Some(running) = p.running {
                point["running"] = json!(running);
            }
            point
        })
        .collect();
    let free = memory.and_then(|m| m.0).or(held);
    let at = memory.and_then(|m| m.1).map(crate::jsx::iso_time);
    Ok(json!({
        "reading": { "freeGB": free, "at": at },
        "threshold": { "startGB": ports.start_gb()? },
        "queue": queue,
        "running": active.iter().map(|(card, weight)| json!({
            "taskId": encode_memory_queue_ref(&card.id), "title": memory_queue_title(&card.text), "weightGB": weight,
        })).collect::<Vec<_>>(),
        "consumers": consumers.iter().map(|(label, gb)| json!({ "label": memory_queue_consumer_label(label), "gb": gb })).collect::<Vec<_>>(),
        "history": history,
    }))
}

/// Keeps what each waiting card was last told and announces the ones that changed.
#[derive(Default)]
pub struct MemoryQueuePublisher {
    /// `(task id, dispatchQueue)`, in the order of the queue.
    cards: Vec<(String, Value)>,
    signature: String,
}

impl MemoryQueuePublisher {
    pub fn card_for(&self, task_id: &str) -> Option<&Value> {
        self.cards.iter().find(|c| c.0 == task_id).map(|c| &c.1)
    }

    /// The frame `broadcast` gets for one card: the task with its queue place.
    pub fn frame(&self, mut task: Value) -> Value {
        let state = task.get("id").and_then(Value::as_str).and_then(|id| self.card_for(id)).cloned().unwrap_or(Value::Null);
        if let Some(map) = task.as_object_mut() {
            map.insert("dispatchQueue".into(), state);
        }
        task
    }

    /// Takes a new snapshot and returns the ids of the cards to read and announce.
    pub fn notify(&mut self, snapshot: &Value) -> Vec<String> {
        let empty = Vec::new();
        let queue = snapshot["queue"].as_array().unwrap_or(&empty);
        let mut next: Vec<(String, Value)> = Vec::new();
        for item in queue {
            let reference = item["taskId"].as_str().unwrap_or("");
            let id = decode_memory_queue_ref(reference).unwrap_or_else(|| reference.to_string());
            let state = json!({ "reason": item["reason"], "position": item["position"], "total": item["total"], "costGB": item["costGB"] });
            match next.iter_mut().find(|c| c.0 == id) {
                Some(card) => card.1 = state,
                None => next.push((id, state)),
            }
        }
        let signature = crate::jsx::stringify(&Value::Array(
            queue
                .iter()
                .map(|i| json!({ "taskId": i["taskId"], "boardId": i["boardId"], "position": i["position"], "total": i["total"], "costGB": i["costGB"] }))
                .collect(),
        ));
        if signature == self.signature {
            return Vec::new();
        }
        let text = |cards: &[(String, Value)], id: &str| {
            cards.iter().find(|c| c.0 == id).map_or("null".to_string(), |c| crate::jsx::stringify(&c.1))
        };
        let mut seen = HashSet::new();
        let changed: Vec<String> = self
            .cards
            .iter()
            .chain(&next)
            .map(|c| c.0.clone())
            .filter(|id| seen.insert(id.clone()))
            .filter(|id| text(&self.cards, id) != text(&next, id))
            .collect();
        self.cards = next;
        self.signature = signature;
        changed
    }
}

// ── Start anyway ────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StartResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
}

impl StartResult {
    fn ok() -> Self {
        Self { ok: true, code: None }
    }
    fn refused(code: &'static str) -> Self {
        Self { ok: false, code: Some(code) }
    }
}

type Outcome = Result<StartResult, String>;
type Pending = Arc<(Mutex<Option<Outcome>>, Condvar)>;

#[derive(Default)]
struct StartState {
    owner: Option<String>,
    admitted: HashSet<String>,
    selected: HashMap<String, String>,
    pending: HashMap<String, Pending>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// One manual start at a time; a second request for the same card shares the first.
pub struct MemoryStartController<P: MemoryStartPorts> {
    pub ports: P,
    state: Mutex<StartState>,
}

/// Cleans up however the dispatch ends, a panic included, and wakes the waiters.
struct Running<'a, P: MemoryStartPorts> {
    controller: &'a MemoryStartController<P>,
    project_id: &'a str,
    task_id: &'a str,
    pending: Pending,
    outcome: Option<Outcome>,
}

impl<P: MemoryStartPorts> Drop for Running<'_, P> {
    fn drop(&mut self) {
        let outcome = self.outcome.take().unwrap_or_else(|| Err("dispatch stopped".into()));
        let in_flight = self.controller.ports.is_in_flight(self.task_id);
        {
            let mut state = lock(&self.controller.state);
            if state.selected.get(self.project_id).is_some_and(|t| t == self.task_id) {
                state.selected.remove(self.project_id);
            }
            if state.owner.as_deref() == Some(self.task_id) {
                state.owner = None;
            }
            if !in_flight {
                state.admitted.remove(self.task_id);
            }
            state.pending.remove(self.task_id);
        }
        self.controller.ports.notify_queue();
        *lock(&self.pending.0) = Some(outcome);
        self.pending.1.notify_all();
    }
}

impl<P: MemoryStartPorts> MemoryStartController<P> {
    pub fn new(ports: P) -> Self {
        Self { ports, state: Mutex::default() }
    }

    fn wait(pending: &Pending) -> Outcome {
        let mut slot = lock(&pending.0);
        loop {
            if let Some(outcome) = slot.clone() {
                return outcome;
            }
            slot = pending.1.wait(slot).unwrap_or_else(|e| e.into_inner());
        }
    }

    /// Blocks until the dispatch round is over.
    pub fn start_anyway(&self, project_id: &str, task_id: &str) -> Outcome {
        let pending = {
            let mut state = lock(&self.state);
            if let Some(pending) = state.pending.get(task_id).cloned() {
                drop(state);
                return Self::wait(&pending);
            }
            let Some(task) = self.ports.get_task(project_id, task_id).ok().flatten() else {
                return Ok(StartResult::refused("not_found"));
            };
            if self.ports.status(&task) == "in_progress" && self.ports.is_in_flight(task_id) {
                return Ok(if state.admitted.contains(task_id) { StartResult::ok() } else { StartResult::refused("not_memory_queued") });
            }
            if !self.ports.is_memory_waiter(&task) {
                return Ok(StartResult::refused("not_memory_queued"));
            }
            if self.ports.is_remote_task(&task) {
                return Ok(StartResult::refused("not_local_task"));
            }
            let other = state.owner.as_deref().is_some_and(|o| !o.is_empty() && o != task_id);
            if other || self.ports.local_memory_seat_taken() || self.ports.checks_running() > 0 {
                return Ok(StartResult::refused("memory_slot_busy"));
            }
            let pending: Pending = Arc::default();
            state.owner = Some(task_id.to_string());
            state.admitted.insert(task_id.to_string());
            state.selected.insert(project_id.to_string(), task_id.to_string());
            state.pending.insert(task_id.to_string(), pending.clone());
            pending
        };
        let mut running = Running { controller: self, project_id, task_id, pending, outcome: None };
        let outcome = self.ports.dispatch(project_id).and_then(|()| {
            let current = self.ports.get_task(project_id, task_id)?;
            let started = current.is_some_and(|t| self.ports.status(&t) == "in_progress") && self.ports.is_in_flight(task_id);
            if !started {
                lock(&self.state).admitted.remove(task_id);
            }
            Ok(if started { StartResult::ok() } else { StartResult::refused("start_rejected") })
        });
        running.outcome = Some(outcome.clone());
        drop(running);
        outcome
    }

    pub fn selected_task(&self, project_id: &str) -> Option<String> {
        lock(&self.state).selected.get(project_id).cloned()
    }

    pub fn has_pending(&self, task_id: &str) -> bool {
        lock(&self.state).pending.contains_key(task_id)
    }

    pub fn clear_admitted_when_idle(&self, task_id: &str) {
        let in_flight = self.ports.is_in_flight(task_id);
        let mut state = lock(&self.state);
        if !state.pending.contains_key(task_id) && !in_flight {
            state.admitted.remove(task_id);
        }
    }
}

// ── Pressure signal ─────────────────────────────────────────────────────

/// `createMemoryPressureSignal`: a frame only when the answer changes.
#[derive(Default)]
pub struct MemoryPressureSignal {
    pressure: bool,
}

impl MemoryPressureSignal {
    pub fn new(pressure: bool) -> Self {
        Self { pressure }
    }
    pub fn current(&self) -> bool {
        self.pressure
    }
    pub fn frame(&self) -> Value {
        json!({ "type": "memory:pressure", "pressure": self.pressure })
    }
    /// The frame to broadcast, `None` when nothing changed.
    pub fn update(&mut self, next: bool) -> Option<Value> {
        (next != self.pressure).then(|| {
            self.pressure = next;
            self.frame()
        })
    }
}
