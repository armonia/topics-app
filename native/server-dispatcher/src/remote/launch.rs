//! Launching a card on its node, and the three ways a card leaves it: waiting
//! for a silent node, back to the queue off that machine, parked.

use std::cell::Cell;
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;

use indexmap::IndexSet;
use serde_json::{json, Value};
use topics_server_core::js;

use super::*;
use crate::ports::PortError;

/// The opening of the note a card leaves when it leaves a blocked node.
const NODE_LEFT_NOTE: &str = "Tolta dal nodo bloccato"; // allow-italian: card thread text
const CLOUD_PACE_LEFT_NOTE: &str = "Tolta dal cloud sopra il ritmo"; // allow-italian: card thread text
/// Head of the thread line of a stall on the only machine that fits the card.
const SOLE_MACHINE_HEAD: &str = "Unica macchina idonea"; // allow-italian: card thread text
/// Head of the thread note of a branch the push-guard refused.
const GUARD_REFUSAL_HEAD: &str = "Push rifiutato dal push-guard, ramo"; // allow-italian: card thread text

pub type Launch = Pin<Box<dyn Future<Output = Result<(), PortError>>>>;

fn thrown(err: PortError) -> NodeError {
    NodeError { message: err.message, ..Default::default() }
}

fn cloud_setup_park_reason(name: &str, why: &str) -> String {
    format!("«{name}» non può lavorare questa card: {why}. Non è un nodo muto, è l'account: controlla il login di Claude Code su questa macchina (o TOPICS_CLAUDE_CLOUD_ACCOUNT) e i suoi ambienti cloud, oppure togli la macchina dalla card.") // allow-italian: card thread text
}

impl RemoteNodeLane {
    /// The card names another machine: this lane takes it over and the caller
    /// awaits what comes back and returns. `None` = a local card, nothing done.
    /// The decision is synchronous on purpose.
    pub fn remote_launch(self: &Rc<Self>, task_id: &str, settings: LaunchSettings) -> Option<Launch> {
        let task = self.card(task_id)?;
        let machine_id = text(&task, "machineId")?.to_owned();
        if text(&task, "agentId").is_some() || self.local_machine_id().as_deref() == Some(machine_id.as_str()) {
            return None;
        }
        let done = || -> Launch { Box::pin(async { Ok(()) }) };
        if self.proving.borrow().contains(task_id) {
            return Some(done());
        }
        if !self.host.has_client() {
            self.park_node_card(&task, "Questa card è assegnata a un'altra macchina, ma questo server non sa parlare con i nodi: togli la macchina dalla card per farla girare qui."); // allow-italian: card thread text
            return Some(done());
        }
        // In flight before it holds a slot: the origin lookup and the push take seconds.
        let entry = Rc::new(LaunchEntry { machine_id, parked: Cell::new(false) });
        self.launching.borrow_mut().insert(task_id.to_owned(), entry.clone());
        let (lane, task_id) = (self.clone(), task_id.to_owned());
        Some(Box::pin(async move {
            let result = lane.launch_on_node(&task, &settings, &entry).await;
            let mut launching = lane.launching.borrow_mut();
            if launching.get(&task_id).is_some_and(|current| Rc::ptr_eq(current, &entry)) {
                launching.shift_remove(&task_id);
            }
            result
        }))
    }

    /// The node did not answer: the card waits here and says why. A card the
    /// system moved there leaves it at once while a breaker is open.
    pub(super) fn defer_for_silent_node(&self, task: &Value, why: &str, until_ms: Option<i64>, chip_error: &str) {
        let id = string(task, "id");
        let until_ms = until_ms.filter(|u| *u != 0);
        if let Some(until) = until_ms {
            if text(task, "overflowedAt").is_some() && chip_error == NODE_UNREACHABLE_ERROR {
                let note = format!("{NODE_LEFT_NOTE}: {why}; fino alle {} non riceve card. Torna in coda e parte dove c'è posto.", self.ports.hour_label(until)); // allow-italian: card thread text
                if self.requeue_off_machine(id, &note, Some(NODE_LEFT_NOTE), None, MODEL_SKIP_MS) {
                    return;
                }
            }
        }
        // `Math.ceil` of the minutes left.
        let minutes = until_ms.map_or(NODE_RETRY_MINUTES, |until| NODE_RETRY_MINUTES.max((until - self.host.wall_ms() + 59_999).div_euclid(60_000)));
        let result = self.host.defer_wait(id, why, Some(minutes), "machine").and_then(|after| {
            // The sentinel goes only on a card still waiting in the queue.
            if string(&after, "status") == "todo" {
                let state = after.get("dispatchState").and_then(Value::as_str).unwrap_or(CHIP_WAITING);
                let card = self.host.set_dispatch_state(&json!({ "taskId": id, "state": state, "error": chip_error }))?;
                self.host.emit(&card);
            }
            Ok(())
        });
        if let Err(err) = result {
            self.log_error(&format!("nodo: rinvio della card {id} non riuscito"), &err); // allow-italian: dispatcher log
        }
    }

