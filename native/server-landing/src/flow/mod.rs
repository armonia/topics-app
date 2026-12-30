//! The request flows: landing a card (`tasks-land*.ts`) and the checks round a
//! delivery waits on (`tasks-checks-delivery.ts`). They orchestrate the other
//! modules of this crate and reach the rest of the server through `ports::flow`.
//!
//! Everything blocks; what Bun leaves to the event loop goes to `FlowHost::spawn`.

mod attempts;
mod auto;
mod checks_delivery;
mod conflict;
mod land;
mod nothing;
mod proof;
mod queue;
mod release;
mod scheduled;
mod sweep;
mod unmeasured;
pub mod words;

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use serde_json::{json, Value};

pub use checks_delivery::{checks_lanes, Delivery, LegRequest};
pub use queue::LandRunOpts;

use crate::api::same_commit;
use crate::auto_merge::{AutoLandOptions, AutoLander, TaskAutoMerge};
use crate::github::land_stall::LandStall;
use crate::github::node_delivery_meter::{MeterLimits, NodeDeliveryMeter};
use crate::ports::flow::*;
use crate::ports::{ConflictHost, ThreadRules};
use crate::records::queue::LandingQueue;

/// Everything the flows reach outside this crate.
pub struct FlowPorts {
    pub store: Arc<dyn FlowStore>,
    pub cards: Arc<dyn FlowCards>,
    pub attempts: Arc<dyn FlowAttempts>,
    pub dispatcher: Option<Arc<dyn FlowDispatcher>>,
    pub host: Arc<dyn FlowHost>,
    pub ci: Arc<dyn FlowCiPhase>,
    pub review: Arc<dyn FlowReview>,
    pub scheduled: Arc<dyn FlowScheduled>,
    pub thread_rules: Arc<dyn ThreadRules>,
    pub gate: Arc<dyn FlowGate>,
    pub checks: Arc<dyn FlowChecks>,
    pub router: Arc<dyn FlowRouter>,
    pub conflicts: Arc<dyn ConflictHost>,
}

#[derive(Clone, Copy, Debug)]
pub struct FlowOptions {
    /// How long a land waits for a verdict of the bar before a person gets it.
    pub land_wait_cap_ms: i64,
    pub auto_land: AutoLandOptions,
    /// `checksLanes()`.
    pub checks_lanes: usize,
    pub meter: MeterLimits,
}

impl Default for FlowOptions {
    fn default() -> Self {
        Self { land_wait_cap_ms: 3 * 60 * 60_000, auto_land: AutoLandOptions::default(), checks_lanes: 1, meter: MeterLimits::default() }
    }
}

#[derive(Default)]
struct Sweeping {
    /// Scheduled passes under way.
    passes: HashSet<String>,
    /// A commit that could not be measured, and how many times in a row.
    unmeasured: HashMap<String, (String, u32)>,
    /// Questions already sorted: card to question.
    sorted_asks: HashMap<String, String>,
    /// Cards read in full with nothing to send back: card to row fingerprint.
    read_without_bounce: HashMap<String, String>,
}

