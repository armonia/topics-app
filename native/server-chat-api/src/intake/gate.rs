//! `routeChat` of `chat.ts`: the refusals and holds of `POST /api/chat`, in order.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

use serde_json::{json, Value};
use topics_server_core::js::stringify;
use topics_server_shared::server::mention_facts::MentionWriter;

use super::own_words::drop_server_fields;
use super::steering::{replay_fields, steer_into_running_turn, SteerItem, SteerMeta, SteerRequest};
use super::{js, obj, Answer, TurnScope};
use crate::ports::{IntakePort, ResolveError};

/// The provider a chat with a limited list of tools runs on (`lib/chat-tools.ts`).
const LIMITED_CHAT_PROVIDER: &str = "topics";
/// `services/archived-worktree.ts`.
const ARCHIVED_WORKTREE_ERROR_CODE: &str = "archived_worktree_unavailable";

/// One `POST /api/chat`.
#[derive(Debug, Clone, Default)]
pub struct ChatRequest {
    /// `None`: the body is not JSON.
    pub body: Option<Value>,
    /// `x-idempotency-key`.
    pub idempotency_header: Option<String>,
    /// Set on a message the route sends again for someone (`replayAuthors`).
    pub replay_author: Option<Option<Value>>,
    pub trusted_recall_replay: bool,
    /// The author a trusted caller declared with `sender`; filled by the intake.
    pub sender_author: Option<Option<Value>>,
    /// The server built this request, so the marks of its own wakes are true. Only
    /// server code can say it: no header and no body does.
    pub server_built: bool,
    /// Who the server says is writing (`server-shared`, `message_route`).
    pub declared_sender: Option<Value>,
}

impl ChatRequest {
    /// `authorFor`.
    pub(crate) fn author(&self, port: &impl IntakePort) -> Option<Value> {
        if let Some(author) = &self.replay_author {
            return author.clone();
        }
        match &self.sender_author {
            Some(Some(author)) => Some(author.clone()),
            _ => port.author_from_identity(&port.request_identity()),
        }
    }
}

/// What the router keeps between requests.
#[derive(Debug, Default)]
pub struct IntakeState {
    /// A steered message still waiting for its turn, by idempotency slot.
    pending_steer_by_slot: Mutex<HashMap<String, String>>,
}

