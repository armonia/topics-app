//! The node's card reached review: the branch comes back with it, gets planted
//! here, and after the checks the card goes to review or back to the agent.

use std::rc::Rc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::oneshot;
use topics_server_core::js;
use topics_server_shared::services::{cloud_visual_proof, visual_proof_ask};

use super::*;
use crate::ports::{PortError, WorkRefAnswer};
use crate::remote_node_empty::{leave_unfit_node, return_empty_node_run_to_todo};
use crate::support::{js_trim, utf16_prefix};

const NO_BRANCH_REQUEUE_NOTE: &str = "Ramo non consegnato dal nodo"; // allow-italian: board comment text

/// The card itself has to wait, and no wish to see it closed.
const WAIT_WORDS: [&str; 4] = ["va rimessa in attesa", "va rimesso in attesa", "va messa in attesa", "back to waiting"]; // allow-italian: matched in the delivery
const CLOSE_WORDS: [&str; 5] = ["chiudere la card", "chiudere questa card", "card va chiusa", "card da chiudere", "close the card"]; // allow-italian: matched in the delivery

/// Why the card waits, when the delivery says in prose that it must: a session
/// that forgot the line declaring it (KANBAN-CLOUD-WAIT-01).
fn wait_in_words(report: &Value) -> Option<String> {
    let comments = array(report, "comments");
    let delivery = js_trim(string(comments.iter().rev().find(|c| string(c, "kind") == "delivery")?, "content"));
    let said = delivery.to_lowercase();
    let waits = WAIT_WORDS.iter().any(|words| said.match_indices(words).any(|(at, _)| !said[..at].ends_with("non "))); // allow-italian: matched in the delivery
    let why = delivery.split("\n\n").next().map(|first| utf16_prefix(js_trim(first), 300))?;
    (waits && !CLOSE_WORDS.iter().any(|words| said.contains(words))).then_some(why)
}

/// What `plantBranch` answered.
#[derive(Debug, Clone, Default)]
pub(super) struct Planted {
    pub planted: bool,
    pub commit: Option<String>,
    pub commit_count: i64,
    pub reason: Option<String>,
}

impl Planted {
    fn refused(reason: impl Into<String>) -> Self {
        Planted { reason: Some(reason.into()), ..Default::default() }
    }
}

/// What concluding a landing needs: from the node's report, or after a restart
/// from the card's own row.
pub(super) struct Landing {
    pub task_id: String,
    pub name: String,
    pub branch: Option<String>,
    pub planted: Planted,
    pub fresh: bool,
    pub dispatch_error: Option<String>,
    pub report_commit: Option<String>,
    pub delegated: bool,
    /// The delivery of a cloud session: it owes the pictures its card asks for.
    pub cloud: bool,
    /// For the `task-deliver` hook.
    pub machine_id: String,
    pub node_comments: Vec<Value>,
}

/// The node's diffstat, when it measured one; `null` is "not measured".
fn node_stat(raw: Option<&Value>) -> Value {
    let number = |key: &str| raw.and_then(|r| r.get(key)).filter(|v| v.is_number()).cloned();
    match (number("filesChanged"), number("insertions"), number("deletions")) {
        (Some(files), Some(insertions), Some(deletions)) => json!({ "filesChanged": files, "insertions": insertions, "deletions": deletions }),
        _ => Value::Null,
    }
}

