//! THE REMOTE LANE (`task-dispatcher-remote-node.ts`): a card whose `machineId`
//! names a paired node runs there, and what stays here is a handle on that run.
//! It has its own launch, liveness rule, burial and delivery.
//!
//! [`RemoteNodeLane`] lives on the engine thread: no borrow is held across an
//! await or a port call.

mod landing;
mod launch;
mod park;
mod poll;
mod questions;
mod restart;

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::future::Future;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub use crate::ports_remote::{NodeError, NodeResult, RemoteNodeHost, RemoteNodePorts};
use crate::remote_node_empty::{EmptyRunBlocks, NodeNeeds};
pub use park::Run;

pub const NODE_DEAD_POLLS: u32 = 30;
/// Consecutive cloud account errors before the card is parked with that cause.
pub const NODE_SETUP_POLLS: u32 = 3;
/// Rounds a node may refuse to drop the previous delivery's mirror.
pub const NODE_RETIRE_TRIES: u32 = 5;
/// Exceptions on a comment's attachment before it is mirrored without it.
pub const NODE_MEDIA_RETRY_POLLS: u32 = 3;
/// Polls a run may sit in review with no branch and no reason for it.
pub const NODE_BRANCH_GRACE_POLLS: u32 = 3;
pub const MIRROR_CANCEL_TIMEOUT_MS: u64 = 10_000;
pub const NODE_REATTACH_PATIENCE_MS: i64 = 30 * 60_000;
pub const MIRROR_REFUSED_RETRY_MS: i64 = 10 * 60_000;
/// How often the nodes are asked which runs they still hold open, and how many
/// of those are closed each time: each one frees a folder there.
pub const MIRRORS_ASKED_EVERY_MS: i64 = 10 * 60_000;
pub const MIRRORS_CLOSED_PER_ASK: usize = 10;
/// `SPAWN_TIMEOUT.commit` plus 30 s: the longest wait for a delivery's push.
pub const NODE_PUBLISH_CEILING_MS: u64 = 300_000 + 30_000;
const MEASURE_BEFORE_REVIEW_CEILING_MS: i64 = 90 * 60_000;

const NODE_RETRY_MINUTES: i64 = 5;
const PACE_HOLD_MS: i64 = 30 * 60_000;
const MAX_NO_BRANCH_REQUEUES: usize = 3;
const MAX_AUTO_BOUNCES: i64 = 3;
// Constants of other slices (`dispatch-overflow`, `dispatch-fleet-plan`, `node-run-stall`, `board-queue-reason`, `branch-on-origin`).
const MODEL_SKIP_MS: i64 = 6 * 60 * 60_000;
const STEAL_AFTER_MS: i64 = 10 * 60_000;
const NODE_STALL_MS: i64 = 3 * 60 * 60_000;
const NODE_UNREACHABLE_ERROR: &str = "node_unreachable";
const BRANCH_NOWHERE_REASON: &str = "il ramo non c'è né qui né su origin"; // allow-italian: compared with the worktree slice's answer
const UNPLANTED_DELIVERY_COMMIT: &str = "0000000000000000000000000000000000000000";

const CHIP_STARTING: &str = "starting";
const CHIP_WORKING: &str = "working";
const CHIP_BLOCKED: &str = "blocked";
const CHIP_WAITING: &str = "waiting";

/// `node:<machineId>:<runId>`.
pub fn node_session_key(machine_id: &str, run_id: &str) -> String {
    format!("node:{machine_id}:{run_id}")
}

pub fn is_node_session_key(session_key: &str) -> bool {
    session_key.starts_with("node:")
}

/// The remote half of a slot; travels in the engine's `RunSlot.node` as JSON.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NodeSlot {
    pub machine_id: String,
    pub base_url: String,
    pub token: String,
    pub run_id: String,
    /// Consecutive failed polls.
    pub fails: u32,
    /// Node comment ids already mirrored.
    pub seen: BTreeSet<String>,
    /// The first poll seeds `seen` instead of writing.
    pub primed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation: Option<Value>,
    pub cancel_pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancel_reason: Option<String>,
    pub review_without_branch: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub briefed_at: Option<String>,
    pub retire_fails: u32,
    pub setup_fails: u32,
    pub media_retries: BTreeMap<String, u32>,
    /// Questions already brought here, with their pictures.
    pub asked: BTreeSet<String>,
    pub stall: Value,
    /// What the last report said the run is doing. In memory with the slot: the next poll refills it.
    #[serde(skip_serializing_if = "Value::is_null")]
    pub doing: Value,
}

impl NodeSlot {
    /// `{ baseUrl, token, runId, delegation }`, the input of a node call on this run.
    fn call(&self) -> Value {
        node_call(&self.base_url, &self.token, &self.run_id, self.delegation.as_ref())
    }
}

/// A slot as the lane reads it.
#[derive(Debug, Clone)]
struct Slot {
    run_id: u64,
    session_key: String,
    node: Option<NodeSlot>,
}