impl IntakeState {
    pub(crate) fn pending(&self) -> MutexGuard<'_, HashMap<String, String>> {
        self.pending_steer_by_slot.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// Either the route has answered, or the turn goes on.
#[derive(Debug)]
pub enum Outcome {
    Answer(Answer),
    /// A message queued to be sent at the turn's end: answer now, then run
    /// `replay_returned_steer` with the item.
    Queued { answer: Answer, item: SteerItem },
    /// A request the server built itself waits its place under the machine
    /// ceiling: once there is one, the same request goes through the gate again.
    WaitPlace(String),
    Proceed(Box<TurnScope>),
}

/// `GET /api/chat/steer`.
pub fn steer_status(port: &impl IntakePort, session_key: Option<&str>, id: Option<&str>) -> Answer {
    // Without an id the question is whether the running turn takes messages at all.
    if id.unwrap_or("").is_empty() {
        return Answer::json(200, json!({ "accepting": port.takes_steer(session_key.unwrap_or("")) }));
    }
    match port.steer_state(session_key.unwrap_or(""), id.unwrap_or("")) {
        Some(state) => Answer::json(200, state),
        None => Answer::error(404, "unknown steer id", "steer_unknown"),
    }
}

fn refuse(answer: Answer) -> Outcome {
    Outcome::Answer(answer)
}

/// The gate and the persisting of the message, up to the context assembly: no
/// await from the one-turn check on, as in the TypeScript. The caller then takes
/// the checkpoint, assembles the context and calls `resolve_turn_provider`.
/// Owed answers taken by a request that ends here are given back.
pub fn intake(port: &impl IntakePort, state: &IntakeState, mut req: ChatRequest) -> Outcome {
    let mut carry = None;
    let outcome = route_chat(port, state, &mut req, &mut carry);
    if let (Some(carry), false) = (&carry, matches!(outcome, Outcome::Proceed(_))) {
        port.relay_not_carried(carry);
    }
    outcome
}

fn route_chat(port: &impl IntakePort, state: &IntakeState, req: &mut ChatRequest, held_carry: &mut Option<Value>) -> Outcome {
    let mut body = match req.body.take() {
        Some(body) if js::truthy(&body) => body,
        _ => return refuse(Answer::json(400, json!({ "error": "body required" }))),
    };
    if !req.server_built {
        drop_server_fields(&mut body);
    }
    // A sender of a channel turn: only whoever administers the machine may declare it.
    let sender = port.parse_sender(body.get("sender").unwrap_or(&Value::Null));
    let sender_trusted = sender.is_some() && port.sender_allowed(&port.request_identity());
    if let (Some(sender), true) = (&sender, sender_trusted) {
        if let Ok(author) = port.author_for_sender(sender) {
            req.sender_author = Some(Some(author));
        }
    }
    let person_dispatch = sender_trusted && port.is_person_sender(&body);
    // Writing a property of a primitive throws in a module.
    if !(body.is_object() || body.is_array()) {
        return refuse(Answer::Thrown("TypeError".into()));
    }
    let raw_key = body.get("sessionKey").cloned();
    let resolved = match raw_key.as_ref().and_then(Value::as_str) {
        Some(key) => crate::policy::resolve_full_id_session_key(
            key,
            |k| port.topic_by_session_key(k).and_then(|t| t["sessionKey"].as_str().map(str::to_string)),
            |id| port.topic_by_id(id).and_then(|t| t["sessionKey"].as_str().map(str::to_string)),
        ),
        None if raw_key == Some(Value::Null) => None,
        None => Some(js::display_opt(raw_key.as_ref())),
    };
    let Some(session_key) = resolved else { return refuse(Answer::json(404, json!({ "error": "chat not found" }))) };
    if raw_key.as_ref().is_some_and(Value::is_string) {
        body["sessionKey"] = Value::from(session_key.as_str());
    }

    // A trusted sender names where the message came from; registered only once it reaches a turn.
    let recall = (|| {
        let place = body.get("recall")?;
        let platform = place.get("platform")?.as_str()?;
        let channel = place.get("channel")?.as_str()?;
        if !(sender_trusted || port.is_internal() || req.trusted_recall_replay) {
            return None;
        }
        Some(json!({ "platform": platform, "channel": channel, "thread": place.get("thread").and_then(Value::as_str) }))
    })();
    let register_recall = |port_key: &str| {
        if let Some(place) = &recall {
            port.register_recall(port_key, place.clone());
        }
    };
    let resume_attempt = port.resume_attempt_of(&body);

    let idempotency_key = req.idempotency_header.clone().or_else(|| js::trimmed(&body["clientMessageId"]));
    let slot = idempotency_key.as_ref().filter(|k| !k.is_empty()).map(|k| format!("{session_key} {k}"));
    if let Some(slot) = &slot {
        let pending = state.pending().get(slot).cloned();
        if let Some(id) = pending {
            if port.steer_state(&session_key, &id).is_some_and(|s| s["state"] == "pending") {
                return refuse(Answer::json(202, json!({ "steered": true, "steerId": id, "duplicate": true, "messageId": null })));
            }
            // Held, unknown or failed: the key is free again.
            state.pending().remove(slot);
        }
        let already = port.idempotency_lookup(slot).or_else(|| port.row_stored_under_key(&session_key, idempotency_key.as_deref().unwrap_or("")));
        // The row the saving-phase hold wrote is the message's own, not a repetition of it.
        let is_held_row = already.as_deref().is_some_and(|a| body["savingStoredRow"].as_str() == Some(a));
        if let Some(already) = already.filter(|a| !a.is_empty() && !is_held_row) {
            return refuse(Answer::json(409, json!({ "error": "message already accepted", "code": "duplicate_message", "messageId": already })));
        }
    }
    let dispatched = body["dispatched"] == Value::Bool(true);
    let dispatched_for: Vec<String> = body["dispatchedFor"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().filter(|s| !s.is_empty()).map(str::to_string)).collect())
        .unwrap_or_default();
    let matched_topic = port.topic_by_session_key(&session_key);
    // A deleted chat stays deleted: a resend queued before must not open a turn for it.
    if matched_topic.is_none() && port.chat_deleted(&session_key) {
        return refuse(Answer::error(410, "this chat was deleted", "chat_deleted"));
    }
    let topic = matched_topic.clone().unwrap_or(Value::Null);
    let topic_id = matched_topic.as_ref().map(|t| js::display_opt(t.get("id")));
    if let Some(worktree) = topic["worktreeId"].as_str().filter(|w| !w.is_empty()) {
        if port.worktree_archived(worktree) {
            return refuse(Answer::error(409, "Reopen the chat to restore its worktree before sending a message.", ARCHIVED_WORKTREE_ERROR_CODE));
        }
    }
    let board_agent_turn = (dispatched && !person_dispatch) || topic_id.as_deref().is_some_and(|id| port.running_task_owns_topic(id));
    let global_orchestrator = topic_id.as_deref().is_some_and(|id| port.is_global_orchestrator_topic(id));
    let override_provider = js::trimmed(&body["provider"]);
    let turn_model_override = js::trimmed(&body["model"]);
    if global_orchestrator && !port.is_eligible_orchestrator_session(&session_key) {
        return refuse(Answer::error(409, "global coordinator integrity is invalid; reopen it from the Kanban", "orchestrator_topic_invariant"));
    }
    if global_orchestrator && override_provider.as_deref().is_some_and(|p| p != "codex") {
        return refuse(Answer::error(400, "the global coordinator is Codex-only", "orchestrator_provider_required"));
    }
    let pinned = topic["provider"].as_str();
    if js::truthy(&topic["tools"]) && override_provider.as_deref().or(pinned) != Some(LIMITED_CHAT_PROVIDER) {
        return refuse(Answer::error(409, "a chat with a limited list of tools runs only on the engine of Topics", "limited_chat"));
    }
    let mut forced = None;
    if global_orchestrator {
        match port.provider_by_name("codex") {
            Ok(p) => forced = Some(p),
            Err(_) => return refuse(Answer::error(503, "Codex is unavailable for the global coordinator", "codex_unavailable")),
        }
    }
    let requested_provider = override_provider.clone().or_else(|| pinned.map(str::to_string)).filter(|p| !p.is_empty());
    let mut explicit = None;
    // A reattach adopts a running turn: the provider the caller names owns it.
    if forced.is_none() && body["mode"] == "reattach" {
        if let Some(name) = &override_provider {
            explicit = port.provider_by_name(name).ok().filter(|p| p.can_reattach);
        }
    }
    if let (None, None, Some(requested)) = (&forced, &explicit, &requested_provider) {
        let synthetic = if override_provider.is_some() || turn_model_override.is_some() {
            let mut synthetic = if topic.is_object() { topic.clone() } else { json!({}) };
            synthetic["provider"] = json!(override_provider.as_deref().or(pinned));
            synthetic["model"] = match &turn_model_override {
                Some(model) => json!(model),
                None => topic["model"].clone(),
            };
            Some(synthetic)
        } else {
            matched_topic.clone()
        };
        let unavailable = || {
            refuse(Answer::json(503, json!({
                "error": format!("Provider \"{requested}\" is unavailable. Connect it in Settings or choose another provider."),
                "code": "provider_unavailable", "provider": requested,
            })))
        };
        match port.resolve_provider(synthetic.as_ref()) {
            Ok(p) if p.connected => explicit = Some(p),
            Ok(_) | Err(ResolveError::Other(_)) => return unavailable(),
            Err(ResolveError::RoutingIncompatible { message, code, provider }) => {
                return refuse(Answer::json(409, obj(vec![("error", Some(message.into())), ("code", Some(code.into())), ("provider", provider.map(Value::from))])));
            }
        }
    }
    if let Some(id) = &topic_id {
        port.forget_browser_navigation(id);
    }
    let plan_mode = port.plan_mode_for(body["planMode"] == Value::Bool(true), port.effective_policy(&topic).or(topic["autonomyLevel"].as_str()));
    let fast_mode_requested = body["fastMode"] == Value::Bool(true);
    let messages = body.get("messages").cloned().unwrap_or(Value::Null);
    let is_reattach = body["mode"] == "reattach";
    let is_woken = body["mode"] == "woken";
    let adotta = is_reattach || is_woken;
    // A session token is an agent's credential too.
    let sent_by_agent = !port.is_internal() && (body["fromAgent"] == Value::Bool(true) || port.agent_auth_ok() || port.proven_session_key().is_some());
    let continuation = ["goalNudge", "hookNudge", "processExit", "subagentResults", "cardOutcome"].iter().any(|k| js::truthy(&body[*k])) || resume_attempt != 0;
    let sent_by_person = !sent_by_agent && !is_woken && !is_reattach && (!dispatched || person_dispatch) && !continuation && !port.is_machine_body(&body);
    let channel = sender.as_ref().filter(|s| sender_trusted && s["owner"] != Value::Bool(true));
    let mut message_sender = port.sender_of_request(&session_key, req.declared_sender.as_ref(), sent_by_agent, channel);
    if person_dispatch && !sent_by_agent {
        message_sender["byPerson"] = true.into();
    }