pub struct Flow {
    ports: FlowPorts,
    options: FlowOptions,
    landings: LandingQueue,
    wait_stall: LandStall,
    /// The same cap for lands that wait for git to read main.
    unread_stall: LandStall,
    /// Person-decided ones among them: the sweep relaunches them, CI phase or not.
    unread_lands: Mutex<HashSet<String>>,
    lander: OnceLock<AutoLander>,
    meter: OnceLock<NodeDeliveryMeter>,
    sweeping: Mutex<Sweeping>,
    delivery: Mutex<Delivery>,
    /// Boards whose main was red at the last reading.
    red_mains: Mutex<HashSet<String>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Flow {
    /// The router's creation: the stale checks lights of a dead process are
    /// switched off.
    pub fn new(ports: FlowPorts, options: FlowOptions, landings: LandingQueue) -> Arc<Self> {
        let flow = Arc::new(Self {
            wait_stall: LandStall::new(None, Some(options.land_wait_cap_ms)),
            unread_stall: LandStall::new(None, Some(options.land_wait_cap_ms)),
            unread_lands: Mutex::default(),
            ports,
            options,
            landings,
            lander: OnceLock::new(),
            meter: OnceLock::new(),
            sweeping: Mutex::default(),
            delivery: Mutex::default(),
            red_mains: Mutex::default(),
        });
        flow.wire_auto_lander();
        flow.wire_node_meter();
        match flow.ports.cards.clear_stale_checks_runs() {
            Ok(off) if !off.is_empty() => flow.log(&format!("[checks] {} spie 'running' spente: erano di un processo morto", off.len())), // allow-italian: line of the server log
            _ => {}
        }
        flow
    }

    fn log(&self, line: &str) {
        self.ports.host.log(line);
    }

    fn bundle(&self, task_id: &str, project_id: Option<&str>) -> Option<CardBundle> {
        self.ports.cards.get(task_id, project_id)
    }

    fn task(&self, task_id: &str, project_id: Option<&str>) -> Option<Value> {
        self.bundle(task_id, project_id).map(|b| b.task)
    }

    fn updated_frame(&self, project_id: &str, task: &Value) {
        self.ports.host.broadcast(json!({ "type": "task:updated", "projectId": project_id, "task": task }));
    }

    /// Sends the card as it is now, when it is still there.
    fn publish(&self, project_id: &str, task_id: &str) {
        if let Some(task) = self.task(task_id, Some(project_id)) {
            self.updated_frame(project_id, &task);
        }
    }

    fn note(&self, task_id: &str, kind: Option<&str>, content: &str) -> Result<(), String> {
        self.ports.cards.add_comment(&FlowNote { task_id, author: "system", kind, content, ..FlowNote::default() })
    }

    /// `requestCardProcessStop`: never fails the caller.
    fn stop_card_processes(&self, card_id: &str) {
        if let Err(error) = self.ports.host.stop_card_processes(card_id) {
            self.log(&format!("[processes] stop after card closure failed for {card_id}: {error}"));
        }
    }

    pub fn landings(&self) -> &LandingQueue {
        &self.landings
    }

    pub fn auto_lander(&self) -> Option<&AutoLander> {
        self.lander.get()
    }

    pub fn node_meter(&self) -> Option<&NodeDeliveryMeter> {
        self.meter.get()
    }

    /// Was main red the last time its CI was read for this board? In memory:
    /// after a restart the first land asked reads it again.
    pub fn main_was_red(&self, project_id: &str) -> bool {
        lock(&self.red_mains).contains(project_id)
    }

    /// `delivery` was offered to the automatic land and no land of the card is open any more.
    pub fn land_fell(&self, project_id: &str, task_id: &str, delivery: Option<&str>) -> bool {
        let Some(lander) = self.auto_lander() else { return false };
        let offered = lander.offered_commit(task_id);
        offered.is_some() && same_commit(offered.as_deref(), delivery) && !lander.is_waiting(task_id) && !self.land_in_flight(project_id, task_id)
    }
}

/// A text field of a card; `None` when missing or null.
fn text<'a>(card: &'a Value, field: &str) -> Option<&'a str> {
    card.get(field).and_then(Value::as_str)
}

/// A text field that is true for JavaScript.
fn filled<'a>(card: &'a Value, field: &str) -> Option<&'a str> {
    text(card, field).filter(|t| !t.is_empty())
}

fn owned(card: &Value, field: &str) -> Option<String> {
    text(card, field).map(str::to_owned)
}

/// The first `n` UTF-16 units, as `slice(0, n)`.
fn head(text: &str, n: usize) -> String {
    crate::records::text::utf16_prefix(text, n)
}

/// The titles of the steps still open, quoted.
fn open_steps(children: &[Value]) -> Vec<String> {
    children.iter().filter(|c| text(c, "status") != Some("done")).map(|c| format!("«{}»", text(c, "text").unwrap_or(""))).collect()
}

impl Merger for crate::auto_merge::TaskAutoMerge {
    fn try_merge(&self, task_id: &str, title: &str, delivery: &crate::auto_merge::DeliverySnapshot) -> crate::ports::Answer<crate::auto_merge::AutoMergeResult> {
        TaskAutoMerge::try_merge(self, task_id, title, Some(delivery))
    }
    fn build_client(&self, repo: &str) -> crate::ports::Answer<crate::auto_merge::BuildOutcome> {
        TaskAutoMerge::build_client(self, repo)
    }
    fn land_repo_path(&self, task_id: &str) -> crate::ports::Answer<Option<String>> {
        TaskAutoMerge::land_repo_path(self, task_id)
    }
    fn landed_pull_request_proof(&self, task_id: &str, sha: &str) -> Option<crate::ports::Answer<Option<String>>> {
        Some(TaskAutoMerge::landed_pull_request_proof(self, task_id, sha))
    }
}