    pub(super) fn defer_silent(&self, task: &Value, why: &str) {
        self.defer_for_silent_node(task, why, None, NODE_UNREACHABLE_ERROR);
    }

    /// Back to the queue with no fixed machine, the attempt refunded.
    /// `false` = the requeue itself failed.
    pub(super) fn requeue_off_machine(&self, task_id: &str, note: &str, replaces: Option<&str>, skip_machine: Option<&str>, skip_ms: i64) -> bool {
        let skip_machine = skip_machine.filter(|m| !m.is_empty());
        // The only machine that can run the card is not skipped.
        if let (Some(machine), Some(card)) = (skip_machine, self.card(task_id)) {
            let mut without = strings(&card, "overflowSkipMachines");
            without.push(machine.to_owned());
            if self.host.machine_fits_elsewhere(&card, &without) == Some(false) {
                return self.requeue_on_sole_machine(&card, machine, note);
            }
        }
        if let Err(err) = self.host.release_and_emit(&requeue_args(task_id)) {
            self.log_error(&format!("nodo: la card {task_id} non è tornata in coda"), &err); // allow-italian: dispatcher log
            return false;
        }
        // Skips accumulate, comma-joined in the one column, under one `until`.
        let mut skipped: IndexSet<String> = IndexSet::new();
        if let Some(machine) = skip_machine {
            if let Some(card) = self.card(task_id) {
                skipped.extend(strings(&card, "overflowSkipMachines"));
            }
            skipped.insert(machine.to_owned());
        }
        let keep_earlier = skip_ms < MODEL_SKIP_MS && skipped.len() > 1;
        let mut patch = json!({ "machineId": null });
        if let (Some(_), false, Some(map)) = (skip_machine, keep_earlier, patch.as_object_mut()) {
            let joined = skipped.into_iter().collect::<Vec<_>>().join(",");
            map.insert("overflowSkip".into(), json!({ "machineId": joined, "until": js::iso_time(self.host.wall_ms() + skip_ms) }));
        }
        let left = self.host.update(&json!({ "taskId": task_id, "actor": "agent", "by": "dispatcher", "patch": patch }));
        self.emit_result(left, &format!("nodo: la card {task_id} non ha lasciato la macchina fissa")); // allow-italian: dispatcher log
        // The requeue stands without its line.
        let _ = self.service_comment(task_id, note, replaces);
        true
    }

    /// The one online machine that fits: first stall back to the queue, the
    /// second with nobody having spoken in between goes to review.
    fn requeue_on_sole_machine(&self, task: &Value, machine_id: &str, note: &str) -> bool {
        let id = string(task, "id");
        let name = self.node_name(machine_id);
        // Only a person resets the count.
        let stalled_before = self
            .comments(id)
            .iter()
            .filter(|c| self.ports.is_person_speech(c) || string(c, "content").starts_with(SOLE_MACHINE_HEAD))
            .last()
            .is_some_and(|c| string(c, "content").starts_with(SOLE_MACHINE_HEAD));
        if let Err(err) = self.host.release_and_emit(&requeue_args(id)) {
            self.log_error(&format!("nodo: la card {id} non è tornata in coda"), &err); // allow-italian: dispatcher log
            return false;
        }
        let args = if stalled_before {
            json!({ "taskId": id, "actor": "human", "by": "dispatcher", "patch": { "status": "review", "machineId": null } })
        } else {
            json!({ "taskId": id, "actor": "agent", "by": "dispatcher", "patch": { "machineId": null } })
        };
        self.emit_result(self.host.update(&args), &format!("nodo: la card {id} non ha lasciato la macchina fissa")); // allow-italian: dispatcher log
        let content = if stalled_before {
            let mut requires = strings(task, "requires").join(", ");
            if requires.is_empty() {
                requires = "nessuno dichiarato".to_owned(); // allow-italian: card thread text
            }
            format!("{SOLE_MACHINE_HEAD}: la corsa su «{name}» si è fermata di nuovo, e «{name}» è l'unica macchina online che soddisfa i requisiti della card ({requires}). Non la rilancio da sola: vuoi che riprovi su «{name}», che cambi i requisiti della card o che la chiuda?") // allow-italian: card thread text
        } else {
            format!("{SOLE_MACHINE_HEAD}: {note} Nessun'altra macchina online soddisfa i requisiti della card: resta idonea su «{name}» e riparte lì. Se si ferma ancora, va in review con una domanda.") // allow-italian: card thread text
        };
        let _ = self.service_comment(id, &content, None);
        true
    }