    let Some(list) = messages.as_array().filter(|a| !a.is_empty() || adotta) else {
        return refuse(Answer::json(400, json!({ "error": "messages array required" })));
    };
    let last = list.last().cloned().unwrap_or(Value::Null);
    if !adotta && last["role"] == "user" {
        if let Some(content) = last["content"].as_str() {
            if !content.is_empty() && port.is_blank_for_api(content) && content.chars().any(char::is_control) {
                return refuse(Answer::error(400, "message has no visible text", "blank_message"));
            }
        }
    }
    let subagent = port.subagent_of(&session_key);
    let native_child = subagent.as_ref().is_some_and(|s| s.runtime == "topics" && !s.adopted);
    if let (true, true, Some(child)) = (sent_by_agent, native_child, &subagent) {
        let id = &child.id;
        return refuse(Answer::error(409, &format!("this chat belongs to sub-agent {id}: its parent writes to it with send_to_agent(agent_id=\"{id}\")"), "subagent_chat"));
    }

    // Who wrote the words, and so what a `@` mention may tell the engine about.
    let writer = match port.guest_device() {
        Some(device) => MentionWriter::Guest(device),
        None if sender_trusted && sender.as_ref().is_none_or(|s| s["owner"] != Value::Bool(true)) => MentionWriter::Outsider,
        None if sent_by_person => MentionWriter::Person,
        None => MentionWriter::Machine,
    };
    let told = |words: &str| port.told_with_mentions(words, &writer, matched_topic.as_ref());