impl Slot {
    fn read(value: &Value) -> Slot {
        Slot {
            run_id: value.get("runId").and_then(Value::as_u64).unwrap_or(0),
            session_key: string(value, "sessionKey").to_owned(),
            node: value.get("node").filter(|n| !n.is_null()).and_then(|n| NodeSlot::deserialize(n).ok()),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct LaunchSettings {
    pub effort: String,
    pub model: Option<String>,
    pub timeout_min: f64,
}

/// One launch this process has not finished yet.
struct LaunchEntry {
    machine_id: String,
    /// A primary switch put the card back in the queue.
    parked: Cell<bool>,
}

/// Where the dispatcher's sweep must send this slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SweepVerdict {
    Local,
    Wait,
    Bury,
}

/// What the restart pass did with a card.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AfterRestart {
    Requeued,
    LeftAlone,
    Reattached,
    Waiting,
}

/// A string field, empty when absent.
fn string<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// JS truthiness of a string field.
use crate::types::text;

fn strings(value: &Value, key: &str) -> Vec<String> {
    value.get(key).and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default()
}

fn array<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default()
}

/// The input of a node call; `delegation` left out when absent, as `undefined` is.
fn node_call(base_url: &str, token: &str, run_id: &str, delegation: Option<&Value>) -> Value {
    let mut call = json!({ "baseUrl": base_url, "token": token, "runId": run_id });
    if let (Some(delegation), Some(map)) = (delegation, call.as_object_mut()) {
        map.insert("delegation".into(), delegation.clone());
    }
    call
}

fn delegation_of(policy: &Value) -> Value {
    json!({
        "capabilityId": policy.get("id"),
        "subjectPersonId": policy.get("initiatorPersonId"),
        "subjectDeviceId": policy.get("initiatorDeviceId"),
    })
}

fn is_cloud_run(base_url: Option<&str>) -> bool {
    base_url.is_some_and(|url| url.starts_with("claude-cloud:"))
}

fn requeue_args(task_id: &str) -> Value {
    json!({ "taskId": task_id, "requeue": true, "rollbackAttempt": true })
}

/// `withTimeout`: the late answer is the plain `Error("no answer in N ms")`.
async fn with_timeout<T>(work: impl Future<Output = NodeResult<T>>, ms: u64) -> NodeResult<T> {
    tokio::time::timeout(Duration::from_millis(ms), work)
        .await
        .unwrap_or_else(|_| Err(NodeError { message: format!("no answer in {ms} ms"), ..Default::default() }))
}

pub struct RemoteNodeLane {
    host: Rc<dyn RemoteNodeHost>,
    ports: Arc<dyn RemoteNodePorts>,
    launching: RefCell<IndexMap<String, Rc<LaunchEntry>>>,
    /// Cards whose delivery is being landed here.
    proving: RefCell<HashSet<String>>,
    /// Cards whose delivery is being measured before review.
    measuring: RefCell<IndexSet<String>>,
    /// One `node-run` hook at a time per machine, first come first served.
    hook_chains: RefCell<HashMap<String, Rc<tokio::sync::Mutex<()>>>>,
    start_setup_fails: RefCell<HashMap<String, u32>>,
    pace_since: RefCell<HashMap<String, i64>>,
    landings_in_resume: RefCell<HashSet<String>>,
    unanswered_since: RefCell<HashMap<String, i64>>,
    mirror_sweeping: Cell<bool>,
    mirror_refused_until: RefCell<HashMap<String, i64>>,
    /// When the nodes are asked again which runs they still hold open.
    mirrors_asked_again_at: Cell<i64>,
    /// Cards requeued after a person's late comment, waiting for their note.
    comment_requeued: RefCell<HashSet<String>>,
    /// The block of the last empty run per card; the boot points it at its file.
    pub empty_run_blocks: RefCell<EmptyRunBlocks>,
}

impl RemoteNodeLane {
    /// `createRemoteNodeLane`.
    pub fn new(host: Rc<dyn RemoteNodeHost>) -> Rc<Self> {
        let ports = host.ports();
        Rc::new(RemoteNodeLane {
            host,
            ports,
            launching: Default::default(),
            proving: Default::default(),
            measuring: Default::default(),
            hook_chains: Default::default(),
            start_setup_fails: Default::default(),
            pace_since: Default::default(),
            landings_in_resume: Default::default(),
            unanswered_since: Default::default(),
            mirror_sweeping: Default::default(),
            mirror_refused_until: Default::default(),
            mirrors_asked_again_at: Default::default(),
            comment_requeued: Default::default(),
            empty_run_blocks: Default::default(),
        })
    }

    /// The runs in flight on one node.
    pub fn runs_on(&self, machine_id: &str) -> Vec<Run> {
        park::runs_on(self, machine_id)
    }

    /// For the board's live line; nothing once the card left the node, or while the node stopped answering.
    pub fn run_doing(&self, task_id: &str) -> Option<Value> {
        park::run_doing(self, task_id)
    }

