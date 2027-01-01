//! The life of a remote run after its launch: one poll per slot, the mirror of
//! the node's card, burial, cancellation and the retirement of old runs.

use std::collections::HashSet;
use std::rc::Rc;

use serde_json::{json, Value};
use topics_server_core::js;

use super::*;
use crate::core::parse_iso;
use crate::remote_node_empty::{leave_unfit_node, merge_requires};
use crate::support::{js_trim, utf16_prefix};

const NODE_BURIED_NOTE: &str = "La corsa sul nodo non risponde più"; // allow-italian: card thread text
const NODE_LOST_NOTE: &str = "Corsa sul nodo persa"; // allow-italian: card thread text
const NODE_OLD_MIRROR_NOTE: &str = "La corsa sul nodo era la copia della consegna precedente"; // allow-italian: card thread text
const NODE_COMMENT_NOTE: &str = "Il tuo commento è arrivato alla corsa nuova"; // allow-italian: card thread text

/// What a node made of the closing of one of its mirrors.
enum Mirror {
    /// Closed, or already gone.
    Gone,
    Refused,
    Unanswered,
}

/// An agent's signature on the node: bare `agent` or `agent:<id>`.
fn is_agent_author(author: &str) -> bool {
    author == "agent" || author.starts_with("agent:")
}