    // Project quota: a turn that is not a person's does not start in a paused project.
    if !adotta {
        let origin = port.chat_turn_origin(json!({
            "internal": port.is_internal(), "sentByAgent": sent_by_agent,
            "channelSender": sender_trusted && sender.as_ref().is_none_or(|s| s["owner"] != Value::Bool(true)),
            "body": body,
        }));
        if origin["kind"] != "person" {
            if let Some(project) = port.project_id_of_topic(topic_id.as_deref()).filter(|p| !p.is_empty()) {
                if !port.turn_gate_allowed(&origin, &project) {
                    let mut replay = body.clone();
                    if replay.is_object() {
                        if sent_by_agent {
                            replay["fromAgent"] = Value::Bool(true);
                        }
                        if origin["kind"] == "automation" {
                            replay["origin"] = "automation".into();
                            if let Some(source) = origin.get("source") {
                                replay["originSource"] = source.clone();
                            }
                        }
                    }
                    let text = idempotency_key.clone().unwrap_or_else(|| last["content"].as_str().unwrap_or("").to_string());
                    port.hold_until_resumed(&project, &format!("chat:{session_key}:{text}"), &session_key, stringify(&replay), &message_sender);
                    return refuse(Answer::json(202, json!({ "held": true, "code": "project_paused", "projectId": project })));
                }
            }
        }
    }
    if !adotta && port.quiet_skip() {
        return refuse(Answer::json(202, json!({ "held": true, "code": "quiet" })));
    }
    // Machine ceiling: a turn that starts by itself waits for room; a person's message never does.
    // A card's turn (`dispatched`) is gated by the dispatcher. The channels send it too, with
    // `turnKind: "auto"` on the ones no person wrote.
    let gated = !adotta
        && if dispatched {
            !person_dispatch && body["turnKind"] == "auto"
        } else {
            !sent_by_person
                || port.chat_turn_origin(json!({
                    "internal": port.is_internal(), "sentByAgent": sent_by_agent,
                    "channelSender": sender_trusted && sender.as_ref().is_none_or(|s| s["owner"] != Value::Bool(true)),
                    "body": body,
                }))["kind"] == "automation"
        };
    // A steer that finds no room is refused, not parked: its sender then queues it as a turn of its own.
    if gated && dispatched && body["steer"] == Value::Bool(true) && !port.machine_has_room(&session_key) {
        return refuse(Answer::error(409, "the machine is full", "machine_busy"));
    }
    if gated && port.is_internal() {
        if !port.machine_has_room(&session_key) {
            return Outcome::WaitPlace(session_key);
        }
    } else if gated {
        // A key of its own, so a message sent again after a restart is never taken twice.
        let mut replay = body.clone();
        if replay.is_object() {
            replay["clientMessageId"] = idempotency_key.clone().unwrap_or_else(|| format!("held-{}", port.new_uuid())).into();
            if sent_by_agent {
                replay["fromAgent"] = Value::Bool(true);
            }
            if !sent_by_person {
                replay["origin"] = "automation".into();
            }
        }
        let key = idempotency_key.clone().unwrap_or_else(|| last["content"].as_str().unwrap_or("").to_string());
        if port.hold_at_ceiling(&session_key, &key, stringify(&replay), &message_sender) {
            return refuse(Answer::json(202, json!({ "held": true, "code": "machine_busy" })));
        }
    }
    // Saving phase: a message of the app's composer in a non-work project asks first.
    if !adotta && body["origin"] == "composer" && sent_by_person && !port.is_internal() && matched_topic.is_some() {
        let typed = if last["role"] == "user" { last["content"].as_str().unwrap_or("") } else { "" };
        if !js::trim(typed).is_empty() {
            let author = req.author(port);
            if let Some(verdict) = port.saving_intercept(&session_key, typed, &body, author.as_ref()) {
                if verdict.get("held").is_some() {
                    return refuse(Answer::json(202, obj(vec![("held", Some(true.into())), ("code", Some("saving_phase".into())), ("until", verdict.get("until").cloned())])));
                }
                if verdict.get("pass").is_some() {
                    body["savingStoredRow"] = verdict["storedRow"].clone();
                }
                if verdict.get("released").is_some() {
                    return refuse(Answer::json(202, json!({ "released": true, "code": "saving_phase_lifted" })));
                }
            }
        }
    }

