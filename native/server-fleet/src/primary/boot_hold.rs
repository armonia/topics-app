//! The boot wait of a primary that moved (`primary-boot-hold.ts`): it writes
//! nothing until every paired node confirmed it. A node that never answers is
//! taken as off after a while: it must not keep the primary read only for ever.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use super::role::{PrimaryRole, RequestHeaders};
use crate::api::primary::{PrimaryHoldNode, PrimaryHoldStatus};

pub const NODE_EPOCH_HEADER: &str = "x-topics-epoch";
pub const NODE_PRIMARY_HEADER: &str = "x-topics-primary";
/// How long the wait lets a node answer before taking it as off, in milliseconds.
pub const HOLD_GRACE_ENV: &str = "TOPICS_PRIMARY_HOLD_GRACE_MS";
/// Two rounds of the node probe, which runs at boot and every 30 seconds.
const HOLD_GRACE: Duration = Duration::from_secs(60);

pub fn hold_grace(value: Option<&str>) -> Duration {
    value.and_then(|v| v.trim().parse().ok()).map_or(HOLD_GRACE, Duration::from_millis)
}

/// What a node says about itself; `None` where a header is absent or unreadable.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct NodeEpochState {
    pub epoch: Option<i64>,
    pub primary: Option<String>,
}

/// The headers this server stamps on a node answer.
pub fn node_state_headers(role: Option<&PrimaryRole>) -> Vec<(&'static str, String)> {
    let Some(role) = role else { return Vec::new() };
    let state = role.state();
    let mut out = vec![(NODE_EPOCH_HEADER, state.epoch.to_string())];
    if let Some(primary) = state.primary_machine_id.filter(|p| !p.is_empty()) {
        out.push((NODE_PRIMARY_HEADER, primary));
    }
    out
}

pub fn read_node_state(headers: &dyn RequestHeaders) -> NodeEpochState {
    let text = |name| headers.header(name).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    NodeEpochState {
        epoch: text(NODE_EPOCH_HEADER).filter(|e| e.bytes().all(|b| b.is_ascii_digit())).map(|e| e.parse().unwrap_or(i64::MAX)),
        primary: text(NODE_PRIMARY_HEADER).filter(|p| p.encode_utf16().count() <= 128),
    }
}

/// A node confirms only when it knows exactly our epoch and names our machine.
pub fn node_confirms(state: &NodeEpochState, epoch: i64, machine_id: Option<&str>) -> bool {
    state.epoch == Some(epoch) && machine_id.is_some() && state.primary.as_deref() == machine_id
}

/// A row of the machines list, as the wait looks at it.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineRow {
    pub id: String,
    pub name: String,
    pub base_url: Option<String>,
}

/// The nodes the wait asks: a real address and a token, never this machine nor a cloud row.
pub fn paired_nodes_for_hold(
    list: Vec<MachineRow>,
    local_id: &str,
    token_of: &dyn Fn(&str) -> Option<String>,
    is_cloud: &dyn Fn(&str) -> bool,
) -> Vec<MachineRow> {
    list.into_iter()
        .filter(|m| m.id != local_id && m.base_url.as_deref().is_some_and(|u| !u.is_empty() && !is_cloud(u)) && token_of(&m.id).is_some())
        .collect()
}

pub struct HoldDecision {
    pub release: bool,
    pub confirmed: Vec<PrimaryHoldNode>,
    pub missing: Vec<PrimaryHoldNode>,
}

pub fn boot_hold_decision(expected: Vec<PrimaryHoldNode>, confirmed: &HashSet<String>) -> HoldDecision {
    let (done, missing): (Vec<_>, Vec<_>) = expected.into_iter().partition(|n| confirmed.contains(&n.id));
    HoldDecision { release: missing.is_empty(), confirmed: done, missing }
}

pub struct HoldDeps {
    /// The nodes this server paired and holds a token for.
    pub paired_nodes: Box<dyn Fn() -> Vec<PrimaryHoldNode> + Send + Sync>,
    /// The paired node behind a URL.
    pub node_for: Box<dyn Fn(&str) -> Option<PrimaryHoldNode> + Send + Sync>,
    pub on_change: Box<dyn Fn(&PrimaryHoldStatus) + Send + Sync>,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
    pub on_released_by_hand: Option<Box<dyn Fn() + Send + Sync>>,
}

struct Tracker {
    deps: Arc<HoldDeps>,
    confirmed: HashSet<String>,
    /// Nodes that answered with a newer epoch, or another primary at this one.
    disputing: HashSet<String>,
    /// Nodes the wait ended without.
    unconfirmed: Vec<PrimaryHoldNode>,
}

pub struct BootHold {
    role: Arc<PrimaryRole>,
    tracker: Mutex<Option<Tracker>>,
}

impl BootHold {
    pub fn new(role: Arc<PrimaryRole>) -> Self {
        Self { role, tracker: Mutex::new(None) }
    }

    fn tracker(&self) -> MutexGuard<'_, Option<Tracker>> {
        self.tracker.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn snapshot(&self) -> Option<(Arc<HoldDeps>, HashSet<String>)> {
        self.tracker().as_ref().map(|t| (t.deps.clone(), t.confirmed.clone()))
    }

