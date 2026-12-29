//! The restart orphan pass for a card that names a node: resume a landing,
//! reattach the open run, or put the card back in the queue.

use std::collections::BTreeSet;
use std::rc::Rc;

use serde_json::{json, Value};

use super::landing::{is_cloud_run, Landing, Planted};
use super::*;
use crate::core::parse_iso;

const SERVER_RESTART_NOTE: &str = "Il server è ripartito mentre questa card girava su un nodo"; // allow-italian: the agent-facing wording is the data

/// Minutes a closed delivery may sit in progress before the sweep concludes it.
const STRANDED_DELIVERY_GRACE_MS: i64 = 5 * 60_000;
/// Checks still running get a longer wait.
const STRANDED_RUNNING_CHECKS_GRACE_MS: i64 = 30 * 60_000;

#[derive(PartialEq)]
enum Reattach {
    Reattached,
    Queue,
    Skip,
}

/// Only «not found» says the run is gone. No route, a 429, a 500 or an
/// unreadable login say nothing about it.
fn run_is_gone(err: &NodeError) -> bool {
    matches!(err.status, Some(404 | 410))
}

/// The card's earlier branches: `priorBranch` and `pastDeliveryBranches`, without the current one.
fn earlier_branches_of(task: &Value) -> Vec<&str> {
    let current = text(task, "deliveryBranch").map(str::trim);
    let past = array(task, "pastDeliveryBranches").iter().filter_map(Value::as_str);
    let mut out: Vec<&str> = Vec::new();
    for name in text(task, "priorBranch").into_iter().chain(past).map(str::trim) {
        if !name.is_empty() && Some(name) != current && !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

/// A tip recorded that is not the one a review sent back.
fn new_delivery(task: &Value) -> Option<&str> {
    text(task, "deliveryCommit").filter(|c| task.get("priorCommit").and_then(Value::as_str) != Some(*c))
}

impl RemoteNodeLane {
    fn landed_not_concluded(&self, task: &Value) -> bool {
        string(task, "status") == "in_progress"
            && self.host.node_run_of(string(task, "id")).is_some_and(|r| !r.is_empty())
            && new_delivery(task).is_some()
            && task.get("dispatchState").and_then(Value::as_str) != Some(CHIP_STARTING)
    }

    /// Concludes a landing the old process had not finished: transport, then measure, then review.
    fn resume_landing(self: &Rc<Self>, task: &Value) {
        let id = string(task, "id").to_owned();
        let Some(machine_id) = text(task, "machineId").map(str::to_owned) else { return };
        if self.landings_in_resume.borrow().contains(&id) || self.measuring.borrow().contains(&id) {
            return;
        }
        self.landings_in_resume.borrow_mut().insert(id.clone());
        let commit = task.get("deliveryCommit").and_then(Value::as_str).map(str::to_owned);
        let planted = commit.as_deref() != Some(UNPLANTED_DELIVERY_COMMIT);
        self.log(&format!("nodo: la consegna della card {id} era già qui prima del riavvio: riprendo trasporto e misura, nessuna corsa nuova")); // allow-italian: dispatcher log
        // Held out of every sweep while the push runs.
        if planted {
            self.measuring.borrow_mut().insert(id.clone());
        }
        let branch = task.get("deliveryBranch").and_then(Value::as_str).map(str::to_owned);
        let delegated = text(task, "delegatedStartCapabilityId").is_some();
        let lane = self.clone();
        tokio::task::spawn_local(async move {
            if planted {
                lane.resume_transport(&id, branch.as_deref()).await;
                lane.measuring.borrow_mut().shift_remove(&id);
            }
            let cloud = is_cloud_run(lane.ports.base_url_of(&machine_id).as_deref());
            lane.finish_landing(Landing {
                task_id: id.clone(),
                name: lane.node_name(&machine_id),
                branch,
                planted: if planted {
                    Planted { planted: true, commit: commit.clone(), commit_count: 1, reason: None }
                } else {
                    Planted { reason: Some("il ramo non era arrivato prima del riavvio".into()), ..Default::default() } // allow-italian: card thread text
                },
                fresh: true,
                dispatch_error: None,
                report_commit: commit,
                delegated,
                cloud,
                machine_id,
                node_comments: Vec::new(),
            })
            .await;
            lane.landings_in_resume.borrow_mut().remove(&id);
        });
    }

    /// The planted branch on origin and its pull request, before the measure.
    async fn resume_transport(&self, task_id: &str, branch: Option<&str>) {
        // Not wired: nothing to push here, the conclusion will say so.
        if !self.host.has_publish_delivery() {
            return;
        }
        let refusal = self.publish_refusal(task_id, branch).await;
        let branch = branch.unwrap_or("null");
        self.log(&match refusal {
            Some(refusal) => format!("nodo: ripresa di {task_id}, il ramo {branch} non è su origin ({refusal}): la misura va avanti, la conclusione lo richiede"), // allow-italian: dispatcher log
            None => format!("nodo: ripresa di {task_id}, il ramo {branch} è su origin con la sua PR: riprendo la misura"), // allow-italian: dispatcher log
        });
    }

    fn stranded_long_enough(&self, task: &Value) -> bool {
        let grace = if string(task, "checksState") == "running" { STRANDED_RUNNING_CHECKS_GRACE_MS } else { STRANDED_DELIVERY_GRACE_MS };
        let raw = string(task, "updatedAt");
        let iso = if raw.contains('T') { raw.to_owned() } else { format!("{}Z", raw.replacen(' ', "T", 1)) };
        parse_iso(&iso).is_none_or(|at| self.host.wall_ms() - at >= grace)
    }

    /// A node delivery recorded and never concluded: red checks back to the agent, otherwise review.
    fn conclude_stranded(&self, task: &Value) {
        let task_id = string(task, "id");
        // Nothing recorded on a card that has delivered before: the work of this round is on a
        // branch the row does not name, and a review would be approved over no delivery at all.
        let earlier = earlier_branches_of(task);
        let unrecorded = ["deliveryBranch", "deliveryCommit"].iter().all(|k| text(task, k).is_none_or(str::is_empty));
        if unrecorded && !earlier.is_empty() {
            let branches: Vec<String> = earlier.iter().map(|b| format!("`{b}`")).collect();
            return self.park_node_card(task, &format!("La consegna del nodo non è in review: la card non ha registrato nessun ramo né commit, e ha già lavoro su {}. Controlla su origin qual è il ramo buono, poi rimandala.", branches.join(", "))); // allow-italian: card thread text
        }
        let bounced = self.ports.node_pre_review_bounces(&self.comments(task_id));
        let result = if string(task, "checksState") == "fail" && bounced < MAX_AUTO_BOUNCES {
            self.host.release_and_emit(&requeue_args(task_id)).and_then(|_| {
                let content = self.ports.node_pre_review_red_message(bounced + 1, "I check della consegna sono rossi: guarda il loro esito sulla card."); // allow-italian: card thread text
                self.host.add_comment(&json!({ "taskId": task_id, "author": "system", "content": content }))
            })
        } else {
            let args = json!({
                "taskId": task_id,
                "reason": "La consegna del nodo era rimasta in lavorazione senza essere conclusa: la porto in review.", // allow-italian: card thread text
                "quietReason": true,
                "deliveredTip": task.get("deliveryCommit").cloned().unwrap_or(Value::Null),
            });
            self.host.deliver_to_review_by_system(&args).map(|delivered| {
                self.host.emit(&delivered);
                self.fire_deliver_hook(&delivered, string(task, "machineId"), task.get("deliveryCommit").and_then(Value::as_str), &[]);
            })
        };
        if let Err(err) = result {
            self.log_error(&format!("nodo: consegna ferma di {task_id} non conclusa"), &err); // allow-italian: dispatcher log
        }
    }

    /// `None` = not a node card. A card that names a node is never resumed here,
    /// but its run is not thrown away either.
    pub async fn queue_after_restart(self: &Rc<Self>, task: &Value) -> Option<AfterRestart> {
        let machine_id = text(task, "machineId")?;
        if !self.host.has_client() || self.local_machine_id().as_deref() == Some(machine_id) {
            return None;
        }
        let id = string(task, "id").to_owned();
        // Still being launched or landed by this process.
        if self.launch_pending(&id) || self.proving.borrow().contains(&id) || self.measuring.borrow().contains(&id) {
            return Some(AfterRestart::LeftAlone);
        }
        let run_open = self.host.node_run_is_open(&id);
        // Landed, not yet concluded: the row says all a landing needs.
        if !run_open && self.landed_not_concluded(task) {
            self.resume_landing(task);
            return Some(AfterRestart::LeftAlone);
        }
        if !run_open {
            // With no open run: dragged by hand (leave it) or cut by the server before the run existed.
            if string(task, "dispatchState") == "delivered" && self.stranded_long_enough(task) {
                self.conclude_stranded(task);
                return Some(AfterRestart::Requeued);
            }
            if let Some(commit) = new_delivery(task) {
                let args = json!({
                    "taskId": id,
                    "reason": "La consegna del nodo era in misura quando il server si è riavviato: la porto in review senza la misura.", // allow-italian: card thread text
                    "quietReason": true,
                    "deliveredTip": commit,
                });
                return Some(match self.host.deliver_to_review_by_system(&args) {
                    Ok(card) => {
                        self.host.emit(&card);
                        AfterRestart::Requeued
                    }
                    Err(err) => {
                        self.log_error(&format!("node: cut delivery {id} not sent to review after restart"), &err);
                        AfterRestart::LeftAlone
                    }
                });
            }
            let cut_after_start = match (text(task, "interruptedAt"), text(task, "inProgressAt")) {
                (Some(cut), Some(since)) => cut.encode_utf16().cmp(since.encode_utf16()).is_ge(),
                _ => false,
            };
            if task.get("dispatchState").and_then(Value::as_str) != Some(CHIP_STARTING) && !cut_after_start {
                return Some(AfterRestart::LeftAlone);
            }
        }
        if text(task, "delegatedStartCapabilityId").is_some() && self.host.delegated_policy_for_task(&id).is_none() {
            let args = json!({ "taskId": id, "requeue": false, "rollbackAttempt": true, "parkState": CHIP_BLOCKED, "reason": "Delegated start authorization is no longer valid." });
            return Some(match self.host.release_and_emit(&args) {
                Ok(_) => AfterRestart::Requeued,
                Err(err) => {
                    self.log_error(&format!("node: revoked delegated card {id} was not stopped after restart"), &err);
                    AfterRestart::LeftAlone
                }
            });
        }
        let run_id = if run_open { self.host.node_run_of(&id) } else { None };
        if let Some(run_id) = run_id.as_deref().filter(|r| !r.is_empty()) {
            let outcome = self.reattach_open_run(task, run_id).await;
            if outcome == Reattach::Reattached {
                return Some(AfterRestart::Reattached);
            }
            if outcome == Reattach::Skip && !self.still_ours(&id, Some(run_id)) {
                return Some(AfterRestart::LeftAlone);
            }
            if outcome != Reattach::Queue {
                return Some(AfterRestart::Waiting);
            }
        }
        if !self.still_ours(&id, run_id.as_deref()) {
            return Some(AfterRestart::LeftAlone);
        }
        let note = format!("{SERVER_RESTART_NOTE}: la rimetto in coda (nessun tentativo consumato). Riparte sul nodo, dopo aver cancellato la corsa vecchia."); // allow-italian: card thread text
        let back = self
            .host
            .claim_interruption(&json!({ "taskId": id, "note": note }))
            .and_then(|()| self.host.release_and_emit(&requeue_args(&id)));
        Some(match back {
            Ok(_) => AfterRestart::Requeued,
            Err(err) => {
                self.log_error(&format!("nodo: card {id} non rimessa in coda dopo il riavvio"), &err); // allow-italian: dispatcher log
                AfterRestart::LeftAlone
            }
        })
    }

    /// Is the card still what the restart pass read, with nobody else holding it?
    fn still_ours(&self, task_id: &str, expected_run: Option<&str>) -> bool {
        self.status_of(task_id) == "in_progress"
            && !self.has_slot(task_id)
            && !self.launch_pending(task_id)
            && !self.proving.borrow().contains(task_id)
            && !self.measuring.borrow().contains(task_id)
            && expected_run.is_none_or(|run| self.host.node_run_of(task_id).as_deref() == Some(run))
    }

    /// Asks the node whether the run is still there, and rebuilds the slot.
    async fn reattach_open_run(&self, task: &Value, run_id: &str) -> Reattach {
        let id = string(task, "id").to_owned();
        let Some(machine_id) = text(task, "machineId") else { return Reattach::Queue };
        let base_url = self.ports.base_url_of(machine_id).filter(|s| !s.is_empty());
        let capability = text(task, "delegatedStartCapabilityId");
        let policy = capability.and_then(|_| self.host.delegated_policy_for_task(&id));
        // The launch parks a card with a gone authorization: queue it.
        if let Some(capability) = capability {
            if !policy.as_ref().is_some_and(|p| string(p, "id") == capability && string(p, "machineId") == machine_id) {
                return Reattach::Queue;
            }
        }
        let token = match &policy {
            Some(policy) => self.ports.delegated_token_of(machine_id, string(policy, "id")),
            None => self.ports.token_of(machine_id),
        };
        let (Some(base_url), Some(token)) = (base_url, token.filter(|s| !s.is_empty())) else { return Reattach::Queue };
        let delegation = policy.as_ref().map(delegation_of);
        let call = node_call(&base_url, &token, run_id, delegation.as_ref());
        // A boot reads the orphans one at a time: bounded.
        let report = match with_timeout(self.ports.read_run(&call), MIRROR_CANCEL_TIMEOUT_MS).await {
            Ok(report) => report,
            Err(err) => {
                // Not answering is not «gone»: the tunnel may still be coming back.
                if !run_is_gone(&err) {
                    let now = self.host.now_ms();
                    let known = self.unanswered_since.borrow().get(&id).copied();
                    let since = known.unwrap_or(now);
                    if known.is_none() {
                        self.unanswered_since.borrow_mut().insert(id.clone(), now);
                        self.log_error(&format!("nodo: la corsa {run_id} della card {id} non risponde dopo il riavvio: resta sua, riprovo al prossimo giro"), &err); // allow-italian: dispatcher log
                    }
                    if now - since < NODE_REATTACH_PATIENCE_MS {
                        return Reattach::Skip;
                    }
                    let minutes = (now - since + 30_000).div_euclid(60_000);
                    self.log(&format!("nodo: la corsa {run_id} della card {id} non risponde da {minutes} min, la rimetto in coda")); // allow-italian: dispatcher log
                } else {
                    self.log_error(&format!("nodo: la corsa {run_id} della card {id} non è stata ritrovata dopo il riavvio, la rimetto in coda"), &err); // allow-italian: dispatcher log
                }
                self.unanswered_since.borrow_mut().remove(&id);
                return Reattach::Queue;
            }
        };
        self.unanswered_since.borrow_mut().remove(&id);
        let status = string(&report, "status");
        if !matches!(status, "in_progress" | "todo" | "review") {
            self.log(&format!("nodo: la corsa {run_id} della card {id} è chiusa sul nodo ({status}), la rimetto in coda")); // allow-italian: dispatcher log
            return Reattach::Queue;
        }
        // Archived is not in the status.
        if report.get("archived").and_then(Value::as_bool).unwrap_or(false) {
            self.log(&format!("nodo: la corsa {run_id} della card {id} è archiviata sul nodo, la rimetto in coda")); // allow-italian: dispatcher log
            return Reattach::Queue;
        }
        let commit = text(&report, "deliveryCommit").filter(|_| status == "review");
        if let Some(commit) = commit {
            // The old run's own mirror, or the delivery already sent back.
            if task.get("deliveryCommit").and_then(Value::as_str) == Some(commit) {
                return Reattach::Queue;
            }
            let fresh = self.card(&id).unwrap_or_else(|| task.clone());
            if fresh.get("priorCommit").and_then(Value::as_str) == Some(commit) {
                self.log(&format!("nodo: la corsa {run_id} della card {id} riporta la consegna già rimandata ({commit}), la rimetto in coda")); // allow-italian: dispatcher log
                return Reattach::Queue;
            }
        }
        // `readRun` took a while: check again before touching the slot.
        if !self.still_ours(&id, Some(run_id)) {
            return Reattach::Skip;
        }
        self.host.begin_run(&id, &node_session_key(machine_id, run_id));
        if !self.has_slot(&id) {
            return Reattach::Skip;
        }
        // Only the node's "mirrored from us" note counts as seen: what was written while we were down is mirrored.
        let seen: BTreeSet<String> = array(&report, "comments")
            .iter()
            .find(|c| string(c, "kind") == "service" && string(c, "content").starts_with("Card specchiata da ")) // allow-italian: the node's note
            .map(|c| string(c, "id").to_owned())
            .into_iter()
            .collect();
        let node = NodeSlot {
            machine_id: machine_id.to_owned(),
            base_url,
            token,
            run_id: run_id.to_owned(),
            seen,
            primed: true,
            briefed_at: self.host.node_run_briefed_at(&id),
            delegation,
            ..Default::default()
        };
        self.put_node(&id, &node);
        Reattach::Reattached
    }
}

#[cfg(test)]
mod unrecorded_tests {
    use super::*;

    #[test]
    fn the_earlier_branches_are_the_ones_the_current_delivery_is_not() {
        let card = json!({ "deliveryBranch": "c", "priorBranch": " a ", "pastDeliveryBranches": ["b", "a", "c", ""] });
        assert_eq!(earlier_branches_of(&card), ["a", "b"]);
        assert!(earlier_branches_of(&json!({})).is_empty());
    }
}