    // One turn per session.
    if !adotta {
        let live = port.is_streaming(&session_key);
        let ledger = port.turn_ledger(&session_key, resume_attempt > 0);
        if live.is_some() || ledger.as_ref().is_some_and(|l| l.open) {
            let live_message = live.as_ref().and_then(|l| l.get("messageId").cloned());
            if body["steer"] == Value::Bool(true) {
                let steer = SteerRequest {
                    key: idempotency_key.clone(), slot: slot.clone(), dispatched, dispatched_for: dispatched_for.clone(),
                    live_message_id: live_message.clone(), sent_by_agent, route: message_sender.get("route").cloned(), told: &told,
                    by_person: message_sender["byPerson"] == true,
                };
                if let Some(answer) = steer_into_running_turn(port, state, req, &body, &session_key, steer) {
                    register_recall(&session_key);
                    return refuse(answer);
                }
            }
            // Deliver when idle: held for the turn's end instead of the 409.
            let idle = if body["deliverWhenIdle"] == Value::Bool(true) { port.last_user_text(&messages) } else { String::new() };
            if !js::trim(&idle).is_empty() && !js::trim(&idle).starts_with('/') {
                let item = SteerItem {
                    id: format!("idle-{}", port.new_uuid()),
                    text: idle,
                    meta: SteerMeta {
                        key: idempotency_key.clone(), dispatched, dispatched_for: dispatched_for.clone(),
                        author: req.author(port), into: None,
                        replay: replay_fields(&body, sent_by_agent, sender_trusted || port.is_internal(), message_sender["byPerson"] == true),
                        route: message_sender.get("route").cloned(),
                    },
                };
                let answer = Answer::json(202, json!({ "queued": true, "steerId": item.id, "code": "queued_until_idle" }));
                return Outcome::Queued { answer, item };
            }
            let turn = ledger.map(|l| l.state);
            return refuse(Answer::json(409, obj(vec![
                ("error", Some("a response is already streaming for this session".into())),
                ("code", Some("stream_in_flight".into())),
                ("messageId", live_message),
                ("turn", turn),
            ])));
        }
    }

