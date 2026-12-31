//! `routeChat` of `chat.ts`: the refusals and holds of `POST /api/chat`, in order.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

use serde_json::{json, Value};
use topics_server_core::js::stringify;
use topics_server_shared::server::mention_facts::MentionWriter;

use super::own_words::drop_server_fields;
use super::steering::{replay_fields, steer_into_running_turn, SteerItem, SteerMeta, SteerRequest};
use super::waiting::{held_mark, Batch, Taken, Waiting, WaitingRoom, PAUSED_PROJECT};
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
    /// The message is already in line and its owner sends it again: it is not
    /// a second copy of itself. Only server code sets it.
    pub from_waiting: bool,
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
    /// The messages waiting for a turn, and the chats whose turn is opening.
    pub room: WaitingRoom,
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
    /// ceiling: once there is one, the same request goes through the gate again,
    /// as the owner (`from_waiting`) of the key it is in line under.
    WaitPlace { session_key: String, key: Option<String> },
    Proceed(Box<TurnScope>),
}

/// A phone whose request was never answered asks by the message's own key, and
/// one that asks late asks of a Stop memory has forgotten (CHAT-QUEUE-12).
pub fn followed_by_key(
    room: &WaitingRoom,
    steer_state: impl Fn(&str) -> Option<Value>,
    row_stored: impl Fn(&str) -> Option<String>,
    session_key: &str,
    id: &str,
) -> Option<Value> {
    if let Some(listed) = room.get(session_key, id) {
        return steer_state(&listed.id).or_else(|| Some(json!({ "state": if listed.stopped { "held" } else { "pending" } })));
    }
    if let Some(row) = row_stored(id) {
        return Some(json!({ "state": "taken", "messageId": row }));
    }
    room.was_handed_back(session_key, id).then(|| json!({ "state": "held" }))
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
        // A listed message with a row and no turn is sent again by its owner:
        // that row is its own. While a turn holds it, a sender that waits for
        // the chat keeps waiting, as that turn may still give it back.
        let listed = idempotency_key.as_deref().filter(|_| req.from_waiting).and_then(|k| state.room.get(&session_key, k)).filter(|w| w.row.is_some());
        // A paused message sent again by whoever wrote it is told it is held, below.
        let held_again = !req.from_waiting && idempotency_key.as_deref().and_then(|k| state.room.get(&session_key, k)).is_some_and(|w| w.held_by_pause() && !w.taken);
        match listed {
            Some(w) if w.taken && !w.volatile => return refuse(Answer::json(409, json!({ "error": "a response is already streaming for this session", "code": "stream_in_flight" }))),
            Some(Waiting { row: Some(row), taken: false, .. }) => body["savingStoredRow"] = row.into(),
            _ => {
                if let Some(already) = already.filter(|a| !a.is_empty() && !is_held_row && !held_again) {
                    return refuse(Answer::json(409, json!({ "error": "message already accepted", "code": "duplicate_message", "messageId": already })));
                }
            }
        }
    }
    // The resume sweep sends a stored message again: its row is the one it has.
    if let Some(row) = body["resumeRow"].as_str().map(str::to_string) {
        body["savingStoredRow"] = row.into();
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
    let mention_topic = matched_topic.clone();
    let told = |words: &str| port.told_with_mentions(words, &writer, mention_topic.as_ref());
    // Words for the model, which a turn can carry beside its own message. A
    // command, an answer to a question and a scheduled job need their own turn,
    // and a turn-end nudge is a verdict on one row: any other turn outdates it.
    let words = if !adotta && !global_orchestrator && last["role"] == "user" { last["content"].as_str() } else { None };
    let words = words.filter(|t| {
        let t = js::trim(t);
        !t.is_empty() && !t.starts_with('/') && !js::truthy(&body["questionAnswer"]) && !js::truthy(&body["scheduledJob"]) && !js::truthy(&body["hookNudge"])
    });
    // 202 means taken: the same message sent again while it waits is not another one.
    if let (Some(text), false) = (words, req.from_waiting) {
        let author = req.author(port);
        let found = state.room.find(&session_key, idempotency_key.as_deref(), text, &author, &message_sender);
        // «Send now» on a message a phone handed over (CHAT-QUEUE-12) is no resend: it goes on to join the turn.
        let joins = |w: &Waiting| body["steer"] == Value::Bool(true) && w.body["handedOver"] == Value::Bool(true) && !w.taken && port.takes_steer(&session_key);
        if let Some(waiting) = found.filter(|w| !joins(w)) {
            if waiting.held_by_pause() {
                return refuse(Answer::json(202, json!({ "held": true, "code": "project_paused", "projectId": waiting.body[PAUSED_PROJECT], "duplicate": true })));
            }
            return refuse(Answer::json(202, json!({ "queued": true, "steerId": waiting.id, "duplicate": true, "code": "queued_until_idle" })));
        }
    }
    // What the model reads of a message is worked out with its own writer, when it
    // arrives: a turn that carries several never reads one with another's rights.
    let kept_body = |body: &Value, text: &str| {
        let mut kept = body.clone();
        if let Some(kept) = kept.as_object_mut() {
            kept.insert("modelText".into(), told(text).into());
            for transient in ["messages", "steer", "deliverWhenIdle", "savingStoredRow", "resumeRow"] {
                kept.remove(transient);
            }
            // Told from the credential too, which a later send does not carry.
            if sent_by_agent {
                kept.insert("fromAgent".into(), true.into());
            }
        }
        kept
    };
    let in_line = |req: &ChatRequest, body: &Value, id: String, key: String, text: &str, volatile: bool, taken: bool| -> Result<(), String> {
        // A row written before the turn (the saving phase) is not written again.
        let row = body["savingStoredRow"].as_str().map(str::to_string);
        state.room.join(&session_key, Waiting { id: id.clone(), key, text: text.to_string(), author: req.author(port), sender: message_sender.clone(), body: kept_body(body, text), row, volatile, taken, ..Waiting::default() })?;
        port.waiting_in_line(&session_key, &id);
        Ok(())
    };
    // 202 says the message is written: what the disk did not take is not answered so.
    let not_saved = |error: String| Answer::error(503, &format!("the message was not saved, send it again: {error}"), "waiting_not_saved");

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
                    // A key of its own before the copy reaches the disk, so a copy sent again is never a second row.
                    let own_key = idempotency_key.clone().unwrap_or_else(|| format!("held-{}", port.new_uuid()));
                    if let Some(replay) = replay.as_object_mut() {
                        replay.insert("clientMessageId".into(), own_key.clone().into());
                        // Set again from the line: carried along, it would send a delivered message twice.
                        replay.remove("savingStoredRow");
                    }
                    if let Err(error) = port.hold_until_resumed(&project, &format!("chat:{session_key}:{own_key}"), &session_key, stringify(&replay), &message_sender) {
                        return refuse(not_saved(error));
                    }
                    // Words somebody sent are shown in the chat and go with the next turn
                    // a person opens. A goal nudge and a resumed turn are asked again instead.
                    if let Some(text) = words.filter(|_| body["goalNudge"].is_null() && body["resumeRow"].is_null() && resume_attempt == 0) {
                        let mut kept = kept_body(&replay, text);
                        kept[PAUSED_PROJECT] = project.clone().into();
                        let waiting = Waiting {
                            id: own_key.clone(), key: own_key, text: text.to_string(), author: req.author(port),
                            sender: message_sender.clone(), body: kept, ..Waiting::default()
                        };
                        show_held(port, state, &session_key, matched_topic.as_ref(), waiting);
                    }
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
            let key = words.map(|text| {
                let key = idempotency_key.clone().unwrap_or_else(|| format!("waiting-{}", port.new_uuid()));
                // Its sender holds the connection and has no answer yet.
                // Only in memory, as its sender still holds it: nothing to fail.
                let _ = in_line(req, &body, key.clone(), key.clone(), text, true, false);
                key
            });
            return Outcome::WaitPlace { session_key, key };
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
        let own_key = replay["clientMessageId"].as_str().unwrap_or_default().to_string();
        let held = match port.hold_at_ceiling(&session_key, &own_key, stringify(&replay), &message_sender) {
            Ok(held) => held,
            Err(error) => return refuse(not_saved(error)),
        };
        if held {
            let Some(text) = words else { return refuse(Answer::json(202, json!({ "held": true, "code": "machine_busy" }))) };
            // The ceiling keeps it on disk and sends it again.
            let _ = in_line(req, &body, own_key.clone(), own_key.clone(), text, true, false);
            return refuse(Answer::json(202, json!({ "held": true, "code": "machine_busy", "steerId": own_key })));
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

    // One turn per session. The requests run on threads of their own and the
    // stream is registered well after this check: the first to pass holds the
    // chat until it is.
    let mut opening = None;
    if !adotta {
        opening = state.room.open(&session_key);
        let live = port.is_streaming(&session_key);
        let ledger = port.turn_ledger(&session_key, resume_attempt > 0);
        if opening.is_none() || live.is_some() || ledger.as_ref().is_some_and(|l| l.open) {
            let live_message = live.as_ref().and_then(|l| l.get("messageId").cloned());
            if body["steer"] == Value::Bool(true) {
                // That message leaves the line, for the turn to take it under a new id.
                if let Some(key) = idempotency_key.as_deref().filter(|_| port.takes_steer(&session_key)) {
                    state.room.leave_handed_over(&session_key, key);
                }
                // Until the turn says it read it, the message is on disk and held
                // by that turn: a server killed meanwhile sends it at the next start.
                let key = idempotency_key.clone().or_else(|| words.map(|_| format!("steer-{}", port.new_uuid())));
                let listed = key.as_deref().filter(|key| state.room.get(&session_key, key).is_none()).zip(words);
                if let Some((key, text)) = listed {
                    if let Err(error) = in_line(req, &body, key.to_string(), key.to_string(), text, false, true) {
                        return refuse(not_saved(error));
                    }
                }
                let steer = SteerRequest {
                    key: key.clone(), slot: slot.clone(), dispatched, dispatched_for: dispatched_for.clone(),
                    live_message_id: live_message.clone(), sent_by_agent, route: message_sender.get("route").cloned(), told: &told,
                    by_person: message_sender["byPerson"] == true,
                };
                if let Some(answer) = steer_into_running_turn(port, state, req, &body, &session_key, steer) {
                    if let (Some(key), Answer::Json { body, .. }) = (&key, &answer) {
                        if let Some(id) = body["steerId"].as_str() {
                            state.room.rename(&session_key, key, id);
                            port.waiting_in_line(&session_key, id);
                        }
                    }
                    register_recall(&session_key);
                    return refuse(answer);
                }
                if let Some((key, _)) = listed {
                    state.room.leave(&session_key, key);
                }
            }
            // Deliver when idle, and a steer the running turn does not take:
            // held for the turn's end instead of the 409.
            let held = body["deliverWhenIdle"] == Value::Bool(true) || body["steer"] == Value::Bool(true);
            if let (true, Some(idle)) = (held, words) {
                let fresh = format!("idle-{}", port.new_uuid());
                let key = idempotency_key.clone().unwrap_or_else(|| fresh.clone());
                // Already listed (held, and now due): its sender asks about that id.
                let id = state.room.get(&session_key, &key).map_or(fresh, |w| w.id);
                if let Err(error) = in_line(req, &body, id.clone(), key.clone(), idle, false, false) {
                    return refuse(not_saved(error));
                }
                let item = SteerItem {
                    id,
                    text: idle.to_string(),
                    meta: SteerMeta {
                        key: Some(key), dispatched, dispatched_for: dispatched_for.clone(),
                        author: req.author(port), into: None,
                        replay: replay_fields(&body, sent_by_agent, sender_trusted || port.is_internal(), message_sender["byPerson"] == true),
                        route: message_sender.get("route").cloned(),
                        // The server's own request keeps the marks of its row when sent again.
                        restored: req.server_built || port.is_internal(),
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
    // Who else waits for this chat goes in this turn: one row each, in order of arrival.
    let Taken { before, after, own } = match words {
        Some(_) => {
            let own_key = idempotency_key.as_deref().filter(|_| req.from_waiting);
            state.room.take(&session_key, own_key, body["resumeRow"].as_str(), &body)
        }
        None => Taken::default(),
    };
    let mut batch: Vec<String> = if adotta { state.room.adopt(&session_key) } else { Vec::new() };
    // What the model reads: the owed answers are the writer's own.
    let mut read: Vec<String> = carried.iter().map(|c| told(&c.1)).collect();
    for waiting in &before {
        match store_waiting(port, state, &session_key, matched_topic.as_ref(), waiting) {
            Ok(row) => {
                read.push(read_of(waiting));
                carried.push(row);
                batch.push(waiting.key.clone());
            }
            Err(error) => {
                eprintln!("[chat] {session_key}: a waiting message was not stored: {error}");
                drop(Batch::new(&state.room, &session_key, vec![waiting.key.clone()]));
            }
        }
    }
    // Under the words, what a `@` mention refers to and how to reach it: read, never stored.
    let own_words = |words: &str| own.as_ref().and_then(|w| w.body["modelText"].as_str().map(str::to_string)).unwrap_or_else(|| told(words));
    let turn_user_content = if carried.is_empty() && after.is_empty() {
        match &last["content"] {
            Value::Null => Value::from(""),
            Value::String(text) => Value::from(own_words(text)),
            content => content.clone(),
        }
    } else {
        read.push(own_words(&js::display(&last["content"])));
        read.extend(after.iter().map(read_of));
        Value::from(read.join("\n\n"))
    };
    let mut scope = TurnScope {
        body, session_key, matched_topic, messages, last_user_msg: last, turn_user_content,
        idempotency_key, idempotency_slot: slot, resume_attempt, dispatched, dispatched_for, board_agent_turn,
        global_orchestrator, forced_global_provider: forced, explicit_provider: explicit, turn_model_override,
        plan_mode, fast_mode_requested, is_reattach, is_woken, adotta_turno_vivo: adotta,
        native_child_chat: native_child, sent_by_agent, sent_by_person, sender: message_sender, continuation, carry, carried, opening,
        ..TurnScope::default()
    };
    if let Some(answer) = super::prepare_turn_messages(port, req, &mut scope) {
        // Nothing starts: what was taken waits again.
        batch.extend(after.iter().chain(own.iter()).map(|w| w.key.clone()));
        drop(Batch::new(&state.room, &scope.session_key, batch));
        return refuse(answer);
    }
    // A message that travels with others, or was in line itself, stays listed
    // with them until the model speaks.
    if let (Some(row), Some(text)) = (scope.lead_row.clone(), words_of(&scope.last_user_msg)) {
        if own.is_some() || !before.is_empty() || !after.is_empty() {
            let waiting = match own {
                Some(own) => {
                    // Sent again by the machine ceiling, nobody else says its row:
                    // whoever asks about its 202 would read `pending` for hours.
                    port.waiting_taken(&scope.session_key, &own.id, &row);
                    Waiting { row: Some(row), ..own }
                }
                None => {
                    let key = scope.idempotency_key.clone().filter(|k| !k.is_empty()).unwrap_or_else(|| format!("row-{row}"));
                    let text_of_lead = text.clone();
                    Waiting { id: key.clone(), key, text, author: req.author(port), sender: scope.sender.clone(), body: kept_body(&scope.body, &text_of_lead), row: Some(row), ..Waiting::default() }
                }
            };
            batch.push(waiting.key.clone());
            state.room.bind(&scope.session_key, waiting, after.first().map(|w| w.key.as_str()));
        }
    }
    // Those that arrived after this message are written after its row.
    for waiting in &after {
        match store_waiting(port, state, &scope.session_key, scope.matched_topic.as_ref(), waiting) {
            Ok(row) => {
                scope.carried.push(row);
                batch.push(waiting.key.clone());
            }
            Err(error) => {
                eprintln!("[chat] {}: a waiting message was not stored: {error}", scope.session_key);
                drop(Batch::new(&state.room, &scope.session_key, vec![waiting.key.clone()]));
            }
        }
    }
    scope.batch = Batch::new(&state.room, &scope.session_key, batch);
    Outcome::Proceed(Box::new(scope))
}

/// What the model reads of a waiting message: with the note worked out for its
/// own writer when it arrived, or the bare words when there is none.
fn read_of(waiting: &Waiting) -> String {
    waiting.body["modelText"].as_str().unwrap_or(&waiting.text).to_string()
}

/// Writes the row of a message the pause holds and lists it, so the chat shows
/// it and the next turn carries it. The pause has its own copy already: a
/// failure here costs the sight of it, not the message.
fn show_held(port: &impl IntakePort, state: &IntakeState, session_key: &str, topic: Option<&Value>, mut waiting: Waiting) {
    if let Some(listed) = state.room.get(session_key, &waiting.key) {
        if listed.row.is_some() || listed.taken {
            return;
        }
        // In line without a row (under the ceiling, or queued): listed anew, as held.
        state.room.leave(session_key, &waiting.key);
        waiting.id = listed.id;
    }
    // The project went on meanwhile and its send wrote the row.
    if port.row_stored_under_key(session_key, &waiting.key).is_some() {
        return;
    }
    let key = waiting.key.clone();
    let written = state.room.join(session_key, waiting.clone()).and_then(|()| {
        let content = Value::from(waiting.text.as_str());
        let stored = port.append_local_message(session_key, "user", &content, waiting.author.as_ref(), waiting_marks(port, &waiting).as_ref(), Some(&key))?;
        Ok((content, stored))
    });
    let (content, stored) = match written {
        Ok(written) => written,
        Err(error) => {
            eprintln!("[chat] {session_key}: a held message is not shown in its chat: {error}");
            state.room.leave(session_key, &key);
            return;
        }
    };
    let row = js::display_opt(stored.get("id"));
    state.room.bind(session_key, Waiting { row: Some(row.clone()), ..waiting }, None);
    state.room.release(session_key, std::slice::from_ref(&key));
    port.idempotency_remember(&format!("{session_key} {key}"), &row);
    if let Some(topic) = topic {
        let mut blocks = stored["blocks"].as_array().cloned().unwrap_or_default();
        blocks.push(held_mark());
        port.broadcast_all(obj(vec![
            ("type", Some("message:new".into())), ("topicId", topic.get("id").cloned()), ("sessionKey", Some(session_key.into())),
            ("role", Some("user".into())), ("messageId", stored.get("id").cloned()), ("content", Some(content.clone())),
            ("preview", Some(js::slice_value(&content, 100))),
            ("blocks", Some(blocks.into())),
            ("clientMessageId", Some(key.as_str().into())),
        ]));
        super::bump_topic_activity(port, topic);
    }
}

/// The marks of the row of a message that waited.
fn waiting_marks(port: &impl IntakePort, waiting: &Waiting) -> Option<Value> {
    let field = |name: &str| waiting.body.get(name).cloned();
    port.user_row_marks(obj(vec![
        ("goalNudge", field("goalNudge")),
        ("hookNudge", field("hookNudge")),
        ("hookAsker", field("hookAsker")),
        ("toolBudgetResume", field("toolBudgetResume")),
        ("dispatched", Some((waiting.body["dispatched"] == Value::Bool(true)).into())),
        ("commentIds", field("dispatchedFor")),
        ("processExit", field("processExit")),
        ("subagentResults", field("subagentResults")),
        ("subagentResultsShown", field("subagentResultsShown")),
        ("cardOutcome", field("cardOutcome")),
        ("route", waiting.sender.get("route").cloned()),
        ("cards", waiting.sender.get("cards").cloned()),
        ("byPerson", waiting.sender.get("byPerson").cloned()),
    ]))
}

/// The row of a message that waited: `(rowId, content)`.
fn store_waiting(port: &impl IntakePort, state: &IntakeState, session_key: &str, topic: Option<&Value>, waiting: &Waiting) -> Result<(String, String), String> {
    // Written by the pause, or by a turn that never reached the model: the row is
    // there. Its sender may hold the id of a 202 of the machine ceiling.
    if let Some(row) = &waiting.row {
        port.waiting_taken(session_key, &waiting.id, row);
        return Ok((row.clone(), waiting.text.clone()));
    }
    let marks = waiting_marks(port, waiting);
    let content = Value::from(waiting.text.as_str());
    // Listed on disk before its row: the insert links the two in one write.
    state.room.join(session_key, Waiting { volatile: false, ..waiting.clone() })?;
    let stored = port.append_local_message(session_key, "user", &content, waiting.author.as_ref(), marks.as_ref(), Some(&waiting.key))?;
    let row = js::display_opt(stored.get("id"));
    state.room.bind(session_key, Waiting { row: Some(row.clone()), ..waiting.clone() }, None);
    port.idempotency_remember(&format!("{session_key} {}", waiting.key), &row);
    port.waiting_taken(session_key, &waiting.id, &row);
    if let Some(topic) = topic {
        port.broadcast_all(obj(vec![
            ("type", Some("message:new".into())), ("topicId", topic.get("id").cloned()), ("sessionKey", Some(session_key.into())),
            ("role", Some("user".into())), ("messageId", stored.get("id").cloned()), ("content", Some(content.clone())),
            ("preview", Some(js::slice_value(&content, 100))),
            ("blocks", stored.get("blocks").filter(|b| b.as_array().is_some_and(|a| !a.is_empty())).cloned()),
            ("clientMessageId", Some(waiting.key.as_str().into())),
        ]));
        super::bump_topic_activity(port, topic);
    }
    Ok((row, waiting.text.clone()))
}

fn words_of(message: &Value) -> Option<String> {
    message["content"].as_str().filter(|_| message["role"] == "user").map(str::to_string)
}