fn owned(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

impl RemoteNodeLane {
    /// Nobody may launch the card again while the delivery is landing.
    pub(super) async fn land_node_delivery(self: &Rc<Self>, task_id: &str, node: &NodeSlot, report: &Value) {
        self.proving.borrow_mut().insert(task_id.to_owned());
        self.land_unguarded(task_id, node, report).await;
        self.proving.borrow_mut().remove(task_id);
    }

    async fn land_unguarded(self: &Rc<Self>, task_id: &str, node: &NodeSlot, report: &Value) {
        if !self.host.has_client() {
            return;
        }
        let name = self.node_name(&node.machine_id);
        // The slot goes first: the run is over on the node. The run itself stays OPEN until this
        // round's delivery is on the card: a restart in the download or in the plant then
        // reattaches and lands it again, instead of concluding the round before, or nothing.
        self.host.delete_slot(task_id);
        let Some(task) = self.card(task_id) else { return };
        let branch = text(report, "deliveryBranch").map(str::to_owned);
        // The round's branch is the card's own as soon as its name is known.
        if let Some(branch) = &branch {
            if let Err(err) = self.host.remember_attempt_branch(task_id, branch) {
                self.log_error(&format!("node: round branch {branch} not registered on {task_id}"), &err);
            }
        }
        let mut planted = Planted::refused(text(report, "reason").unwrap_or("il nodo non ha consegnato nessun ramo")); // allow-italian: card thread text
        if let Some(branch) = &branch {
            planted = match self.ports.fetch_bundle(&node.call()).await {
                Err(err) => {
                    self.log_error(&format!("nodo: bundle della corsa {} non scaricato", node.run_id), &err); // allow-italian: dispatcher log
                    Planted::refused(format!("il bundle non è arrivato dal nodo «{name}»")) // allow-italian: card thread text
                }
                Ok(bundle) => {
                    let input = json!({ "projectId": task.get("projectId"), "branch": branch, "baseSha": report.get("baseSha") });
                    match self.ports.plant_branch(&input, bundle).await {
                        Ok(result) => Planted {
                            planted: result.get("planted").and_then(Value::as_bool).unwrap_or(false),
                            commit: owned(&result, "commit"),
                            commit_count: result.get("commitCount").and_then(Value::as_i64).unwrap_or(0),
                            reason: owned(&result, "reason"),
                        },
                        Err(err) => {
                            self.log_error(&format!("nodo: impianto del ramo {branch} fallito"), &err); // allow-italian: dispatcher log
                            Planted::refused("l'impianto del ramo è fallito su questa macchina") // allow-italian: card thread text
                        }
                    }
                }
            };
            // A card closed meanwhile keeps the delivery it was closed with.
            if self.status_of(task_id) == "done" {
                self.close_run(task_id);
                return self.retire_done_run(task_id, node).await;
            }
            // Before the delivery is recorded: an empty branch sits on a commit of main, and a card
            // carrying that as its delivery is closed as landed when it wakes.
            if planted.planted && planted.commit_count == 0 && !self.host.is_archived(task_id) {
                let asked = self.host.empty_run_host().has_pending_question(&self.comments(task_id));
                if let Some(why) = wait_in_words(report).filter(|_| !asked) {
                    if let Err(err) = self.host.set_delivery_branch(task_id, branch) {
                        self.log_error(&format!("node: waiting branch {branch} not kept on {task_id}"), &err);
                    }
                    return self.put_to_wait(&task, node, report, &why);
                }
            }
            if planted.planted {
                let record = |planted: &Planted| {
                    let commit = planted.commit.clone().map(Value::from).unwrap_or_else(|| report.get("deliveryCommit").cloned().unwrap_or(Value::Null));
                    let delivery = json!({ "taskId": task_id, "branch": branch, "commit": commit, "stat": node_stat(report.get("stat")) });
                    if let Err(err) = self.host.record_delivery(&delivery) {
                        self.log_error(&format!("nodo: consegna non registrata su {task_id}"), &err); // allow-italian: dispatcher log
                    }
                };
                // Recorded as soon as it is planted, and only then is the run closed. The proof
                // commits on top of the branch: with the run still open, a restart in it would
                // plant the node's bundle over that commit and git would refuse it.
                record(&planted);
                self.close_run(task_id);
                // The visual proof goes on the branch before review, so the card's tip carries it.
                if let Some(proof) = self.host.prove_delivery(task_id, branch) {
                    match proof.await {
                        Ok(Some(tip)) if !tip.is_empty() => {
                            planted.commit = Some(tip);
                            record(&planted);
                        }
                        Ok(_) => {}
                        Err(err) => self.log_error(&format!("nodo: prova visiva di {task_id} non scritta"), &err), // allow-italian: dispatcher log
                    }
                }
                // Never block the delivery on git.
                if let Some(capture) = self.host.capture_delivery(task_id) {
                    let _ = capture.await;
                }
            } else {
                // The node's commit with the branch columns left alone: the land refuses it.
                let kept = self.card(task_id).and_then(|c| c.get("deliveryBranch").cloned()).unwrap_or(Value::Null);
                let commit = text(report, "deliveryCommit").unwrap_or(UNPLANTED_DELIVERY_COMMIT);
                if let Err(err) = self.host.record_delivery(&json!({ "taskId": task_id, "branch": kept, "commit": commit })) {
                    self.log_error(&format!("node: unplanted delivery not recorded on {task_id}"), &err);
                }
            }
        }
        let fresh = self.card(task_id);
        // The planted branch's own count above its base, not the run's.
        let produced_nothing = if planted.planted {
            fresh.is_some() && planted.commit_count == 0
        } else {
            branch.is_none() && text(report, "reason").is_none() && text(report, "dispatchError").is_none()
        };
        if !produced_nothing {
            self.empty_run_blocks.borrow_mut().delete(task_id);
        }
        let returned = match (&fresh, produced_nothing) {
            (Some(card), true) => {
                let needs = self.node_needs(node, report);
                let host = self.host.empty_run_host();
                return_empty_node_run_to_todo(host.as_ref(), Some(&self.empty_run_blocks), card, &name, needs.as_ref()).await
            }
            _ => Ok(false),
        };
        // The paths that recorded nothing above (no branch, plant failed) close the run here.
        self.close_run(task_id);
        match returned {
            Ok(true) => return,
            Ok(false) => {}
            Err(err) => return self.log_error(&format!("nodo: la card {task_id} vuota non è tornata in coda"), &err), // allow-italian: dispatcher log
        }
        self.finish_landing(Landing {
            task_id: task_id.to_owned(),
            name,
            branch,
            planted,
            fresh: fresh.is_some(),
            dispatch_error: owned(report, "dispatchError"),
            report_commit: owned(report, "deliveryCommit"),
            delegated: node.delegation.is_some(),
            cloud: is_cloud_run(Some(&node.base_url)),
            machine_id: node.machine_id.clone(),
            node_comments: array(report, "comments").to_vec(),
        })
        .await;
    }

    /// The card waits here as after a local turn that declared it, and the run on the node is over.
    pub(super) fn put_to_wait(&self, task: &Value, node: &NodeSlot, report: &Value, why: &str) {
        let task_id = string(task, "id");
        self.host.delete_slot(task_id);
        self.forget_node_run(task_id);
        self.close_run(task_id);
        // A wait for another machine is not a wait.
        let fresh = self.card(task_id).unwrap_or_else(|| task.clone());
        let needs = self.node_needs(node, report);
        let name = self.node_name(&node.machine_id);
        let waiting = match leave_unfit_node(self.host.empty_run_host().as_ref(), &fresh, &name, needs.as_ref()) {
            Ok(Some(_)) => Ok(()),
            Ok(None) => self.host.defer_wait(task_id, why, report["waitMinutes"].as_i64(), "agent").map(drop).map_err(|err| err.message),
            Err(err) => Err(err),
        };
        if let Err(err) = waiting {
            self.host.log(&format!("nodo: attesa dichiarata di {task_id} non applicata"), Some(&err)); // allow-italian: dispatcher log
        }
    }

    fn close_run(&self, task_id: &str) {
        if let Err(err) = self.host.close_node_run(task_id) {
            self.log_error(&format!("nodo: corsa di {task_id} non chiusa"), &err); // allow-italian: dispatcher log
        }
    }

    /// A node delivery never passes through the route that fires the user's hook.
    pub(super) fn fire_deliver_hook(&self, delivered: &Value, machine_id: &str, commit: Option<&str>, node_comments: &[Value]) {
        if !self.ports.declares_deliver_hook() {
            return;
        }
        let comments: Vec<Value> = node_comments
            .iter()
            .skip(node_comments.len().saturating_sub(12))
            .map(|c| json!({ "author": c.get("author"), "content": utf16_prefix(string(c, "content"), 2000) }))
            .collect();
        let (id, project_id) = (string(delivered, "id").to_owned(), string(delivered, "projectId"));
        let cwd = if self.host.has_client() { self.ports.project_path_of(project_id) } else { None };
        let payload = json!({
            "hook_event_name": "task-deliver",
            "session_id": id,
            "cwd": cwd.unwrap_or_default(),
            "task_id": id,
            "project_id": project_id,
            "commit": commit,
            "node_run": true,
            "machine_id": machine_id,
            "node_comments": comments,
        });
        let run = self.ports.run_deliver_hook(&payload);
        let host = self.host.clone();
        tokio::task::spawn_local(async move {
            if let Err(err) = run.await {
                host.log(&format!("nodo: hook task-deliver di {id} non riuscito"), Some(&err.message)); // allow-italian: dispatcher log
            }
        });
    }

    /// The push of a delivery, bounded: `Some` = the refusal.
    pub(super) async fn publish_refusal(&self, task_id: &str, branch: Option<&str>) -> Option<String> {
        let branch = branch.unwrap_or("null");
        let Some(publish) = self.host.publish_delivery(task_id) else {
            return Some(format!("the publish check is not wired, the branch `{branch}` cannot be verified on origin"));
        };
        match tokio::time::timeout(Duration::from_millis(NODE_PUBLISH_CEILING_MS), publish).await {
            Ok(Ok(refusal)) => refusal.filter(|r| !r.is_empty()),
            Ok(Err(err)) => Some(format!("publishing the branch `{branch}` failed: {}", err.message)),
            Err(_) => Some(format!("publishing the branch `{branch}` took more than {} s", NODE_PUBLISH_CEILING_MS / 1000)),
        }
    }

    /// A cloud delivery that owes pictures and brought none does not enter review.
    /// First round: back to the session with the reason. Second: off the cloud, to a
    /// machine with a browser, or parked when there is none. `true` = handled.
    fn send_back_for_pictures(&self, task_id: &str, name: &str) -> bool {
        let Some(got) = self.host.get_task(task_id) else { return false };
        let Some(task) = got.get("task").filter(|t| !t.is_null()) else { return false };
        let comments = array(&got, "comments");
        let words = visual_proof_ask::card_words(text(task, "text"), text(task, "description"), text(task, "bar"));
        if !visual_proof_ask::asks_visual_proof(&words) || cloud_visual_proof::returned_pictures(comments) {
            return false;
        }
        let again = self.ports.pictureless_rounds(comments) > 0;
        match self.send_back_round(task_id, name, task, again) {
            Ok(()) => true,
            Err(err) => {
                self.log_error(&format!("node: card {task_id} without pictures not sent back"), &err);
                false
            }
        }
    }

    fn send_back_round(&self, task_id: &str, name: &str, task: &Value, again: bool) -> Result<(), PortError> {
        if !again {
            self.host.release_and_emit(&requeue_args(task_id))?;
            return self.host.add_comment(&json!({ "taskId": task_id, "author": "system", "content": cloud_visual_proof::no_pictures_message() }));
        }
        let mut skipped = strings(task, "overflowSkipMachines");
        skipped.extend(text(task, "machineId").map(str::to_owned));
        let note = cloud_visual_proof::no_pictures_move_note(name);
        if self.host.picture_machine_exists(task, &skipped) == Some(false) {
            self.host.add_comment(&json!({ "taskId": task_id, "author": "system", "content": note }))?;
            self.park_node_card(task, &cloud_visual_proof::no_pictures_park_reason());
            return Ok(());
        }
        self.host.release_and_emit(&requeue_args(task_id))?;
        // Written here and not through `requeue_off_machine`: its sole-machine branch would keep the card on the cloud.
        let mut patch = json!({ "machineId": null });
        if let (false, Some(map)) = (skipped.is_empty(), patch.as_object_mut()) {
            let joined = skipped.into_iter().collect::<IndexSet<_>>().into_iter().collect::<Vec<_>>().join(",");
            map.insert("overflowSkip".into(), json!({ "machineId": joined, "until": js::iso_time(self.host.wall_ms() + cloud_visual_proof::NO_PICTURES_SKIP_MS) }));
        }
        let left = self.host.update(&json!({ "taskId": task_id, "actor": "agent", "by": "dispatcher", "patch": patch }))?;
        self.host.emit(&left);
        self.host.add_comment(&json!({ "taskId": task_id, "author": "system", "kind": "service", "content": note }))
    }

    /// The move to review (or back to the agent on a red). `park_when_spent`: a red
    /// that CI will certainly repeat never enters review once the refusals ran out.
    async fn conclude(self: &Rc<Self>, l: &Landing, red: Option<String>, park_when_spent: bool) {
        let task_id = l.task_id.as_str();
        let name = l.name.as_str();
        let red = red.filter(|r| !r.is_empty());
        let planted = &l.planted;
        let dispatch_error = l.dispatch_error.as_deref().filter(|e| !e.is_empty());
        if self.status_of(task_id) == "done" {
            return;
        }
        // Commits that are not on origin never reach review.
        if planted.planted && dispatch_error.is_none() {
            let refusal = self.publish_refusal(task_id, l.branch.as_deref()).await;
            if let (Some(refusal), Some(card)) = (refusal, self.card(task_id)) {
                return self.park_node_card(&card, &format!("La consegna del nodo «{name}» non è in review: {refusal}")); // allow-italian: card thread text
            }
        }
        let bounced = self.ports.node_pre_review_bounces(&self.comments(task_id));
        if let Some(red) = red.as_deref().filter(|_| bounced < MAX_AUTO_BOUNCES) {
            let sent_back = self.host.release_and_emit(&requeue_args(task_id)).and_then(|_| {
                let content = self.ports.node_pre_review_red_message(bounced + 1, red);
                self.host.add_comment(&json!({ "taskId": task_id, "author": "system", "content": content }))
            });
            match sent_back {
                Ok(()) => return,
                Err(err) => self.log_error(&format!("nodo: card {task_id} rossa non tornata all'agente"), &err), // allow-italian: dispatcher log
            }
        }
        if let (Some(red), true) = (&red, park_when_spent) {
            if let Some(card) = self.card(task_id) {
                return self.park_node_card(&card, &self.ports.node_pre_review_exhausted_reason(name, red));
            }
        }
        if l.cloud && planted.planted && dispatch_error.is_none() && self.send_back_for_pictures(task_id, name) {
            return;
        }
        let commit = planted.commit.as_deref().filter(|c| !c.is_empty());
        let report_commit = l.report_commit.as_deref();
        // A run with no branch blocks the machine for this repository and goes elsewhere, a few times.
        if !planted.planted
            && red.is_none()
            && commit.is_none()
            && report_commit.is_none_or(str::is_empty)
            && !dispatch_error.is_some_and(|e| self.ports.parse_cloud_weekly_limit(e).is_some_and(|l| !l.is_null()))
        {
            let got = self.host.get_task(task_id);
            let earlier = got
                .as_ref()
                .map(|g| array(g, "comments").iter().filter(|c| string(c, "author") == "system" && string(c, "content").starts_with(NO_BRANCH_REQUEUE_NOTE)).count())
                .unwrap_or(0);
            let card = got.and_then(|g| g.get("task").filter(|t| !t.is_null()).cloned());
            if let Some(card) = card.filter(|_| earlier < MAX_NO_BRANCH_REQUEUES) {
                if let Some(machine) = text(&card, "machineId") {
                    self.host.block_publish(machine, string(&card, "projectId"));
                }
                let requeued = self.host.release_and_emit(&requeue_args(task_id)).and_then(|_| {
                    let why = planted.reason.as_deref().unwrap_or("motivo non dichiarato"); // allow-italian: board comment text
                    let content = format!("{NO_BRANCH_REQUEUE_NOTE} «{name}» ({why}): la card torna in coda su un'altra macchina, e per questo repository il nodo resta escluso per un'ora."); // allow-italian: board comment text
                    self.host.add_comment(&json!({ "taskId": task_id, "author": "system", "content": content }))
                });
                match requeued {
                    Ok(()) => return,
                    Err(err) => self.log_error(&format!("nodo: card {task_id} senza ramo non rimessa in coda"), &err), // allow-italian: dispatcher log
                }
            }
        }
        let reason = if planted.planted {
            format!("Consegnato dal nodo «{name}»: il ramo è arrivato in questo checkout.") // allow-italian: board comment text
        } else {
            let why = planted.reason.as_deref().unwrap_or("motivo non dichiarato"); // allow-italian: board comment text
            format!("Consegnato dal nodo «{name}», ma il ramo non è arrivato: {why}.") // allow-italian: board comment text
        };
        let tip = planted.commit.as_deref().or(report_commit);
        // A planted branch asks nobody anything: the next move is a line of the note.
        let args = if planted.planted {
            let next = "Da qui l'atterraggio è quello di sempre: guarda il diff e approva, oppure rimandala indietro."; // allow-italian: board comment text
            json!({ "taskId": task_id, "reason": format!("{reason} {next}"), "quietReason": true, "deliveredTip": tip })
        } else {
            let next = "Il lavoro è sul nodo, non qui: sistema quello che manca e rimanda indietro la card per farla riconsegnare."; // allow-italian: board comment text
            json!({ "taskId": task_id, "reason": reason, "nextMove": next, "quietReason": true, "deliveredTip": tip })
        };
        let delivered = match self.host.deliver_to_review_by_system(&args) {
            Ok(delivered) => delivered,
            Err(err) => return self.log_error(&format!("nodo: consegna in review non riuscita per {task_id}"), &err), // allow-italian: dispatcher log
        };
        if l.delegated {
            // Audit never blocks delivery.
            let _ = self.host.record_delegated_phase(&json!({ "taskId": task_id, "phase": "completed", "outcome": "review" }));
        }
        self.host.emit(&delivered);
        self.fire_deliver_hook(&delivered, &l.machine_id, report_commit, &l.node_comments);
        // A node that closed on an error gets its code back after the review rewrote the chip.
        if let Some(error) = dispatch_error {
            let state = delivered.get("dispatchState").and_then(Value::as_str).unwrap_or("needs_input");
            let chip = self.host.set_dispatch_state(&json!({ "taskId": task_id, "state": state, "error": error }));
            self.emit_result(chip, &format!("nodo: errore non specchiato su {task_id}")); // allow-italian: dispatcher log
        }
        // Only a card that waits on a person rings (`awaitsHuman`).
        if string(&delivered, "status") == "review" && string(&delivered, "stage") != "ci" {
            self.host.broadcast(&json!({
                "type": "task:review-ready",
                "projectId": delivered.get("projectId"),
                "taskId": delivered.get("id"),
                "taskTitle": text(&delivered, "text").unwrap_or("Task"),
                "reason": "system-delivered",
            }));
        }
        // A run that closed on an error is never measured for a land of its own.
        if planted.planted && dispatch_error.is_none() {
            if let Some(measure) = self.host.measure_delivery(task_id) {
                let (host, task_id) = (self.host.clone(), task_id.to_owned());
                tokio::task::spawn_local(async move {
                    if let Err(err) = measure.await {
                        host.log(&format!("nodo: misura della consegna {task_id} fallita"), Some(&err.message)); // allow-italian: dispatcher log
                    }
                });
            }
        }
    }

    /// The commit the board added is empty: the delivery is that one, with the numbers it had.
    fn record_declared_tip(&self, task_id: &str, branch: &str, tip: &str) {
        let card = self.card(task_id).unwrap_or(Value::Null);
        let stat = json!({ "filesChanged": card["deliveryFilesChanged"], "insertions": card["deliveryInsertions"], "deletions": card["deliveryDeletions"] });
        if let Err(err) = self.host.record_delivery(&json!({ "taskId": task_id, "branch": branch, "commit": tip, "stat": node_stat(Some(&stat)) })) {
            self.log_error(&format!("nodo: consegna non registrata su {task_id}"), &err); // allow-italian: dispatcher log
        }
    }

    /// The checks before review and the move to it: the end of every landing.
    pub(super) async fn finish_landing(self: &Rc<Self>, mut l: Landing) {
        let task_id = l.task_id.clone();
        let checked = l.fresh && l.planted.planted && l.dispatch_error.as_deref().is_none_or(str::is_empty);
        // A planted branch with no `Req:`/`Change:` gets the one it speaks for, or goes back to the agent
        // (KANBAN-WORK-REF-01). A check that cannot run lets it through.
        let branch = l.branch.clone().filter(|b| !b.is_empty());
        if let Some(branch) = branch.filter(|_| checked && self.host.has_work_ref_check()) {
            let answer = self.host.work_ref_before_review(&task_id, &branch).await.unwrap_or_else(|err| {
                self.log_error(&format!("nodo: controllo work-ref di {task_id} fallito"), &err); // allow-italian: dispatcher log
                None
            });
            match answer {
                Some(WorkRefAnswer::Refused(missing)) if !missing.is_empty() => return self.conclude(&l, Some(missing), true).await,
                Some(WorkRefAnswer::Declared { tip }) => {
                    self.record_declared_tip(&task_id, &branch, &tip);
                    l.planted.commit = Some(tip);
                }
                _ => {}
            }
        }
        if !(checked && self.host.has_measure_red()) {
            return self.conclude(&l, None, false).await;
        }
        // Detached: the measure lasts minutes and the poll has other runs to read.
        self.measuring.borrow_mut().insert(task_id.clone());
        let measured_run = self.host.node_run_of(&task_id);
        let ceiling = self.host.measure_ceiling_ms().unwrap_or(MEASURE_BEFORE_REVIEW_CEILING_MS);
        // The ceiling starts when the meter gives the measure its slot.
        let (started, start) = oneshot::channel::<()>();
        let measure = self.host.measure_delivery_red(&task_id, ceiling, Box::new(move || {
            let _ = started.send(());
        }));
        let lane = self.clone();
        tokio::task::spawn_local(async move {
            let timed_out = async {
                if start.await.is_err() {
                    std::future::pending::<()>().await;
                }
                tokio::time::sleep(Duration::from_millis(ceiling.max(0) as u64)).await;
            };
            let red = tokio::select! {
                biased;
                answer = measure => answer.unwrap_or_else(|err| {
                    lane.log_error(&format!("nodo: misura prima della review fallita per {task_id}"), &err); // allow-italian: dispatcher log
                    Value::Null
                }),
                () = timed_out => {
                    lane.log(&format!("nodo: misura prima della review di {task_id} oltre il tetto, si procede senza")); // allow-italian: dispatcher log
                    Value::Null
                }
            };
            if red == Value::Bool(false) {
                lane.log(&format!("nodo: misura di {task_id} già in corso, si procede senza")); // allow-italian: dispatcher log
            }
            // The card moved while the measure ran: the verdict is stale.
            let same = lane.status_of(&task_id) == "in_progress"
                && lane.host.node_run_of(&task_id) == measured_run
                && !lane.has_slot(&task_id)
                && !lane.launch_pending(&task_id);
            if same {
                lane.conclude(&l, red.as_str().map(str::to_owned), false).await;
            } else {
                lane.log(&format!("nodo: verdetto della misura di {task_id} scartato, la card non è più com'era")); // allow-italian: dispatcher log
            }
            lane.measuring.borrow_mut().shift_remove(&task_id);
        });
    }
}