    /// The launches whose node has not named the run yet.
    pub fn launches_in_flight(&self) -> Vec<Run> {
        park::launches_in_flight(self)
    }

    /// Cards whose delivery is being measured before review.
    #[cfg(test)]
    pub(crate) fn hold_as_measuring(&self, task_id: &str) {
        self.measuring.borrow_mut().insert(task_id.into());
    }

    pub fn measuring_ids(&self) -> Vec<String> {
        self.measuring.borrow().iter().cloned().collect()
    }

    /// How the liveness sweep must judge a slot (`node` as the engine holds it).
    pub fn sweep_verdict(&self, session_key: &str, node: Option<&Value>) -> SweepVerdict {
        match node.filter(|n| !n.is_null()) {
            None if is_node_session_key(session_key) => SweepVerdict::Wait,
            None => SweepVerdict::Local,
            Some(node) if node.get("fails").and_then(Value::as_u64).unwrap_or(0) >= u64::from(NODE_DEAD_POLLS) => SweepVerdict::Bury,
            Some(_) => SweepVerdict::Wait,
        }
    }

    fn log(&self, message: &str) {
        self.host.log(message, None);
    }

    fn log_error(&self, message: &str, error: &dyn std::fmt::Display) {
        self.host.log(message, Some(&error.to_string()));
    }

    /// `svc.get(id)?.task`.
    fn card(&self, task_id: &str) -> Option<Value> {
        self.host.card_alone(task_id)
    }

    fn status_of(&self, task_id: &str) -> String {
        self.card(task_id).map(|c| string(&c, "status").to_owned()).unwrap_or_default()
    }

    fn comments(&self, task_id: &str) -> Vec<Value> {
        self.host.get_task(task_id).map(|g| array(&g, "comments").to_vec()).unwrap_or_default()
    }

    fn slot(&self, task_id: &str) -> Option<Slot> {
        self.host.slot(task_id).map(|v| Slot::read(&v))
    }

    fn has_slot(&self, task_id: &str) -> bool {
        self.host.slot(task_id).is_some()
    }

    fn slots(&self) -> Vec<(String, Slot)> {
        self.host.slots().into_iter().map(|(id, v)| (id, Slot::read(&v))).collect()
    }

    /// `slot.node = node`.
    fn put_node(&self, task_id: &str, node: &NodeSlot) {
        match serde_json::to_value(node) {
            Ok(value) => self.host.set_slot_node(task_id, &value),
            Err(err) => self.log_error("node: slot not written", &err),
        }
    }

    /// Writes back what a poll changed on `node`, if the slot is still on that run.
    fn keep_node(&self, task_id: &str, node: &NodeSlot) {
        if self.slot(task_id).and_then(|s| s.node).is_some_and(|n| n.run_id == node.run_id) {
            self.put_node(task_id, node);
        }
    }

    fn launch_pending(&self, task_id: &str) -> bool {
        self.launching.borrow().contains_key(task_id)
    }

    /// The node's name as a person reads it, the id as the fallback.
    fn node_name(&self, machine_id: &str) -> String {
        let name = if self.host.has_client() { self.ports.name_of(machine_id) } else { None };
        name.filter(|n| !n.is_empty()).unwrap_or_else(|| machine_id.to_owned())
    }

    fn local_machine_id(&self) -> Option<String> {
        if self.host.has_client() { self.ports.local_machine_id() } else { None }
    }

    /// `emit(svc.x(..))` inside a `try`: a refusal is logged with `message`.
    fn emit_result(&self, result: Result<Value, crate::ports::PortError>, message: &str) {
        match result {
            Ok(card) => self.host.emit(&card),
            Err(err) => self.log_error(message, &err),
        }
    }

    /// A system service row; `Err` is the caller's to ignore.
    fn service_comment(&self, task_id: &str, content: &str, replaces: Option<&str>) -> Result<(), crate::ports::PortError> {
        let mut args = json!({ "taskId": task_id, "author": "system", "kind": "service", "content": content });
        if let (Some(replaces), Some(map)) = (replaces, args.as_object_mut()) {
            map.insert("replaces".into(), replaces.into());
        }
        self.host.add_comment(&args)
    }

    /// `svc.setNodeRun(id, null)`.
    fn forget_node_run(&self, task_id: &str) {
        if let Err(err) = self.host.set_node_run(task_id, None, None) {
            self.log_error(&format!("node: run of {task_id} not forgotten"), &err);
        }
    }

    /// A delegated run has no needs: its machine is fixed by the capability.
    fn node_needs(&self, node: &NodeSlot, report: &Value) -> Option<NodeNeeds> {
        if node.delegation.is_some() {
            return None;
        }
        let reported = report.get("requires").and_then(Value::as_array).map(|_| strings(report, "requires"));
        Some(NodeNeeds { reported, capabilities: self.host.capabilities_of(&node.machine_id).unwrap_or(Value::Null) })
    }
}