/// Only a plain id survives after `agent:`.
fn bound_agent_author(author: &str) -> &str {
    let plain = author.strip_prefix("agent:").is_some_and(|id| (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
    if plain { author } else { "agent" }
}

/// `path.posix.basename`.
fn basename(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or_default()
}

/// `/^\s*in attesa/i`, then what follows `in attesa:?\s*`.
fn declared_wait(content: &str) -> Option<&str> {
    let start = content.trim_start_matches(crate::support::is_js_space);
    let head = start.get(..9)?;
    if !head.eq_ignore_ascii_case("in attesa") {
        return None;
    }
    let rest = start.get(9..)?;
    Some(rest.strip_prefix(':').unwrap_or(rest))
}

fn is_parked(card: Option<&Value>) -> bool {
    card.is_some_and(|c| string(c, "status") == "backlog" || string(c, "dispatchState") == "stopped")
}

pub(super) struct Mirrored {
    pub(super) media: Vec<String>,
    missing: Vec<String>,
    retry: Vec<String>,
}

impl RemoteNodeLane {
    /// The burial of a remote run, in place of the local turn accounting. `node` is `RunSlot.node`.
    pub fn bury_run(&self, task_id: &str, node: &Value) {
        let (machine_id, run_id) = (string(node, "machineId"), string(node, "runId"));
        let name = self.node_name(machine_id);
        self.log(&format!("nodo: corsa {run_id} su «{name}» sepolta dopo {NODE_DEAD_POLLS} giri falliti di fila (task {task_id})")); // allow-italian: dispatcher log
        self.ports.breaker_failure("hang", machine_id);
        // A card already in review, done or archived is never requeued.
        let closed = self.card(task_id).is_some_and(|c| self.host.is_archived(task_id) || matches!(string(&c, "status"), "review" | "done"));
        if closed {
            let content = format!("{NODE_LOST_NOTE}: «{name}» non ha risposto a {NODE_DEAD_POLLS} giri consecutivi e la card era già chiusa. Nessuna ripartenza."); // allow-italian: card thread text
            let _ = self.service_comment(task_id, &content, Some(NODE_LOST_NOTE));
            if let Err(err) = self.host.release_and_emit(&json!({ "taskId": task_id, "requeue": false, "keepStatus": true })) {
                self.log_error(&format!("nodo: la corsa persa di {task_id} non si è chiusa"), &err); // allow-italian: dispatcher log
            }
            return;
        }
        let content = format!("{NODE_BURIED_NOTE}: «{name}» non ha risposto a {NODE_DEAD_POLLS} giri consecutivi. Rimetto la card in coda col tentativo rimborsato. La corsa di là potrebbe essere ancora viva: viene cancellata prima che ne parta una nuova."); // allow-italian: card thread text
        let _ = self.service_comment(task_id, &content, Some(NODE_BURIED_NOTE));
        if let Err(err) = self.host.release_and_emit(&requeue_args(task_id)) {
            self.log_error(&format!("nodo: la card {task_id} non è tornata in coda dopo la sepoltura"), &err); // allow-italian: dispatcher log
        }
    }

    /// The work clock of a card that runs elsewhere, from what the run reports:
    /// no turn opens here for it. Before the mirror on purpose: the first
    /// estimate asks for a card nobody has worked on yet, and the mirror writes
    /// the tokens the run already spent.
    fn keep_remote_clock(&self, task_id: &str, report: &Value) {
        let archived = report.get("archived").and_then(Value::as_bool).unwrap_or(false);
        let at_work = string(report, "status") == "in_progress" && string(report, "dispatchState") == CHIP_WORKING && !archived;
        let done = if !at_work {
            let alive = report.get("aliveAt").and_then(Value::as_f64).map(|ms| ms as i64);
            self.host.stop_work(task_id, alive)
        } else if self.card(task_id).is_some_and(|c| !string(&c, "workSince").is_empty()) {
            // `went_on`: this server may have been away, the run was not.
            self.host.book_work(task_id, true).map(|_| None::<Value>)
        } else {
            self.host.start_work(task_id)
        };
        match done {
            Ok(Some(card)) => self.host.emit(&card),
            Ok(None) => {}
            Err(err) => self.log_error(&format!("node: work clock of {task_id} not kept"), &err),
        }
    }

    pub(super) async fn mirrored_media(&self, task_id: &str, node: &NodeSlot, comment: &Value) -> Mirrored {
        let mut out = Mirrored { media: Vec::new(), missing: Vec::new(), retry: Vec::new() };
        let paths = strings(comment, "media");
        if paths.is_empty() || !self.host.has_client() || !self.ports.has_fetch_media() || !self.host.has_media_save() {
            return out;
        }
        let comment_id = string(comment, "id");
        for node_path in paths {
            let mut input = node.call();
            if let Some(map) = input.as_object_mut() {
                map.insert("path".into(), node_path.as_str().into());
            }
            match self.ports.fetch_media(&input).await {
                // Gone for good: the comment lands without it.
                Ok(None) => out.missing.push(node_path),
                Ok(Some(bytes)) => match self.host.save_node_media(task_id, comment_id, &node_path, &bytes).filter(|p| !p.is_empty()) {
                    Some(local) => out.media.push(local),
                    None => out.retry.push(node_path),
                },
                Err(err) => {
                    self.log_error(&format!("nodo: allegato {node_path} del commento {comment_id} non scaricato su {task_id}"), &err); // allow-italian: dispatcher log
                    out.retry.push(node_path);
                }
            }
        }
        out
    }

    async fn mirror_node_report(&self, task_id: &str, node: &mut NodeSlot, report: &Value) {
        let Some(got) = self.host.get_task(task_id) else { return };
        let card = got.get("task").cloned().unwrap_or(Value::Null);
        // What the node's agent declared the card needs is true of the card.
        if let Some(reported) = self.node_needs(node, report).and_then(|n| n.reported).filter(|r| !r.is_empty()) {
            let declared = strings(&card, "requires");
            let requires = merge_requires(Some(&declared), &reported);
            if requires.join(",") != declared.join(",") {
                let updated = self.host.update(&json!({ "taskId": task_id, "actor": "agent", "by": "dispatcher", "patch": { "requires": requires } }));
                self.emit_result(updated, &format!("node: requires not mirrored on {task_id}"));
            }
        }
        if let Some(state) = text(report, "dispatchState").filter(|s| card.get("dispatchState").and_then(Value::as_str) != Some(*s)) {
            let chip = self.host.set_dispatch_state(&json!({ "taskId": task_id, "state": state }));
            self.emit_result(chip, &format!("nodo: chip non specchiato su {task_id}")); // allow-italian: dispatcher log
        }
        // Absolute floors: the same report twice moves nothing.
        if let Some(usage) = report.get("usage").filter(|u| u.is_object()) {
            let positive = |key: &str| usage.get(key).and_then(Value::as_f64).is_some_and(|n| n > 0.0);
            if positive("tokens") || positive("costCents") {
                let mut args = json!({ "taskId": task_id });
                if let Some(map) = args.as_object_mut() {
                    for key in ["tokens", "cacheReadTokens", "costCents"] {
                        if let Some(value) = usage.get(key) {
                            map.insert(key.into(), value.clone());
                        }
                    }
                }
                self.emit_result(self.host.raise_agent_usage(&args), &format!("nodo: consumo non specchiato su {task_id}")); // allow-italian: dispatcher log
            }
        }
        let comments = array(report, "comments");
        if !node.primed {
            // The first report carries the node's own "mirrored from us" note.
            node.primed = true;
            node.seen.extend(comments.iter().filter_map(|c| text(c, "id")).map(str::to_owned));
            return;
        }
        let anchored: HashSet<&str> = array(&got, "comments").iter().filter_map(|c| text(c, "messageId")).collect();
        for c in comments {
            let Some(id) = text(c, "id") else { continue };
            if node.seen.contains(id) || anchored.contains(id) {
                continue;
            }
            let author = string(c, "author");
            let from_agent = is_agent_author(author);
            let mirrored = self.mirrored_media(task_id, node, c).await;
            let mut gave_up = Vec::new();
            if !mirrored.retry.is_empty() {
                let tries = node.media_retries.get(id).copied().unwrap_or(0) + 1;
                if tries < NODE_MEDIA_RETRY_POLLS {
                    node.media_retries.insert(id.to_owned(), tries);
                    continue;
                }
                gave_up = mirrored.retry;
            }
            node.media_retries.remove(id);
            let absent: Vec<&str> = mirrored.missing.iter().chain(&gave_up).map(|p| basename(p)).collect();
            let original = string(c, "content");
            let content = if absent.is_empty() {
                original.to_owned()
            } else {
                let which = if absent.len() == 1 { "questo allegato" } else { "questi allegati" }; // allow-italian: card thread text
                format!("{original}\n\n_Il nodo non ha più {which}: {}._", absent.join(", ")) // allow-italian: card thread text
            };
            // The agent keeps its voice; the node's own machinery stays bookkeeping.
            let kind = match string(c, "kind") {
                "delivery" => "delivery",
                "comment" if from_agent => "comment",
                _ => "service",
            };
            let mut args = json!({
                "taskId": task_id,
                "author": if from_agent { bound_agent_author(author) } else { "system" },
                "kind": kind,
                "content": content,
                "messageId": id,
            });
            if let (false, Some(map)) = (mirrored.media.is_empty(), args.as_object_mut()) {
                map.insert("media".into(), json!(mirrored.media));
            }
            match self.host.add_comment(&args) {
                Ok(()) => {
                    node.seen.insert(id.to_owned());
                }
                Err(err) => self.log_error(&format!("nodo: commento {id} non specchiato su {task_id}"), &err), // allow-italian: dispatcher log
            }
        }
    }

    /// A person wrote after the brief was cut: the run is cancelled and the card
    /// requeued, so the new brief carries the comment (`node-late-comment.ts`).
    ///
    /// `answers_wait`: or answers this node cannot take into the live run.
    async fn requeue_for_late_comment(&self, task_id: &str, node: &NodeSlot, answers_wait: bool) -> bool {
        let got = self.host.get_task(task_id).unwrap_or(Value::Null);
        let late = || node.briefed_at.as_deref().filter(|b| !b.is_empty()).is_some_and(|at| self.ports.has_late_person_comment(array(&got, "comments"), at));
        // A delegated run would be relaunched with the same brief.
        if node.delegation.is_some() || !(answers_wait || late()) {
            return false;
        }
        // Stop is a standing decision.
        if is_parked(got.get("task").filter(|t| !t.is_null())) {
            return false;
        }
        if let Err(err) = self.ports.cancel_run(&node.call()).await {
            self.log_error(&format!("nodo: la corsa {} non si è cancellata dopo un commento", node.run_id), &err); // allow-italian: dispatcher log
            return false;
        }
        // The card may have moved to a new run while the cancel was in the air.
        if self.slot(task_id).and_then(|s| s.node).is_none_or(|n| n.run_id != node.run_id) {
            return false;
        }
        self.forget_node_run(task_id);
        self.host.delete_slot(task_id);
        let after = self.card(task_id);
        if !after.as_ref().is_some_and(|c| string(c, "status") == "in_progress") || is_parked(after.as_ref()) {
            return false;
        }
        self.comment_requeued.borrow_mut().insert(task_id.to_owned());
        if let Err(err) = self.host.release_and_emit(&requeue_args(task_id)) {
            self.log_error(&format!("nodo: la card {task_id} non è tornata in coda dopo un commento"), &err); // allow-italian: dispatcher log
        }
        true
    }

    /// One service note per replaced run, on the replacement slot.
    pub(super) fn write_late_comment_note(&self, task_id: &str) {
        if self.comment_requeued.borrow_mut().remove(task_id) {
            let _ = self.service_comment(task_id, &format!("{NODE_COMMENT_NOTE}."), Some(NODE_COMMENT_NOTE));
        }
    }

    /// Is this report the previous round's delivery coming back?
    fn is_previous_delivery(&self, task_id: &str, report: &Value) -> bool {
        let comments = self.comments(task_id);
        let anchored: HashSet<&str> = comments.iter().filter_map(|c| text(c, "messageId")).collect();
        array(report, "comments").iter().any(|c| string(c, "kind") == "delivery" && anchored.contains(string(c, "id")))
    }

    /// Cancel the old mirror and requeue. `false` = the cancel did not go through.
    async fn retire_previous_mirror(&self, task_id: &str, node: &NodeSlot) -> bool {
        if let Err(err) = self.ports.cancel_run(&node.call()).await {
            self.log_error(&format!("nodo: la copia vecchia {} non si è cancellata", node.run_id), &err); // allow-italian: dispatcher log
            return false;
        }
        self.forget_node_run(task_id);
        self.host.delete_slot(task_id);
        let content = format!("{NODE_OLD_MIRROR_NOTE} (il nodo la conservava): l'ho cancellata, la card riparte da capo con la discussione di adesso."); // allow-italian: card thread text
        let _ = self.service_comment(task_id, &content, Some(NODE_OLD_MIRROR_NOTE));
        if let Err(err) = self.host.release_and_emit(&requeue_args(task_id)) {
            self.log_error(&format!("nodo: la card {task_id} non è tornata in coda dopo la copia vecchia"), &err); // allow-italian: dispatcher log
        }
        true
    }

    /// The cloud answered with its weekly limit: hold it, and requeue a run that
    /// brought no branch off the cloud. `true` when the card was requeued.
    fn stop_on_weekly_limit(&self, task_id: &str, report: &Value, task: Option<&Value>) -> bool {
        let texts = [text(report, "reason"), text(report, "dispatchError")]
            .into_iter()
            .chain(array(report, "comments").iter().map(|c| text(c, "content")));
        let Some(limit) = texts.flatten().find_map(|t| self.ports.parse_cloud_weekly_limit(t).filter(|l| !l.is_null())) else { return false };
        let reason = string(&limit, "reason");
        let until = limit.get("untilMs").and_then(Value::as_i64).unwrap_or(0);
        // One login out of quota is not the cloud out of quota.
        let mut other_account_left = false;
        if let Some(account) = text(report, "account").filter(|_| self.host.has_client()) {
            match self.ports.block_cloud_account(account, reason, until) {
                Ok(left) => other_account_left = left,
                Err(err) => self.log_error("nodo: account cloud non bloccato", &err), // allow-italian: dispatcher log
            }
        }
        if !other_account_left {
            let hold = json!({ "untilMs": until, "window": "seven_day", "reason": reason, "provider": "claude-cloud" });
            if let Err(err) = self.ports.set_provider_hold(&hold) {
                self.log_error("nodo: fermo del limite settimanale non registrato", &err); // allow-italian: dispatcher log
            }
        }
        // A card put on the cloud by hand stays in review with the message.
        if text(report, "deliveryBranch").is_some() || task.is_none_or(|t| text(t, "overflowedAt").is_none()) {
            return false;
        }
        self.host.delete_slot(task_id);
        let iso = js::iso_time(until);
        self.log(&format!("nodo: {task_id} tornata in coda, limite settimanale del cloud fino a {iso}")); // allow-italian: dispatcher log
        let next = if other_account_left {
            "Rimetto la card in coda: riparte sul prossimo account del Cloud." // allow-italian: card thread text
        } else {
            "Rimetto la card in coda: finché dura il fermo va sul PC o sul Mac." // allow-italian: card thread text
        };
        let when = iso.get(..16).unwrap_or(&iso).replacen('T', " ", 1);
        self.requeue_off_machine(task_id, &format!("Il Cloud ha risposto col limite settimanale del piano Claude (riprende {when} UTC). {next}"), None, None, MODEL_SKIP_MS); // allow-italian: card thread text
        true
    }

    /// One poll per remote slot: the whole life signal of a remote run.
    pub async fn poll(self: &Rc<Self>) {
        if !self.host.has_client() {
            return;
        }
        for (task_id, seen_slot) in self.slots() {
            let slot = self.slot(&task_id).filter(|s| s.run_id == seen_slot.run_id).unwrap_or(seen_slot);
            let Some(mut node) = slot.node else { continue };
            self.poll_one(&task_id, slot.run_id, &mut node).await;
            self.keep_node(&task_id, &node);
        }
        // Never awaited: a mute node must not hold the poll.
        if !self.mirror_sweeping.replace(true) {
            let lane = self.clone();
            tokio::task::spawn_local(async move {
                lane.retire_closed_mirrors().await;
                lane.retire_forgotten_mirrors().await;
                lane.mirror_sweeping.set(false);
            });
        }
    }

    async fn poll_one(self: &Rc<Self>, task_id: &str, run_no: u64, node: &mut NodeSlot) {
        // A card closed while its run was alive.
        if self.status_of(task_id) == "done" {
            return self.retire_done_run(task_id, node).await;
        }
        if node.cancel_pending {
            self.cancel_task(task_id).await;
            return;
        }
        let task = self.card(task_id);
        let delegated = task.as_ref().and_then(|t| text(t, "delegatedStartCapabilityId")).is_some();
        if delegated && self.host.delegated_policy_for_task(task_id).is_none() {
            self.cancel_task(task_id).await;
            return;
        }
        // Back to todo/backlog by hand, or moved off this node: cancel and free the slot.
        if let Some(t) = &task {
            let status = string(t, "status");
            let left = status == "in_progress"
                && !t.get("archived").and_then(Value::as_bool).unwrap_or(false)
                && t.get("machineId").and_then(Value::as_str) != Some(node.machine_id.as_str())
                && !self.launch_pending(task_id);
            if status == "todo" || status == "backlog" || left {
                self.host.delete_slot(task_id);
                match self.ports.cancel_run(&node.call()).await {
                    Ok(()) => self.forget_node_run(task_id),
                    Err(err) => self.log_error(&format!("nodo: la corsa {} di {task_id} non si è cancellata dopo il cambio di stato o di nodo", node.run_id), &err), // allow-italian: dispatcher log
                }
                return;
            }
        }
        let report = match self.ports.read_run(&node.call()).await {
            Ok(report) => report,
            Err(err) => {
                // The account is the problem: parked only after a few in a row.
                let account = matches!(err.reason.as_deref(), Some("cloud_setup" | "cloud_account"));
                match &task {
                    Some(task) if account => {
                        node.setup_fails += 1;
                        if node.setup_fails >= NODE_SETUP_POLLS {
                            if self.slot(task_id).is_some_and(|s| s.run_id == run_no) {
                                self.host.delete_slot(task_id);
                                let name = self.node_name(&node.machine_id);
                                self.park_node_card(task, &self.cloud_setup_reason(&name, &err.message));
                            }
                            return;
                        }
                    }
                    _ => node.setup_fails = 0,
                }
                node.fails += 1;
                self.log_error(&format!("nodo: giro fallito per {task_id} ({}/{NODE_DEAD_POLLS})", node.fails), &err); // allow-italian: dispatcher log
                return;
            }
        };
        // A report for a run this dispatcher no longer owns is dropped.
        if !self.slot(task_id).is_some_and(|s| s.run_id == run_no && s.node.is_some_and(|n| n.run_id == node.run_id)) {
            return;
        }
        // Closed while `readRun` was in the air.
        if self.status_of(task_id) == "done" {
            return self.retire_done_run(task_id, node).await;
        }
        let status = string(&report, "status").to_owned();
        // A cloud wait keeps the pushed branch: recorded before anything can requeue the card.
        if status == "todo" && string(&report, "dispatchState") == CHIP_WAITING && node.base_url.starts_with("claude-cloud://") {
            if let Some(branch) = text(&report, "deliveryBranch") {
                if let Err(err) = self.host.set_delivery_branch(task_id, branch) {
                    self.log_error(&format!("node: waiting branch {branch} not kept on {task_id}"), &err);
                }
            }
        }
        let starts_over = status != "review" && self.hand_over_answers(task_id, node).await == Some("no_road");
        if status != "review" && self.requeue_for_late_comment(task_id, node, starts_over).await {
            return;
        }
        node.fails = 0;
        node.setup_fails = 0;
        self.ports.breaker_success("hang", &node.machine_id);
        if !node.primed && status == "review" && self.is_previous_delivery(task_id, &report) {
            if self.retire_previous_mirror(task_id, node).await {
                return;
            }
            node.retire_fails += 1;
            if node.retire_fails >= NODE_RETIRE_TRIES {
                if let Some(task) = &task {
                    self.host.delete_slot(task_id);
                    let name = self.node_name(&node.machine_id);
                    self.park_node_card(task, &format!("Il nodo «{name}» ha ancora la copia della consegna precedente e non la cancella: cancellala là, poi rimetti la card in coda.")); // allow-italian: card thread text
                }
            }
            return;
        }
        // The engine reads `fails` while the mirror awaits.
        self.keep_node(task_id, node);
        self.keep_remote_clock(task_id, &report);
        self.mirror_node_report(task_id, node, &report).await;
        self.mirror_node_questions(task_id, node, &report).await;
        let running = task.as_ref().filter(|t| string(t, "status") == "in_progress");
        let chip = string(&report, "dispatchState");
        // The agent on the node declared a wait: apply it here as a local turn would.
        if let Some(task) = running {
            if !self.host.is_archived(task_id) && status == "todo" && chip == CHIP_WAITING {
                let why = text(&report, "reason")
                    .map(|reason| utf16_prefix(js_trim(reason), 300))
                    .filter(|why| !why.is_empty())
                    .or_else(|| {
                        array(&report, "comments")
                            .iter()
                            .rev()
                            .find_map(|c| declared_wait(string(c, "content")))
                            .map(|rest| utf16_prefix(js_trim(rest), 300))
                            .filter(|why| !why.is_empty())
                    })
                    .unwrap_or_else(|| "attesa dichiarata dall'agente sul nodo".to_owned()); // allow-italian: card chip text
                self.host.delete_slot(task_id);
                self.forget_node_run(task_id);
                if let Err(err) = self.host.close_node_run(task_id) {
                    self.log_error(&format!("nodo: corsa di {task_id} non chiusa"), &err); // allow-italian: dispatcher log
                }
                // A wait for another machine is not a wait.
                let fresh = self.card(task_id).unwrap_or_else(|| task.clone());
                let needs = self.node_needs(node, &report);
                let name = self.node_name(&node.machine_id);
                match leave_unfit_node(self.host.empty_run_host().as_ref(), &fresh, &name, needs.as_ref()) {
                    Ok(Some(_)) => {}
                    Ok(None) => {
                        if let Err(err) = self.host.defer_wait(task_id, &why, report["waitMinutes"].as_i64(), "agent") {
                            self.log_error(&format!("nodo: attesa dichiarata di {task_id} non applicata"), &err); // allow-italian: dispatcher log
                        }
                    }
                    Err(err) => self.log_error(&format!("nodo: attesa dichiarata di {task_id} non applicata"), &err), // allow-italian: dispatcher log
                }
                return;
            }
        }
        // The node parked the run itself: it never comes back.
        if let Some(task) = running {
            if !self.host.is_archived(task_id) && status == "backlog" && (chip == "failed" || chip == CHIP_BLOCKED) {
                self.host.delete_slot(task_id);
                self.forget_node_run(task_id);
                let why = text(&report, "reason").or_else(|| text(&report, "dispatchError")).unwrap_or("nessun motivo riportato"); // allow-italian: card thread text
                let unavailable = self.ports.is_model_unavailable(why);
                let name = self.node_name(&node.machine_id);
                if unavailable
                    && self.requeue_off_machine(task_id, &format!("Il nodo «{name}» non ha il modello di questa card. La rimetto in coda: parte su un'altra macchina."), None, Some(&node.machine_id), MODEL_SKIP_MS) // allow-italian: card thread text
                {
                    return;
                }
                self.park_node_card(task, &format!("Il nodo «{name}» ha parcheggiato la corsa: {why}")); // allow-italian: card thread text
                return;
            }
        }
        // A run that answers and never moves.
        let now = self.host.now_ms();
        let launched_at = task.as_ref().and_then(|t| text(t, "inProgressAt")).and_then(parse_iso);
        let observed = self.ports.observe_run(&node.stall, &report, now, launched_at);
        node.stall = observed.get("watch").cloned().unwrap_or(Value::Null);
        let stalled = observed.get("stalled").and_then(Value::as_bool).unwrap_or(false);
        // Work stealing: an overflow card queued on the node too long.
        let stolen = status == "todo"
            && chip == "queued"
            && task.as_ref().is_some_and(|t| {
                text(t, "overflowedAt").is_some()
                    && text(t, "inProgressAt").and_then(parse_iso).is_some_and(|since| self.host.now_ms() - since >= STEAL_AFTER_MS)
                    && {
                        let mut skip = strings(t, "overflowSkipMachines");
                        skip.push(node.machine_id.clone());
                        self.host.seat_elsewhere(t, &skip) == Some(true)
                    }
            });
        if (stalled || stolen) && running.is_some() && !self.host.is_archived(task_id) {
            match self.ports.cancel_run(&node.call()).await {
                Ok(()) => self.forget_node_run(task_id),
                Err(err) => {
                    self.log_error(&format!("nodo: la corsa {} di {task_id} non si è cancellata", node.run_id), &err); // allow-italian: dispatcher log
                    // A queued run that did not cancel would start on the node too.
                    if !stalled {
                        return;
                    }
                }
            }
            self.host.delete_slot(task_id);
            if let Err(err) = self.host.close_node_run(task_id) {
                self.log_error(&format!("nodo: corsa di {task_id} non chiusa"), &err); // allow-italian: dispatcher log
            }
            let name = self.node_name(&node.machine_id);
            let note = if stolen {
                format!("La card era in coda sul nodo «{name}» da oltre {} minuti mentre un'altra macchina ha posto. La rimetto in coda col tentativo rimborsato: parte dove c'è posto.", STEAL_AFTER_MS / 60_000) // allow-italian: card thread text
            } else {
                format!("La corsa sul nodo «{name}» risponde ma non si muove da oltre {} ore (stato «{status}»). La chiudo e rimetto la card in coda col tentativo rimborsato: riparte su un'altra macchina.", NODE_STALL_MS / 3_600_000) // allow-italian: card thread text
            };
            self.requeue_off_machine(task_id, &note, None, Some(&node.machine_id), MODEL_SKIP_MS);
            return;
        }
        if status != "review" || self.stop_on_weekly_limit(task_id, &report, task.as_ref()) {
            return;
        }
        // Review with no branch and no error may be between the node's two writes.
        if text(&report, "deliveryBranch").is_none() && text(&report, "reason").is_none() && text(&report, "dispatchError").is_none() {
            node.review_without_branch += 1;
            if node.review_without_branch < NODE_BRANCH_GRACE_POLLS {
                return;
            }
        }
        self.land_node_delivery(task_id, node, &report).await;
    }

    /// The run of a card already done. A node that cannot be reached does not keep the slot.
    pub(super) async fn retire_done_run(&self, task_id: &str, node: &NodeSlot) {
        if self.host.has_client() {
            if let Err(err) = self.ports.cancel_run(&node.call()).await {
                self.log_error(&format!("node: run {} of the done card {task_id} was not cancelled", node.run_id), &err);
            }
        }
        self.host.delete_slot(task_id);
        self.forget_node_run(task_id);
        if let Err(err) = self.host.release_and_emit(&json!({ "taskId": task_id, "requeue": false })) {
            self.log_error(&format!("node: done card {task_id} was not released"), &err);
        }
    }

    /// The owner's token, or the delegated one with the owner's as fallback.
    fn retire_token(&self, machine_id: &str, policy: Option<&Value>) -> Option<String> {
        policy
            .and_then(|p| self.ports.delegated_token_of(machine_id, string(p, "id")))
            .or_else(|| self.ports.token_of(machine_id))
            .filter(|s| !s.is_empty())
    }

    /// Retires the run a card left on its node; `false` = the card must stay there.
    pub async fn retire_previous_run(&self, task: &Value) -> bool {
        let id = string(task, "id");
        let Some(previous) = self.host.node_run_of(id).filter(|p| !p.is_empty()) else { return true };
        let (true, Some(machine_id)) = (self.host.has_client(), text(task, "machineId")) else { return false };
        let base_url = self.ports.base_url_of(machine_id).filter(|s| !s.is_empty());
        let policy = text(task, "delegatedStartCapabilityId").and_then(|_| self.host.delegated_policy_for_task(id));
        let (Some(base_url), Some(token)) = (base_url, self.retire_token(machine_id, policy.as_ref())) else { return false };
        let call = node_call(&base_url, &token, &previous, policy.as_ref().map(delegation_of).as_ref());
        if let Err(err) = with_timeout(self.ports.cancel_run(&call), MIRROR_CANCEL_TIMEOUT_MS).await {
            if !(err.node && err.status == Some(404)) {
                self.log_error(&format!("node: run {previous} of card {id} not retired, the card stays on its node"), &err);
                return false;
            }
        }
        self.forget_node_run(id);
        true
    }

    /// Mirrors left open on the node by done or archived cards.
    async fn retire_closed_mirrors(&self) {
        if !self.host.has_client() {
            return;
        }
        let rows = match self.host.retired_node_runs() {
            Ok(rows) => rows,
            Err(err) => return self.log_error("node: retired mirrors not read", &err),
        };
        // A mute node is skipped for the rest of the round.
        let mut silent: HashSet<String> = HashSet::new();
        for row in rows {
            let (task_id, run_id) = (string(&row, "taskId"), string(&row, "runId"));
            if self.has_slot(task_id) || self.launch_pending(task_id) || self.proving.borrow().contains(task_id) {
                continue;
            }
            let Some(machine_id) = text(&row, "machineId") else {
                self.forget_node_run(task_id);
                continue;
            };
            if silent.contains(machine_id) || self.mirror_refused_until.borrow().get(run_id).copied().unwrap_or(0) > self.host.now_ms() {
                continue;
            }
            let base_url = self.ports.base_url_of(machine_id).filter(|s| !s.is_empty());
            let policy = text(&row, "capabilityId").and_then(|_| self.host.delegated_policy_for_task(task_id));
            let (Some(base_url), Some(token)) = (base_url, self.retire_token(machine_id, policy.as_ref())) else { continue };
            let call = node_call(&base_url, &token, run_id, policy.as_ref().map(delegation_of).as_ref());
            match self.close_mirror(task_id, run_id, &call).await {
                // Only the id that was cancelled.
                Mirror::Gone if self.host.node_run_of(task_id).as_deref() == Some(run_id) => self.forget_node_run(task_id),
                Mirror::Gone | Mirror::Refused => {}
                Mirror::Unanswered => {
                    silent.insert(machine_id.to_owned());
                }
            }
        }
    }

    async fn close_mirror(&self, task_id: &str, run_id: &str, call: &Value) -> Mirror {
        let failed = with_timeout(self.ports.cancel_run(call), MIRROR_CANCEL_TIMEOUT_MS).await.err();
        let Some(err) = failed.filter(|err| !(err.node && err.status == Some(404))) else {
            self.mirror_refused_until.borrow_mut().remove(run_id);
            return Mirror::Gone;
        };
        if !(err.node && err.status.is_some()) {
            self.log_error(&format!("node: mirror of run {run_id} (card {task_id}) not archived, retrying next round"), &err);
            return Mirror::Unanswered;
        }
        // The node answered: only this run is refused, logged once.
        if !self.mirror_refused_until.borrow().contains_key(run_id) {
            self.log_error(&format!("node: mirror of run {run_id} (card {task_id}) refused by the node, retrying every {} min", MIRROR_REFUSED_RETRY_MS / 60_000), &err);
        }
        let until = self.host.now_ms() + MIRROR_REFUSED_RETRY_MS;
        self.mirror_refused_until.borrow_mut().insert(run_id.to_owned(), until);
        Mirror::Refused
    }

    /// Mirrors a node still holds for cards closed here. The card's own link is not
    /// enough: it names one run, on the machine the card is on now, and a card that
    /// moved or whose node was mute has left others behind. The node knows them all.
    async fn retire_forgotten_mirrors(&self) {
        if !self.host.has_client() || self.mirrors_asked_again_at.get() > self.host.now_ms() {
            return;
        }
        self.mirrors_asked_again_at.set(self.host.now_ms() + MIRRORS_ASKED_EVERY_MS);
        for machine_id in self.ports.mirroring_nodes() {
            let base_url = self.ports.base_url_of(&machine_id).filter(|s| !s.is_empty());
            let (Some(base_url), Some(token)) = (base_url, self.retire_token(&machine_id, None)) else { continue };
            let asked = with_timeout(self.ports.open_runs(&node_call(&base_url, &token, "", None)), MIRROR_CANCEL_TIMEOUT_MS).await;
            // A mute node, or one built before this question: asked again next time.
            let Ok(open) = asked else { continue };
            let mut closed = 0;
            for run in open.iter().filter(|run| self.is_closed_here(string(run, "originTaskId"))) {
                let (task_id, run_id) = (string(run, "originTaskId"), string(run, "runId"));
                match self.close_mirror(task_id, run_id, &node_call(&base_url, &token, run_id, None)).await {
                    Mirror::Gone => closed += 1,
                    Mirror::Refused => {}
                    Mirror::Unanswered => break,
                }
                if closed == MIRRORS_CLOSED_PER_ASK {
                    break;
                }
            }
        }
    }

    /// A card this board knows, finished or archived, with nothing of it still going.
    /// One it does not know is another board's: left alone.
    fn is_closed_here(&self, task_id: &str) -> bool {
        let Some(card) = self.card(task_id) else { return false };
        let closed = string(&card, "status") == "done" || card.get("archived").and_then(Value::as_bool) == Some(true);
        closed && !self.has_slot(task_id) && !self.launch_pending(task_id) && !self.proving.borrow().contains(task_id)
    }

    /// `dropTakenRun`: a person took the card. Its run ends on the node and nothing
    /// of it is applied here; the card stays where it is, with no chip. Answers as
    /// [`Self::cancel_task`]; unconfirmed, the slot is kept.
    pub async fn cancel_taken_run(&self, task_id: &str) -> Option<bool> {
        let node = self.slot(task_id)?.node?;
        if !self.host.has_client() {
            return None;
        }
        if let Err(err) = self.ports.cancel_run(&node.call()).await {
            self.log_error(&format!("node: run {} of a taken card not cancelled", node.run_id), &err);
            return Some(false);
        }
        self.host.delete_slot(task_id);
        self.forget_node_run(task_id);
        let closed = self.host.close_node_run(task_id).and_then(|()| self.host.set_dispatch_state(&json!({ "taskId": task_id, "state": null })));
        match closed {
            Ok(card) => self.host.emit(&card),
            Err(err) => self.log_error(&format!("node: taken card {task_id} not closed"), &err),
        }
        Some(true)
    }

    /// `None` = not remote, `false` = cancellation unconfirmed, `true` = stopped.
    pub async fn cancel_task(&self, task_id: &str) -> Option<bool> {
        let node = self.slot(task_id)?.node?;
        if !self.host.has_client() {
            return None;
        }
        if let Err(err) = self.ports.cancel_run(&node.call()).await {
            self.log_error(&format!("node: delegated run {} cancellation failed", node.run_id), &err);
            if let Ok(card) = self.host.set_dispatch_state(&json!({ "taskId": task_id, "state": CHIP_BLOCKED, "error": "delegated_cancel_unconfirmed" })) {
                self.host.emit(&card);
            }
            return Some(false);
        }
        self.host.delete_slot(task_id);
        self.forget_node_run(task_id);
        let reason = if node.cancel_reason.as_deref() == Some("audit_binding_failed") {
            "Remote run audit binding failed; cancellation is now confirmed."
        } else {
            "Delegated start authorization was revoked."
        };
        let args = json!({ "taskId": task_id, "requeue": false, "rollbackAttempt": true, "parkState": CHIP_BLOCKED, "reason": reason });
        match self.host.release_and_emit(&args) {
            Ok(_) => {
                if node.delegation.is_some() {
                    // Audit never opens authority.
                    let _ = self.host.record_delegated_phase(&json!({ "taskId": task_id, "phase": "cancelled", "outcome": "capability_revoked" }));
                }
            }
            Err(err) => self.log_error(&format!("node: delegated card {task_id} was not released after cancellation"), &err),
        }
        Some(true)
    }
}