    pub fn status(&self) -> PrimaryHoldStatus {
        let active = self.role.is_boot_hold_active();
        let epoch = self.role.epoch();
        let Some((deps, confirmed)) = self.snapshot() else {
            return PrimaryHoldStatus { active, epoch, confirmed: Vec::new(), missing: Vec::new(), unconfirmed: Vec::new() };
        };
        let decision = boot_hold_decision((deps.paired_nodes)(), &confirmed);
        let unconfirmed = self.tracker().as_ref().map(|t| t.unconfirmed.clone()).unwrap_or_default();
        PrimaryHoldStatus { active, epoch, confirmed: decision.confirmed, missing: if active { decision.missing } else { Vec::new() }, unconfirmed }
    }

    /// Once at boot, for a primary at an epoch above 0 with a paired node.
    pub fn start(&self, deps: HoldDeps) {
        let deps = Arc::new(deps);
        *self.tracker() = Some(Tracker { deps: deps.clone(), confirmed: HashSet::new(), disputing: HashSet::new(), unconfirmed: Vec::new() });
        self.role.hold_internal_writes_until_nodes_answer();
        (deps.on_change)(&self.status());
    }

    fn end(&self, why: &str) {
        self.role.release_boot_hold();
        let line = format!("[primary] the wait for the nodes is over ({why}): this server writes as the primary");
        match self.snapshot() {
            Some((deps, _)) => {
                (deps.log)(&line);
                (deps.on_change)(&self.status());
            }
            None => eprintln!("{line}"),
        }
    }

    /// Every answer of a `/api/nodes/*` URL; the last missing one releases the wait.
    pub fn note_node_answer(&self, url: &str, headers: &dyn RequestHeaders) {
        if !self.role.is_boot_hold_active() {
            return self.note_late_answer(url, headers);
        }
        let Some((deps, _)) = self.snapshot() else { return };
        let Some(node) = (deps.node_for)(url) else { return };
        let ours = self.role.state();
        let said = read_node_state(headers);
        if !node_confirms(&said, ours.epoch, ours.primary_machine_id.as_deref()) {
            let disputes = said.epoch.is_some_and(|e| e > ours.epoch)
                || (said.epoch == Some(ours.epoch) && said.primary.is_some() && said.primary != ours.primary_machine_id);
            if let Some(t) = self.tracker().as_mut().filter(|_| disputes) {
                t.disputing.insert(node.id);
            }
            return;
        }
        let confirmed = match self.tracker().as_mut() {
            Some(t) => {
                t.disputing.remove(&node.id);
                t.confirmed.insert(node.id);
                t.confirmed.clone()
            }
            None => return,
        };
        if boot_hold_decision((deps.paired_nodes)(), &confirmed).release {
            self.end("every paired node confirmed");
        }
    }

    /// A node taken as off that answers after all: the notice about it goes.
    fn note_late_answer(&self, url: &str, headers: &dyn RequestHeaders) {
        let Some((deps, _)) = self.snapshot() else { return };
        if self.tracker().as_ref().is_none_or(|t| t.unconfirmed.is_empty()) {
            return;
        }
        let ours = self.role.state();
        let Some(node) = (deps.node_for)(url) else { return };
        if !node_confirms(&read_node_state(headers), ours.epoch, ours.primary_machine_id.as_deref()) {
            return;
        }
        if let Some(t) = self.tracker().as_mut() {
            t.unconfirmed.retain(|n| n.id != node.id);
        }
        (deps.on_change)(&self.status());
    }

    /// The grace is over: the nodes that said nothing are taken as off, and a
    /// computer that is off is serving nobody. A node that disputes this one
    /// keeps the wait.
    pub fn release_silent_nodes(&self) -> bool {
        if !self.role.is_boot_hold_active() {
            return false;
        }
        let Some((deps, confirmed)) = self.snapshot() else { return false };
        let disputing = self.tracker().as_ref().map(|t| t.disputing.clone()).unwrap_or_default();
        let silent = boot_hold_decision((deps.paired_nodes)(), &confirmed).missing;
        let names = |nodes: Vec<&PrimaryHoldNode>| nodes.iter().map(|n| n.name.as_str()).collect::<Vec<_>>().join(", ");
        let against: Vec<_> = silent.iter().filter(|n| disputing.contains(&n.id)).collect();
        if !against.is_empty() {
            (deps.log)(&format!("[primary] still not writing: {} names another primary or a newer epoch", names(against)));
            return false;
        }
        if let Some(t) = self.tracker().as_mut() {
            t.unconfirmed.clone_from(&silent);
        }
        self.end(&format!("no confirmation in time, taken as off: {}", names(silent.iter().collect())));
        true
    }

    /// With the lease configured no node is awaited, only the lease.
    pub fn start_for_lease(&self, mut deps: HoldDeps) {
        deps.paired_nodes = Box::new(Vec::new);
        deps.node_for = Box::new(|_| None);
        self.start(deps);
    }

    pub fn release_for_lease(&self) {
        if self.role.is_boot_hold_active() {
            self.end("the lease was renewed on the store");
        }
    }

    /// The way out by hand. False when there was no wait.
    pub fn release_by_hand(&self) -> bool {
        if !self.role.is_boot_hold_active() {
            return false;
        }
        if let Some((deps, _)) = self.snapshot() {
            if let Some(told) = &deps.on_released_by_hand {
                told();
            }
        }
        self.end("ended by hand");
        true
    }
}