    /// The push-guard refused the branch: back to the agent on this machine; the
    /// second time it parks.
    fn return_guard_refusal_to_agent(&self, task: &Value, branch: &str, findings: &str) -> bool {
        let id = string(task, "id");
        let refused_before = self
            .comments(id)
            .iter()
            .filter(|c| self.ports.is_thread_speech(c) || string(c, "content").starts_with(GUARD_REFUSAL_HEAD))
            .last()
            .is_some_and(|c| string(c, "content").starts_with(GUARD_REFUSAL_HEAD));
        if refused_before {
            self.park_node_card(task, &format!("Il push-guard ha rifiutato di nuovo il ramo «{branch}»: i commit hanno ancora dati veri. Riscrivi i commit con dati finti, poi rimetti la card in coda.\n{findings}")); // allow-italian: card thread text
            return true;
        }
        if let Err(err) = self.host.release_and_emit(&requeue_args(id)) {
            self.log_error(&format!("nodo: la card {id} non è tornata in coda"), &err); // allow-italian: dispatcher log
            return false;
        }
        let kept = self.host.update(&json!({ "taskId": id, "actor": "agent", "by": "dispatcher", "patch": { "machineId": null, "stayLocal": true } }));
        self.emit_result(kept, &format!("nodo: la card {id} non è rimasta su questa macchina")); // allow-italian: dispatcher log
        let content = format!("{GUARD_REFUSAL_HEAD} «{branch}»: il repo è pubblico e i commit contengono dati veri. Riscrivi i commit del ramo con dati finti (ID, nomi di clienti), poi consegna di nuovo.\n{findings}"); // allow-italian: card thread text
        let _ = self.service_comment(id, &content, None);
        true
    }

    /// A card that can never start where it is pointed: parked, the fix in words.
    pub(super) fn park_node_card(&self, task: &Value, reason: &str) {
        let id = string(task, "id");
        // A primary switch already put the card back in the queue.
        if self.launching.borrow().get(id).is_some_and(|e| e.parked.get()) {
            return;
        }
        let args = json!({ "taskId": id, "requeue": false, "parkState": CHIP_BLOCKED, "reason": reason });
        if let Err(err) = self.host.release_and_emit(&args) {
            self.log_error(&format!("nodo: parcheggio della card {id} non riuscito"), &err); // allow-italian: dispatcher log
            return;
        }
        if text(task, "overflowedAt").is_some() {
            let home = self.host.update(&json!({ "taskId": id, "actor": "agent", "by": "dispatcher", "patch": { "machineId": null } }));
            self.emit_result(home, &format!("nodo: la card {id} bloccata non è tornata sulla macchina locale")); // allow-italian: dispatcher log
        }
    }

    async fn ensure_branch(&self, project_id: &str, branch: &str) -> Option<Value> {
        let answer = self.ports.ensure_branch_on_origin(project_id, branch)?;
        Some(answer.await.unwrap_or_else(|err| json!({ "ok": false, "reason": err.message })))
    }