    if gated {
        port.gated_turn_opens(&session_key);
    }
    if body["steer"] != Value::Bool(true) {
        register_recall(&session_key);
    }
    // An answer the person gave earlier goes first.
    let mut carry = None;
    let mut carried: Vec<(String, String)> = Vec::new();
    let user_text = if last["role"] == "user" { last["content"].as_str().filter(|c| !c.is_empty()) } else { None };
    if let (true, Some(text)) = (port.has_answer_relay(), user_text) {
        if let Some(claimed) = body["questionAnswer"]["toolCallId"].as_str() {
            carry = port.relay_claim(&session_key, claimed);
            if carry.is_none() {
                return refuse(Answer::error(409, "this answer has already reached the model", "answer_not_owed"));
            }
            held_carry.clone_from(&carry);
        } else if sent_by_person && !js::trim(text).starts_with('/') {
            carry = port.relay_take_owed(&session_key);
            held_carry.clone_from(&carry);
            for answer in carry.iter().flat_map(|c| c["answers"].as_array().into_iter().flatten()) {
                let content = answer["content"].clone();
                let author = req.author(port);
                let stored = match port.append_local_message(&session_key, "user", &content, author.as_ref(), None, None) {
                    Ok(stored) => stored,
                    Err(error) => return refuse(Answer::Thrown(error)),
                };
                if let Some(topic) = &matched_topic {
                    port.broadcast_all(obj(vec![
                        ("type", Some("message:new".into())), ("topicId", topic.get("id").cloned()), ("sessionKey", Some(session_key.as_str().into())),
                        ("role", Some("user".into())), ("messageId", stored.get("id").cloned()), ("content", Some(content.clone())),
                        ("preview", Some(js::slice_value(&content, 100))),
                        ("blocks", stored.get("blocks").filter(|b| b.as_array().is_some_and(|a| !a.is_empty())).cloned()),
                    ]));
                }
                carried.push((js::display_opt(stored.get("id")), js::display(&content)));
            }
        }
    }
    // Under the words, what a `@` mention refers to and how to reach it: read, never stored.
    let turn_user_content = if carried.is_empty() {
        match &last["content"] {
            Value::Null => Value::from(""),
            content => content.clone(),
        }
    } else {
        let mut parts: Vec<String> = carried.iter().map(|c| c.1.clone()).collect();
        parts.push(js::display(&last["content"]));
        Value::from(parts.join("\n\n"))
    };
    let turn_user_content = match turn_user_content {
        Value::String(text) => Value::from(told(&text)),
        other => other,
    };
    let mut scope = TurnScope {
        body, session_key, matched_topic, messages, last_user_msg: last, turn_user_content,
        idempotency_key, idempotency_slot: slot, resume_attempt, dispatched, dispatched_for, board_agent_turn,
        global_orchestrator, forced_global_provider: forced, explicit_provider: explicit, turn_model_override,
        plan_mode, fast_mode_requested, is_reattach, is_woken, adotta_turno_vivo: adotta,
        native_child_chat: native_child, sent_by_agent, sent_by_person, sender: message_sender, continuation, carry, carried,
        ..TurnScope::default()
    };
    match super::prepare_turn_messages(port, req, &mut scope) {
        Some(answer) => refuse(answer),
        None => Outcome::Proceed(Box::new(scope)),
    }
}
