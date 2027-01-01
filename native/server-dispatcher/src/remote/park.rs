//! What a primary switch asks of the lane (`task-dispatcher-remote-node-park.ts`):
//! which runs are in the air on a machine, and how to stop one for good.

use serde::Serialize;

use super::{node_call, requeue_args, RemoteNodeLane};
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub task_id: String,
    pub session_key: String,
}

fn pending_key_of(machine_id: &str) -> String {
    format!("node:{machine_id}:pending")
}

/// The machine of `node:<machine>:pending`.
fn pending_machine_of(session_key: &str) -> Option<&str> {
    let rest = session_key.strip_prefix("node:")?;
    if !session_key.ends_with(":pending") {
        return None;
    }
    // `slice` of the TS: `node:pending` gives the empty machine.
    Some(rest.strip_suffix(":pending").unwrap_or(""))
}

/// A launch counts as running on its machine from the moment it starts.
pub(super) fn runs_on(lane: &RemoteNodeLane, machine_id: &str) -> Vec<Run> {
    let slots = lane.slots();
    let mut rows: Vec<Run> = slots
        .iter()
        .filter(|(_, slot)| {
            let on = slot.node.as_ref().map(|n| n.machine_id.as_str()).or_else(|| pending_machine_of(&slot.session_key));
            on == Some(machine_id)
        })
        .map(|(task_id, slot)| Run { task_id: task_id.clone(), session_key: slot.session_key.clone() })
        .collect();
    for (task_id, entry) in lane.launching.borrow().iter() {
        if entry.machine_id == machine_id && !entry.parked.get() && !slots.iter().any(|(id, _)| id == task_id) {
            rows.push(Run { task_id: task_id.clone(), session_key: pending_key_of(machine_id) });
        }
    }
    rows
}

/// Failed polls after which what the run was doing is too old to repeat.
const NODE_QUIET_POLLS: u32 = 3;

/// What the card's run on another machine said it is doing at the last poll.
pub(super) fn run_doing(lane: &RemoteNodeLane, task_id: &str) -> Option<Value> {
    let node = lane.slot(task_id)?.node.filter(|n| !n.doing.is_null() && n.fails < NODE_QUIET_POLLS)?;
    let card = lane.card(task_id)?;
    let here = card["status"] == json!("in_progress") && card["machineId"].as_str() == Some(node.machine_id.as_str());
    here.then_some(node.doing)
}

/// Every launch whose node has not named its run yet, on any machine.
pub(super) fn launches_in_flight(lane: &RemoteNodeLane) -> Vec<Run> {
    let slots = lane.slots();
    let mut rows: Vec<Run> = slots
        .iter()
        .filter(|(_, slot)| slot.node.is_none() && pending_machine_of(&slot.session_key).is_some())
        .map(|(task_id, slot)| Run { task_id: task_id.clone(), session_key: slot.session_key.clone() })
        .collect();
    for (task_id, entry) in lane.launching.borrow().iter() {
        if !entry.parked.get() && !slots.iter().any(|(id, _)| id == task_id) {
            rows.push(Run { task_id: task_id.clone(), session_key: pending_key_of(&entry.machine_id) });
        }
    }
    rows
}

impl RemoteNodeLane {
    /// Stops one remote run for good and puts its card back in the queue with `note`.
    /// `None` = not a remote slot.
    pub async fn park_run(&self, task_id: &str, note: &str) -> Option<bool> {
        let slot = self.slot(task_id);
        let client = self.host.has_client();
        if let Some(node) = slot.as_ref().and_then(|s| s.node.as_ref()) {
            if client {
                if let Err(err) = self.ports.cancel_run(&node.call()).await {
                    self.log_error(&format!("node: run {} of card {task_id} was not cancelled while parking it", node.run_id), &err);
                }
            }
            self.host.delete_slot(task_id);
        } else {
            // No run id to cancel yet: the launch notices it lost the card and cancels what it creates.
            let entry = self.launching.borrow().get(task_id).cloned();
            let machine_id = slot
                .as_ref()
                .and_then(|s| pending_machine_of(&s.session_key).map(str::to_owned))
                .or_else(|| entry.as_ref().map(|e| e.machine_id.clone()))
                .filter(|m| !m.is_empty())?;
            if let Some(entry) = &entry {
                entry.parked.set(true);
            }
            if let Some(slot) = &slot {
                self.host.end_run(task_id, slot.run_id);
            }
            // The previous run is still linked when the launch has not got to cancel it.
            let previous = self.host.node_run_of(task_id).filter(|p| !p.is_empty());
            let base_url = if client { self.ports.base_url_of(&machine_id) } else { None };
            let token = if client { self.ports.token_of(&machine_id) } else { None };
            if let (Some(previous), Some(base_url), Some(token)) = (previous, base_url.filter(|s| !s.is_empty()), token.filter(|s| !s.is_empty())) {
                if let Err(err) = self.ports.cancel_run(&node_call(&base_url, &token, &previous, None)).await {
                    self.log_error(&format!("node: previous run {previous} of card {task_id} was not cancelled while parking it"), &err);
                }
            }
        }
        // The id goes with the run: a card never points at a run that no longer exists.
        self.forget_node_run(task_id);
        let back = self
            .host
            .claim_interruption(&json!({ "taskId": task_id, "note": note }))
            .and_then(|()| self.host.release_and_emit(&requeue_args(task_id)));
        match back {
            Ok(_) => Some(true),
            Err(err) => {
                self.log_error(&format!("node: card {task_id} was not put back in the queue"), &err);
                Some(false)
            }
        }
    }
}