    /// The run's life belongs to the poll: nothing to await at the end.
    async fn launch_on_node(self: &Rc<Self>, task: &Value, settings: &LaunchSettings, launch: &LaunchEntry) -> Result<(), PortError> {
        let id = string(task, "id").to_owned();
        let project_id = string(task, "projectId").to_owned();
        let machine_id = launch.machine_id.clone();
        let name = self.node_name(&machine_id);
        let base_url = self.ports.base_url_of(&machine_id).filter(|s| !s.is_empty());
        let capability = text(task, "delegatedStartCapabilityId");
        let policy = capability.and_then(|_| self.host.delegated_policy_for_task(&id));
        if let Some(capability) = capability {
            let valid = policy.as_ref().is_some_and(|p| string(p, "id") == capability && string(p, "machineId") == machine_id);
            if !valid {
                self.park_node_card(task, "Delegated start authorization is no longer valid.");
                return Ok(());
            }
        }
        let token = match &policy {
            Some(policy) => self.ports.delegated_token_of(&machine_id, string(policy, "id")),
            None => self.ports.token_of(&machine_id),
        }
        .filter(|s| !s.is_empty());
        let (Some(base_url), Some(token)) = (base_url.clone(), token) else {
            let why = if base_url.is_some() { " (nessun accoppiamento valido)" } else { " (nessun indirizzo noto)" }; // allow-italian: card chip text
            self.defer_silent(task, &format!("il nodo «{name}» non risponde{why}")); // allow-italian: card chip text
            return Ok(());
        };
        // Over the cloud's pace: the card waits, then loses the cloud.
        match self.ports.cloud_pace_hold(task, &base_url).filter(|s| !s.is_empty()) {
            None => {
                self.pace_since.borrow_mut().remove(&id);
            }
            Some(why) => {
                let now = self.host.wall_ms();
                let since = *self.pace_since.borrow_mut().entry(id.clone()).or_insert(now);
                if self.host.wall_ms() - since >= self.ports.cloud_pace_release_ms() {
                    let note = format!("{CLOUD_PACE_LEFT_NOTE}: {why}. Torna in coda e parte su un'altra macchina."); // allow-italian: card thread text
                    if self.requeue_off_machine(&id, &note, None, Some(&machine_id), MODEL_SKIP_MS) {
                        self.pace_since.borrow_mut().remove(&id);
                        return Ok(());
                    }
                }
                let until = self.host.wall_ms() + PACE_HOLD_MS;
                self.defer_for_silent_node(task, &why, Some(until), &why);
                return Ok(());
            }
        }
        // The breakers are read before the hook.
        if let Some(until) = self.ports.breaker_open_until("wake", &machine_id).filter(|u| *u != 0) {
            self.defer_for_silent_node(task, &format!("il nodo «{name}» non si sveglia da più tentativi"), Some(until), NODE_UNREACHABLE_ERROR); // allow-italian: card chip text
            return Ok(());
        }
        if let Some(until) = self.ports.breaker_open_until("hang", &machine_id).filter(|u| *u != 0) {
            self.defer_for_silent_node(task, &format!("il nodo «{name}» non risponde più da due corse di fila"), Some(until), NODE_UNREACHABLE_ERROR); // allow-italian: card chip text
            return Ok(());
        }
        // The node resolves the project by its git origin.
        let origin_url = self.ports.origin_url_of(&project_id).await.ok().flatten().filter(|s| !s.is_empty());
        let Some(origin_url) = origin_url else {
            self.park_node_card(task, &format!("Questa card è assegnata al nodo «{name}», ma il progetto non ha un remoto git «origin»: è da lì che il nodo riconosce il repository. Aggiungi l'origin, oppure togli la macchina dalla card.")); // allow-italian: card thread text
            return Ok(());
        };
        let has_identity = self.ports.has_git_identity();
        let identity = if has_identity { self.ports.git_identity_of(&project_id).await.ok().flatten().filter(|v| !v.is_null()) } else { None };
        if has_identity && identity.is_none() && !self.ports.skips_git_identity(&base_url) {
            self.park_node_card(task, &format!("Questa card è assegnata al nodo «{name}», ma questo checkout non ha un'identità git (`git config user.name`/`user.email`): senza di essa il land rifiuterebbe i commit della corsa come di un autore estraneo. Configura l'identità git di questo progetto, oppure togli la macchina dalla card.")); // allow-italian: card thread text
            return Ok(());
        }
        // A card with a branch starts from it over there, so the branch goes to origin first.
        let mut base_branch: Option<String> = None;
        let mut phantoms: Vec<String> = Vec::new();
        if let Some(mut branch) = self.ports.carried_branch(task, &phantoms).filter(|b| !b.is_empty()) {
            if let Some(mut ready) = self.ensure_branch(&project_id, &branch).await {
                let ok = |r: &Value| r.get("ok").and_then(Value::as_bool).unwrap_or(false);
                while !ok(&ready) && string(&ready, "reason") == BRANCH_NOWHERE_REASON {
                    phantoms.push(branch.clone());
                    let Some(next) = self.ports.carried_branch(task, &phantoms).filter(|b| !b.is_empty()) else { break };
                    branch = next;
                    let Some(again) = self.ensure_branch(&project_id, &branch).await else { break };
                    ready = again;
                }
                if !ok(&ready) {
                    if let Some(guard) = text(&ready, "guard") {
                        if self.return_guard_refusal_to_agent(task, &branch, guard) {
                            return Ok(());
                        }
                    }
                }
                if !ok(&ready) && string(&ready, "reason") != BRANCH_NOWHERE_REASON {
                    // A push failure is external: the uncapped wait with backoff.
                    let why = format!("il ramo «{branch}» non è su origin e non si è potuto pusharlo ({}): il nodo «{name}» partirebbe da main senza i suoi commit", string(&ready, "reason")); // allow-italian: card thread text
                    self.host.defer_wait(&id, &why, Some(NODE_RETRY_MINUTES), "agent")?;
                    return Ok(());
                }
                if ok(&ready) {
                    base_branch = Some(branch);
                }
            }
        }
        if policy.is_some() {
            let begun = match self.host.record_delegated_phase(&json!({ "taskId": id, "phase": "dispatch" })) {
                Ok(value) => value.as_f64().is_some(),
                Err(err) => {
                    self.log_error(&format!("nodo: begin delegato per {id} non persistito"), &err); // allow-italian: dispatcher log
                    false
                }
            };
            if !begun {
                self.park_node_card(task, "Delegated dispatch authorization could not be persisted.");
                return Ok(());
            }
        }
        // Parked by a primary switch while looking up origin or pushing.
        if launch.parked.get() {
            return Ok(());
        }
        // A node key from the first instant: every local census reads the key.
        let run_no = self.host.begin_run(&id, &node_session_key(&machine_id, "pending"));
        let start = Start { id, project_id, machine_id, name, base_url, token, origin_url, identity, base_branch, policy, run_no };
        if let Err(err) = self.start_run(task, settings, &start).await {
            self.start_failed(task, &start, err);
        }
        Ok(())
    }

    /// The `try` of the launch: hook, old run, new run, binding.
    async fn start_run(self: &Rc<Self>, task: &Value, settings: &LaunchSettings, start: &Start) -> Result<(), NodeError> {
        let Start { id, project_id, machine_id, name, base_url, token, origin_url, identity, base_branch, policy, run_no } = start;
        let run_no = *run_no;
        let project_path = self.ports.project_path_of(project_id).unwrap_or_default();
        let identity_text = |key: &str| identity.as_ref().map(|v| string(v, key).to_owned()).unwrap_or_default();
        let payload = json!({
            "hook_event_name": "node-run",
            "session_id": id,
            "cwd": project_path,
            "task_id": id,
            "project_id": project_id,
            "machine_id": machine_id,
            "machine_name": name,
            "node_base_url": base_url,
            "origin_url": origin_url,
            "git_author_name": identity_text("name"),
            "git_author_email": identity_text("email"),
        });
        // The hook comes before any call to the node: it wakes a sleeping machine.
        let chain = self.hook_chains.borrow_mut().entry(machine_id.clone()).or_default().clone();
        let verdict = {
            let _turn = chain.lock().await;
            match self.ports.run_node_hook(machine_id, &payload).await {
                Ok(verdict) => verdict,
                Err(err) => {
                    // A runner that throws said nothing.
                    self.log_error(&format!("nodo: l'hook node-run per {id} non si è avviato"), &err); // allow-italian: dispatcher log
                    json!({ "ok": true })
                }
            }
        };
        // Only the map and this launch still hold the chain: forget it.
        if Rc::strong_count(&chain) == 2 {
            self.hook_chains.borrow_mut().remove(machine_id);
        }
        // Parked while the hook was answering.
        if !self.host.owns_run(id, run_no) {
            return Ok(());
        }
        if !verdict.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            self.host.end_run(id, run_no);
            let why = format!("il nodo «{name}» non è pronto: {}", string(&verdict, "reason")); // allow-italian: card chip text
            let overflowed = text(task, "overflowedAt").is_some();
            // A veto from a node that is beating is a refusal, not a failed wake.
            let alive = self.ports.breaker_alive("wake", machine_id);
            let which = if alive { "hang" } else { "wake" };
            self.ports.breaker_failure(which, machine_id);
            let until = self.ports.breaker_open_until(which, machine_id).filter(|u| *u != 0);
            if let (Some(until), false) = (until, overflowed) {
                let label = self.ports.hour_label(until);
                let content = if alive {
                    format!("«{name}» è attivo ma rifiuta le card da più tentativi: fino alle {label} non gli mando altre card.") // allow-italian: card thread text
                } else {
                    format!("«{name}» non si sveglia da più tentativi: fino alle {label} non gli mando altre card.") // allow-italian: card thread text
                };
                let _ = self.service_comment(id, &content, None);
            }
            self.defer_for_silent_node(task, &why, until, NODE_UNREACHABLE_ERROR);
            return Ok(());
        }
        let delegation = policy.as_ref().map(delegation_of);
        // The old run dies before a new one is born.
        if let Some(previous) = self.host.node_run_of(id).filter(|p| !p.is_empty()) {
            if let Err(err) = self.ports.cancel_run(&node_call(base_url, token, &previous, delegation.as_ref())).await {
                // 404 = already dead.
                if !(err.node && err.status == Some(404)) {
                    self.log_error(&format!("nodo: la corsa {previous} non si è cancellata"), &err); // allow-italian: dispatcher log
                }
            }
            self.host.set_node_run(id, None, None).map_err(thrown)?;
        }
        let briefed_at = js::iso_time(self.host.wall_ms());
        // A confined guest device never gets the owner's discussion.
        let comments = if policy.is_some() { Vec::new() } else { self.comments(id) };
        let description = self.ports.node_run_description(
            project_id,
            task.get("description").unwrap_or(&Value::Null),
            &Value::Array(comments),
            task.get("bar").unwrap_or(&Value::Null),
        );
        let owed = if policy.is_some() { None } else { self.owed_brief(id) };
        let description = [Some(description), owed.as_ref().map(|(words, _)| words.clone())].into_iter().flatten().filter(|d| !d.is_empty()).collect::<Vec<_>>().join("\n\n");
        let present = |v: Option<&Value>| v.filter(|v| !v.is_null()).cloned();
        let model = present(policy.as_ref().and_then(|p| p.get("model")))
            .or_else(|| present(task.get("model")))
            .or_else(|| settings.model.clone().map(Value::from))
            .unwrap_or(Value::Null);
        let effort = if policy.is_some() || (!settings.effort.is_empty() && settings.effort != "auto") {
            Value::from(settings.effort.as_str())
        } else {
            Value::Null
        };
        let mut body = json!({
            "originTaskId": id,
            "originUrl": origin_url,
            "text": task.get("text"),
            "description": description,
            "model": model,
            "effort": effort,
        });
        let round_at = self.ports.last_round_at(&self.comments(id));
        if let Some(map) = body.as_object_mut() {
            // An older cloud session of the card is not resumed.
            if let Some(at) = round_at {
                map.insert("roundAt".into(), at.into());
            }
            if let Some(branch) = base_branch {
                map.insert("baseBranch".into(), branch.as_str().into());
            }
            // Only a lane with no node-run hook gets the identity in the body.
            if let Some(identity) = identity {
                if self.ports.skips_git_identity(base_url) {
                    map.insert("gitIdentity".into(), identity.clone());
                }
            }
            if self.host.project_paused(project_id) {
                map.insert("originPaused".into(), true.into());
            }
        }
        let mut input = json!({ "baseUrl": base_url, "token": token, "body": body });
        if let (Some(delegation), Some(map)) = (&delegation, input.as_object_mut()) {
            map.insert("delegation".into(), delegation.clone());
        }
        // A body the node cannot take is not sent.
        let first = match self.ports.assert_run_body_fits(&input["body"]) {
            Ok(()) => self.ports.create_run(&input).await,
            Err(err) => Err(err),
        };
        let created = match first {
            Ok(created) => {
                self.ports.breaker_success("wake", machine_id);
                created
            }
            Err(err) => {
                // The node cannot reach origin: the branch rides with the run as a bundle.
                let Some(branch) = base_branch.as_ref().filter(|_| err.node && err.reason.as_deref() == Some("branch_unreachable")) else {
                    return Err(err);
                };
                let Some(bundled) = self.ports.create_run_with_bundle(&input, project_id, branch) else { return Err(err) };
                match bundled.await? {
                    Some(created) => created,
                    None => return Err(err),
                }
            }
        };
        let run_id = string(&created, "runId").to_owned();
        if let Some((_, answers)) = &owed {
            let _ = self.host.answers_handed_over(id, answers);
        }
        self.start_setup_fails.borrow_mut().remove(id);
        let call = node_call(base_url, token, &run_id, delegation.as_ref());
        if let Err(err) = self.host.set_node_run(id, Some(&run_id), Some(&briefed_at)) {
            // The write is refused: the run would be orphaned over there.
            let _ = self.ports.cancel_run(&call).await;
            return Err(thrown(err));
        }
        if !self.host.owns_run(id, run_no) {
            // Superseded while the node was answering.
            if self.ports.cancel_run(&call).await.is_ok() && self.host.node_run_of(id).as_deref() == Some(run_id.as_str()) {
                self.forget_node_run(id);
            }
            return Ok(());
        }
        let session = node_session_key(machine_id, &run_id);
        self.host.bind_run_session(id, run_no, &session);
        let mut slot = NodeSlot {
            machine_id: machine_id.clone(),
            base_url: base_url.clone(),
            token: token.clone(),
            run_id: run_id.clone(),
            delegation: delegation.clone(),
            ..Default::default()
        };
        if policy.is_some() {
            let phase = json!({ "taskId": id, "phase": "dispatch", "executionSessionId": session });
            let bound = match self.host.record_delegated_phase(&phase) {
                Ok(value) => value.as_f64().is_some(),
                Err(err) => {
                    self.log_error(&format!("nodo: binding audit della corsa {run_id} fallito"), &err); // allow-italian: dispatcher log
                    false
                }
            };
            if !bound {
                if let Err(err) = self.ports.cancel_run(&call).await {
                    self.log_error(&format!("nodo: cancellazione della corsa non legata {run_id} fallita"), &err); // allow-italian: dispatcher log
                    slot.cancel_pending = true;
                    slot.cancel_reason = Some("audit_binding_failed".into());
                    if self.has_slot(id) {
                        self.put_node(id, &slot);
                    }
                    // The exact run stays bound for the next retry.
                    if let Ok(card) = self.host.set_dispatch_state(&json!({ "taskId": id, "state": CHIP_BLOCKED, "error": "delegated_cancel_unconfirmed" })) {
                        self.host.emit(&card);
                    }
                    return Ok(());
                }
                self.host.set_node_run(id, None, None).map_err(thrown)?;
                self.host.end_run(id, run_no);
                self.park_node_card(task, "Remote run started but its delegated audit binding failed; it was cancelled.");
                return Ok(());
            }
        }
        slot.briefed_at = Some(briefed_at);
        if self.has_slot(id) {
            self.put_node(id, &slot);
        }
        let working = self.host.set_dispatch_state(&json!({ "taskId": id, "state": CHIP_WORKING })).map_err(thrown)?;
        self.host.emit(&working);
        self.write_late_comment_note(id);
        let note = format!("Questa card gira sul nodo «{name}». Stato e commenti di servizio arrivano qui a ogni giro; il ramo torna a consegna fatta."); // allow-italian: card thread text
        // The note never blocks the dispatch.
        let _ = self.service_comment(id, &note, None);
        Ok(())
    }

    /// The `catch` of the launch: each declared reason has its own way out.
    fn start_failed(&self, task: &Value, start: &Start, err: NodeError) {
        let Start { id, machine_id, name, origin_url, run_no, .. } = start;
        if !self.host.owns_run(id, *run_no) {
            self.log_error(&format!("nodo: lancio di {id} interrotto da un passaggio del principale"), &err); // allow-italian: dispatcher log
            return;
        }
        self.host.end_run(id, *run_no);
        let why = err.message.as_str();
        let leave = |note: &str, skip: bool| self.requeue_off_machine(id, note, None, skip.then_some(machine_id.as_str()), MODEL_SKIP_MS);
        match err.reason.as_deref().unwrap_or_default() {
            "no_such_repo" => self.park_node_card(task, &format!("Il nodo «{name}» non ha nessun progetto con il remoto `{origin_url}`: clonalo là, oppure togli la macchina dalla card. Nessun progetto è stato creato sul nodo.")), // allow-italian: card thread text
            "payload_too_large" => {
                if !leave(&format!("Il nodo «{name}» ha rifiutato la card perché troppo grande: {why}. La rimetto in coda senza macchina fissa: riparte dove il carico entra."), true) { // allow-italian: card thread text
                    self.park_node_card(task, &format!("Il nodo «{name}» ha rifiutato la card perché troppo grande: {why}.")); // allow-italian: card thread text
                }
            }
            // Nothing started: back to the queue, machine kept.
            "paused" => {
                if let Err(e) = self.host.release_and_emit(&requeue_args(id)) {
                    self.log_error(&format!("nodo: la card {id} non è tornata in coda dopo la pausa"), &e); // allow-italian: dispatcher log
                }
            }
            "blocked_copy" => {
                let note = format!("Il nodo «{name}» è vivo ma non sostituisce la vecchia copia di questa card, perché una sua card la aspetta come blocco: {why}."); // allow-italian: card thread text
                if !leave(&format!("{note} Tolgo la macchina fissa e la rimetto in coda: riparte su un'altra macchina."), true) { // allow-italian: card thread text
                    self.park_node_card(task, &note);
                }
            }
            "model_rejected" => {
                if !leave(&format!("Il nodo «{name}» non esegue il modello di questa card. Tolgo la macchina fissa e la rimetto in coda: parte dove il modello c'è."), true) { // allow-italian: card thread text
                    self.park_node_card(task, &format!("Il nodo «{name}» non esegue il modello della card.")); // allow-italian: card thread text
                }
            }
            // Room gone between the brake and the launch.
            "cloud_wait" => {
                if text(task, "overflowedAt").is_some()
                    && self.requeue_off_machine(id, &format!("Tolta dal cloud: {why}. Torna in coda e parte dove c'è posto."), None, Some(machine_id), PACE_HOLD_MS) // allow-italian: card thread text
                {
                    return;
                }
                let now = self.host.wall_ms();
                self.pace_since.borrow_mut().entry(id.clone()).or_insert(now);
                self.defer_for_silent_node(task, why, Some(self.host.wall_ms() + PACE_HOLD_MS), why);
            }
            "cloud_quota" => {
                if !leave(&format!("«{name}» ha raggiunto il limite di uso: {why}. Tolgo la macchina fissa e la rimetto in coda: riparte dove c'è posto."), false) { // allow-italian: card thread text
                    self.park_node_card(task, &format!("«{name}» ha raggiunto il limite di uso: {why}")); // allow-italian: card thread text
                }
            }
            "cloud_repo" | "cloud_account" => {
                if !leave(&format!("«{name}» non può lavorare questa card: {why}. Tolgo la macchina fissa e la rimetto in coda: parte dove può girare."), false) { // allow-italian: card thread text
                    self.park_node_card(task, &format!("«{name}» non può lavorare questa card: {why}")); // allow-italian: card thread text
                }
            }
            // The node refuses this card.
            "rejected" => self.park_node_card(task, &format!("Il nodo «{name}» ha rifiutato la card: {why}. Correggi la card (per esempio il modello) oppure togli la macchina dalla card.")), // allow-italian: card thread text
            // The account cannot run there: parked only after a few in a row.
            "cloud_setup" => {
                let fails = self.start_setup_fails.borrow().get(id).copied().unwrap_or(0) + 1;
                if fails >= NODE_SETUP_POLLS {
                    self.start_setup_fails.borrow_mut().remove(id);
                    self.park_node_card(task, &cloud_setup_park_reason(name, why));
                    return;
                }
                self.start_setup_fails.borrow_mut().insert(id.clone(), fails);
                self.log_error(&format!("nodo: avvio su «{name}» rifiutato dall'account per {id} ({fails}/{NODE_SETUP_POLLS})"), &err); // allow-italian: dispatcher log
                self.defer_silent(task, &format!("«{name}» non ha accettato l'avvio ({why}), riprovo")); // allow-italian: card chip text
            }
            _ => {
                self.start_setup_fails.borrow_mut().remove(id);
                self.log_error(&format!("nodo: creazione della corsa per {id} fallita"), &err); // allow-italian: dispatcher log
                self.defer_silent(task, &format!("il nodo «{name}» non risponde")); // allow-italian: card chip text
            }
        }
    }

    pub(super) fn cloud_setup_reason(&self, name: &str, why: &str) -> String {
        cloud_setup_park_reason(name, why)
    }
}

/// What the launch resolved before it took a slot.
struct Start {
    id: String,
    project_id: String,
    machine_id: String,
    name: String,
    base_url: String,
    token: String,
    origin_url: String,
    identity: Option<Value>,
    base_branch: Option<String>,
    policy: Option<Value>,
    run_no: u64,
}
