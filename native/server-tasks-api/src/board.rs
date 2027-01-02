//! `tasks-board.ts`: the human board API, `/api/boards/:projectId/...`,
//! project-scoped, actor "human".

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection};
use topics_server_core::{js, page, step_owners};

use crate::api::Reply;
use crate::board_list::{board_list_body, parse_done_limit, ListQuery};
use crate::call::{
    either, field, flag, match_route, not_found, object, ok, param, refuse, reply, reply_text, revalidate, spread, status, str_of, string, strings, task_not_found, truthy,
    utf16_head, Call, Detached, Routed,
};
use crate::guards::{asked_on, checks_red_gate, filter_media, follow_status, parse_patch, refuse_archived, reject_delivery_patch, said_as_question, take_status_reason, with_status_reason};
use crate::{owner_archive, shared::open_ticket};
use crate::patch::{js_trim, Parsed, Scope};
use crate::ports::PortError;
use crate::scheduled_change::{change, tell_waiting};
use crate::routed_answer::{no_resume_button, resumes_nobody, bound_root, root_or};

/// Who signs the writes of one request, and where the gesture came from.
pub(crate) struct Board {
    pub(crate) signer: String,
    pub(crate) origin: &'static str,
}

fn invalid(message: &str) -> Routed {
    refuse(400, message, "invalid_input")
}

fn invalid_reference() -> Routed {
    refuse(400, "invalid task reference", "invalid_reference")
}

/// `dispatcher.resume(...)`: the port starts the turn and returns.
fn resume(call: &Call, task_id: &str, message: String, opts: Value, after: &str) {
    if let Err(error) = call.ports.dispatcher_resume(json!(task_id), json!(message), opts) {
        eprintln!("[Tasks] resume after {after} failed for {task_id}: {error}");
    }
}

fn sweep_later(call: &mut Call, project_id: &str, task_id: &str, reason: &'static str, extra: Vec<Value>, after: &'static str) {
    let (project, task) = (project_id.to_string(), task_id.to_string());
    call.later(move |d: &Detached| {
        let over = crate::reap::Sweep { extra, ..Default::default() };
        if let Err(error) = crate::reap::sweep_remote_delivery(&*d.ports, &project, &task, reason, over) {
            eprintln!("[land] remote cleanup after {after} failed for {task}: {error}");
        }
    });
}

fn card_tree_ids(call: &Call, root: &str) -> Result<Vec<String>, PortError> {
    let mut ids: Vec<String> = Vec::new();
    let mut pending = vec![root.to_string()];
    while let Some(id) = pending.pop() {
        if ids.contains(&id) {
            continue;
        }
        if let Some(got) = call.get(&id, None)? {
            pending.extend(got["children"].as_array().into_iter().flatten().map(|c| field(c, "id")));
        }
        ids.push(id);
    }
    Ok(ids)
}

/// Back to `todo` with the fresh-session note: a reject with nobody to resume.
pub(crate) fn requeue_unbound_reject(call: &Call, board: &Board, task_id: &str, project_id: &str) -> Result<(Value, bool), PortError> {
    let back = call.ports.svc_update(json!({
        "taskId": task_id, "actor": "human", "by": board.signer, "projectId": project_id,
        "patch": { "status": "todo" }, "origin": board.origin,
    }))?;
    // The requeue is what matters.
    let _ = call.comment(json!({ "taskId": task_id, "author": "system", "kind": "service", "content": call.constant("FRESH_SESSION_NOTE")? }));
    call.task_updated(project_id, back.clone())?;
    let queued = str_of(&back, "status") == Some("todo");
    if queued && call.has("dispatcher")? {
        call.ports.dispatcher_on_enter_todo(json!(project_id), json!(task_id))?;
    }
    Ok((back, queued))
}

/// Parks first, then cuts the turn. `None`: there was no live agent.
fn detach_live_agent(call: &Call, board: &Board, task: &Value, reason: &str, cause: &str) -> Result<Option<Value>, PortError> {
    let note = call.constant(reason)?;
    if !truthy(&call.ports.cut_live_turn(task.clone(), note.clone(), json!(cause))?) {
        return Ok(None);
    }
    let parked = call.ports.svc_release(json!({
        "taskId": task["id"], "requeue": false, "by": board.signer, "reason": note, "parkState": call.constant("PARKED_STOPPED")?,
    }))?;
    Ok((!parked.is_null()).then_some(parked))
}

fn scheduled_error(call: &Call, error: PortError) -> Routed {
    Ok(Some(match error.status.filter(|_| error.name == "ScheduledCardsError") {
        Some(code) => reply(&json!({ "error": error.message }), code),
        None => crate::guards::fail_in(call, &error),
    }))
}

/// A recurrence body as sent: wrong types become empty values and the service refuses them.
fn scheduled_body(call: &mut Call) -> (Value, bool) {
    let body = call.body();
    let text = |key: &str| Some(json!(str_of(&body, key).unwrap_or("")));
    let only_enabled = body.as_object().is_some_and(|o| o.len() == 1) && flag(&body, "enabled").is_some();
    let input = object([
        ("text", text("text")),
        ("status", text("status")),
        ("labels", body.get("labels").cloned()),
        ("cron", text("cron")),
        ("timeZone", body.get("timeZone").filter(|v| v.is_string()).cloned()),
        ("enabled", body.get("enabled").filter(|v| v.is_boolean()).cloned()),
    ]);
    (input, only_enabled)
}

fn scheduled_create(call: &mut Call, project_id: &str) -> Routed {
    let run = |call: &mut Call| -> Routed {
        let (mut input, _) = scheduled_body(call);
        input["projectId"] = json!(project_id);
        // Born off unless the person made it.
        if let Some(map) = input.as_object_mut() {
            map.shift_remove("enabled");
        }
        if !truthy(&call.ports.is_verified_person(call.headers())?) {
            input["enabled"] = json!(false);
        }
        let card = call.ports.scheduled_cards_create(input)?;
        // It stays reserved, but whoever expects it to run has to hear that it will not yet.
        if truthy(&card["awaitingOwner"]) {
            tell_waiting(call, &card, format!("The scheduled card \"{}\" is waiting for you", field(&card, "text")), "scheduled-card")?;
        }
        status(201, card)
    };
    match run(call) {
        Ok(answer) => Ok(answer),
        Err(error) => scheduled_error(call, error),
    }
}

fn scheduled_item(call: &mut Call, project_id: &str, schedule_id: &str) -> Option<Routed> {
    let run = |call: &mut Call| -> Routed {
        if call.req.method == "DELETE" {
            call.ports.scheduled_cards_remove(json!(schedule_id), json!(project_id))?;
            return ok(json!({ "ok": true }));
        }
        let (input, only_enabled) = scheduled_body(call);
        let enabled = input.get("enabled") == Some(&json!(true));
        if enabled && !truthy(&call.ports.is_verified_person(call.headers())?) {
            return status(403, call.ports.person_only_body(json!("switching a scheduled card on"))?);
        }
        if only_enabled {
            return ok(call.ports.scheduled_cards_set_enabled(json!(schedule_id), json!(project_id), json!(enabled))?);
        }
        change(call, project_id, schedule_id, input)
    };
    matches!(call.req.method.as_str(), "PATCH" | "DELETE").then(|| match run(call) {
        Ok(answer) => Ok(answer),
        Err(error) => scheduled_error(call, error),
    })
}

fn intake_suggest(call: &mut Call, project_id: &str) -> Routed {
    let body = call.body();
    call.tried(|call| {
        let text = str_of(&body, "text").unwrap_or("").to_string();
        let description = json!(str_of(&body, "description"));
        if js_trim(&text).is_empty() {
            return ok(json!({ "proposal": null }));
        }
        let board = crate::intake::resolve_board_id(call, project_id, &json!(text), &description, false)?;
        if board == call.text("UNASSIGNED_PROJECT_ID")? {
            return ok(json!({ "proposal": null }));
        }
        // Root cards only: a step is somebody else's checklist, not a destination.
        let cards = call.ports.svc_list(json!({ "scope": "project", "projectId": board, "rootsOnly": true, "withDescription": true }))?;
        let candidates: Vec<Value> = cards
            .as_array()
            .into_iter()
            .flatten()
            .map(|t| object(["id", "text", "description", "status", "updatedAt"].map(|k| (k, t.get(k).cloned()))))
            .collect();
        let proposal = call.ports.propose_link(json!({
            "text": text, "description": description, "candidates": candidates, "excludeTaskId": str_of(&body, "excludeTaskId"),
        }))?;
        ok(json!({ "proposal": proposal, "projectId": board }))
    })
}

/// `?labels=a,b` filtered by the closed vocabulary: an unknown filter shows everything.
fn parse_labels(call: &Call, raw: Option<&str>) -> Result<Option<Vec<String>>, PortError> {
    let mut wanted = Vec::new();
    for label in raw.unwrap_or("").split(',').map(js_trim) {
        if !label.is_empty() && truthy(&call.ports.is_task_label(json!(label))?) {
            wanted.push(label.to_string());
        }
    }
    Ok((!wanted.is_empty()).then_some(wanted))
}

fn list_cards(call: &mut Call, project_id: &str) -> Routed {
    let labels = parse_labels(call, call.req.param("labels"))?;
    let status = call.req.param("status").map(String::from);
    let archived = matches!(call.req.param("archived"), Some("1" | "true"));
    let done_limit = parse_done_limit(call.req.param("doneLimit"));
    call.tried(|call| {
        let status = crate::guards::as_task_status(call, status.as_deref())?;
        let body = board_list_body(call, ListQuery { project_id, status, labels, archived, done_limit, from: page::parse_from(call.req.param("from")) })?;
        Ok(Some(revalidate(call, reply_text(body, 200))))
    })
}

fn create_card(call: &mut Call, board: &Board, project_id: &str) -> Routed {
    let body = call.body();
    let null = Value::Null;
    let get = |key: &str| body.get(key).unwrap_or(&null);
    let ask = either(&body, "human_ask", "humanAsk").cloned().unwrap_or(Value::Null);
    let ask_class = either(&body, "human_ask_class", "humanAskClass").cloned().unwrap_or(Value::Null);
    // A card born in review with a question: the same class gate as the PATCH.
    let reserved = call.ports.resolve_reserved_ask_classes()?;
    let refusal = call.ports.ask_class_refusal(ask.clone(), ask_class.clone(), reserved)?;
    if truthy(&refusal) {
        return status(400, json!({ "error": format!("human_ask_class: {}", string(&refusal)), "code": "unapplicable_field", "fields": ["human_ask_class"] }));
    }
    let restart = call.ports.restart_ask_refusal(ask)?;
    if truthy(&restart) {
        return status(400, json!({ "error": format!("human_ask: {}", string(&restart)), "code": "unapplicable_field", "fields": ["human_ask"] }));
    }
    let snapshot = call.ports.task_model_snapshot()?;
    if !truthy(&call.ports.is_task_model_current(get("model").clone(), snapshot.clone())?) {
        return status(400, call.ports.stale_task_model_error(get("model").clone(), snapshot)?);
    }
    call.tried(|call| {
        let parent = truthy(get("parentTaskId"));
        // A reminder mirrored by the sync lands on the board its title names.
        let source = || call.ports.resolve_created_source(call.headers(), body.clone());
        let by_title = truthy(&call.ports.is_reminder_sync_source(source()?)?) && !parent;
        let resolved = crate::intake::resolve_board_id(call, project_id, get("text"), get("description"), by_title)?;
        // A step of a card already on that board follows its parent, wherever it is.
        let on_parent_board = match get("parentTaskId").as_str() {
            Some(id) => call.task(id, None)?.as_ref().and_then(|t| str_of(t, "projectId")) == Some(resolved.as_str()),
            None => false,
        };
        let effective = if on_parent_board { resolved } else { crate::intake::target_board(call, &resolved)? };
        // Absent = the board's default machine; null = this machine; an id must be known.
        let machine = match body.get("machineId") {
            Some(Value::Null) => Some(Value::Null),
            Some(Value::String(m)) if m.is_empty() => Some(Value::Null),
            Some(m) if m.is_string() => Some(m.clone()),
            _ => None,
        };
        if let Some(id) = machine.as_ref().and_then(Value::as_str) {
            if !truthy(&call.ports.machine_get(json!(id))?) {
                return status(400, json!({ "error": format!("machineId \"{id}\" is not a known machine"), "code": "unknown_machine" }));
            }
        }
        // The ceiling on automatic cards.
        let created_by = call.ports.resolve_created_by(call.headers(), body.clone())?;
        let origin_topic = either(&body, "originTopicId", "origin_topic_id").cloned().unwrap_or(Value::Null);
        let automation = |call: &Call| -> Result<bool, PortError> { Ok(truthy(&call.ports.is_automation_creator(created_by.clone())?)) };
        if !parent && automation(call)? {
            let topic = call.ports.known_topic_id(origin_topic.clone())?;
            if truthy(&call.ports.topic_is_node_run(topic)?) {
                return status(409, call.constant("NODE_RUN_CREATE_REFUSAL")?);
            }
        }
        let fingerprint = json!(str_of(&body, "fingerprint"));
        let text = str_of(&body, "text").unwrap_or("");
        let description = json!(str_of(&body, "description"));
        // A fault card goes where its cure is, one per fault.
        let cure = if parent {
            Value::Null
        } else {
            call.ports.place_cure_card(json!({
                "projectId": effective, "text": text, "description": description, "cureRepo": str_of(&body, "cure_repo"),
                "createdBy": created_by, "fingerprint": fingerprint, "allowDuplicate": get("allow_duplicate") == &json!(true),
            }))?
        };
        if str_of(&cure, "kind") == Some("merged") {
            crate::shared::announce_moved(call, &cure["task"], str_of(&cure, "movedFrom"))?;
            return ok(spread(&cure["task"], json!({ "id": cure["answerId"], "merged": true })));
        }
        let effective = str_of(&cure, "projectId").map(String::from).unwrap_or(effective);
        let cause = cure.get("fingerprint").filter(|f| !f.is_null()).cloned();
        // A step of a checklist is the agent's own plan, not a new card.
        let gate = if parent {
            json!({ "kind": "proceed" })
        } else {
            let source = source()?;
            call.ports.gate_automation_card(json!({
                "projectId": effective, "text": text, "description": description, "createdBy": created_by,
                "fingerprint": cause.as_ref().unwrap_or(&fingerprint), "noNearTitle": cure["pending"] == json!(true),
                "blocks": str_of(&body, "blocks"), "source": source, "kind": str_of(&body, "kind"),
                "rootsOnly": true, "allowDuplicate": get("allow_duplicate") == &json!(true),
            }))?
        };
        if gate["kind"] == json!("refused") {
            let code = gate["status"].as_u64().unwrap_or(409) as u16;
            return status(code, object([("error", gate.get("error").cloned()), ("code", gate.get("code").cloned())]));
        }
        let requires = call.ports.parse_requires(get("requires").clone())?;
        if !truthy(&requires["ok"]) {
            return status(400, object([("error", requires.get("error").cloned()), ("code", Some(json!("invalid_requires")))]));
        }
        if gate["kind"] == json!("merged") {
            return ok(spread(&gate["task"], json!({ "merged": true, "id": gate["task"]["id"] })));
        }
        let gated = gate.get("fingerprint").filter(|f| !f.is_null() && gate["kind"] == json!("proceed")).cloned();
        let text_of = |key: &str| Some(json!(str_of(&body, key)));
        let string_or_absent = |key: &str| body.get(key).filter(|v| v.is_string()).cloned();
        let merge_intent = either(&body, "autoMergeIntent", "auto_merge_intent").filter(|v| *v == "yes" || *v == "no").cloned();
        let ask_said = string_or_absent("human_ask").or_else(|| string_or_absent("humanAsk"));
        let class = call.ports.parse_ask_class(ask_class.clone())?;
        let source = source()?;
        let origin_id = call.ports.known_topic_id(origin_topic.clone())?;
        let channel = either(&body, "channelTopicId", "channel_topic_id").cloned().unwrap_or(Value::Null);
        let channel_id = call.ports.known_topic_id(channel)?;
        let input = object([
            ("projectId", Some(json!(effective))),
            ("fingerprint", Some(cause.or(gated).unwrap_or_else(|| fingerprint.clone()))),
            ("text", body.get("text").cloned()),
            ("description", Some(get("description").clone())),
            ("priority", body.get("priority").filter(|v| v.is_number()).cloned()),
            ("assignedTo", text_of("assignee")),
            ("status", string_or_absent("status")),
            ("parentTaskId", text_of("parentTaskId")),
            ("planFirst", Some(json!(get("planFirst") == &json!(true)))),
            ("requires", requires.get("value").cloned()),
            ("model", text_of("model")),
            ("topicsRouting", Some(json!(flag(&body, "topicsRouting")))),
            ("blockedByTaskId", text_of("blockedByTaskId")),
            ("blockedByTaskIds", body.get("blockedByTaskIds").filter(|v| v.is_array()).cloned()),
            ("blockedByPr", body.get("blockedByPr").filter(|v| v.is_number()).cloned()),
            ("reuseBlockerContext", Some(json!(get("reuseBlockerContext") == &json!(true)))),
            ("machineId", machine),
            ("stayLocal", Some(json!(get("stayLocal") == &json!(true)))),
            ("stayLocalReason", text_of("stayLocalReason")),
            ("createdBy", Some(created_by.clone())),
            ("createdSource", Some(source)),
            ("bar", text_of("bar")),
            ("originTopicId", Some(origin_id)),
            ("channelTopicId", Some(channel_id)),
            ("stage", string_or_absent("stage")),
            ("humanAsk", ask_said),
            ("humanAskClass", Some(class)),
            ("autoMergeIntent", merge_intent),
        ]);
        let task = call.ports.svc_create(input)?;
        let id = field(&task, "id");
        if !cure.is_null() {
            call.ports.record_fault_reporter(json!({ "taskId": id, "fingerprint": fingerprint }))?;
        }
        if gate["kind"] == json!("proceed") && truthy(&gate["warning"]) {
            let note = json!({ "taskId": id, "author": "system", "kind": "service", "quiet": true, "projectId": effective, "content": gate["warning"] });
            if let Err(error) = call.comment(note) {
                eprintln!("[Tasks] gate warning note failed for {id}: {error}");
            }
        }
        // The card says which one it blocks: that card's thread learns it.
        let blocks = str_of(&body, "blocks").map(js_trim).unwrap_or("");
        if !blocks.is_empty() && automation(call)? {
            let wire = || -> Result<(), PortError> {
                let wired = call.ports.note_and_wire_blocker(json!({ "blockedId": blocks, "blockerId": id, "projectId": effective, "by": created_by }))?;
                if truthy(&wired) {
                    call.task_updated(&effective, wired)?;
                }
                Ok(())
            };
            if let Err(error) = wire() {
                eprintln!("[Tasks] blocks note failed for {id}: {error}");
            }
        }
        // The birth attachments land BEFORE the dispatch.
        let media = filter_media(call, get("media")).unwrap_or_default();
        if !media.is_empty() {
            let note = json!({ "taskId": id, "author": board.signer, "content": "Allegati al task.", "media": media, "projectId": effective, "origin": board.origin }); // allow-italian
            if let Err(error) = call.comment(note) {
                eprintln!("[Tasks] birth attachments failed for {id}: {error}");
            }
        }
        call.broadcast(crate::guards::created(&effective, task.clone()))?;
        crate::intake::title_in_background(call, &task, &effective);
        // Intake: the accepted link is WRITTEN, in both threads. Best effort.
        let link = || -> Result<(), PortError> {
            let kind = if truthy(&task["parentTaskId"]) {
                "subtask"
            } else if truthy(&task["blockedByTaskId"]) {
                "chain"
            } else {
                return Ok(());
            };
            let target_id = string(either(&task, "parentTaskId", "blockedByTaskId").unwrap_or(&Value::Null));
            if target_id.is_empty() || get("intakeLink") != &json!(true) {
                return Ok(());
            }
            let Some(target) = call.get(&target_id, Some(&effective))? else { return Ok(()) };
            let reason = str_of(&body, "intakeReason").map(js_trim).filter(|r| !r.is_empty()).unwrap_or("Collegamento scelto dall'intake al momento della creazione."); // allow-italian
            let notes = call.ports.link_notes(json!({ "kind": kind, "newTaskText": task["text"], "targetText": target["task"]["text"], "reason": reason }))?;
            call.comment(json!({ "taskId": id, "author": "system", "content": notes["onNewTask"], "projectId": effective }))?;
            call.comment(json!({ "taskId": target_id, "author": "system", "content": notes["onTargetTask"], "projectId": effective }))?;
            if let Some(updated) = call.task(&target_id, Some(&effective))? {
                call.task_updated(&effective, updated)?;
            }
            Ok(())
        };
        if let Err(error) = link() {
            eprintln!("[Tasks] intake link note failed for {id}: {error}");
        }
        // Born in Todo is the same "go" as a drag into Todo.
        let dispatching = call.has("dispatcher")?;
        if dispatching && str_of(&task, "status") == Some("todo") {
            call.ports.dispatcher_on_enter_todo(json!(effective), json!(id))?;
        }
        // A new STEP under an agent-bound root in review re-kicks the same agent.
        let kick = || -> Result<(), PortError> {
            if !dispatching || !truthy(&task["parentTaskId"]) {
                return Ok(());
            }
            let root = call.ports.svc_bound_root_of(json!(id))?;
            if str_of(&root, "status") != Some("review") || !truthy(&root["assignedTopicId"]) {
                return Ok(());
            }
            let root_id = field(&root, "id");
            let rejected = call.ports.svc_review_decision(json!({ "taskId": root_id, "by": board.signer, "decision": "reject", "projectId": project_id, "origin": board.origin }))?;
            call.task_updated(project_id, rejected.clone())?;
            if str_of(&rejected, "status") == Some("in_progress") {
                let message = format!(
                    "L'umano ha aggiunto un nuovo step al tuo task: \"{}\" (id={id}). Lavoralo e marcalo done prima della consegna.", // allow-italian
                    utf16_head(&field(&task, "text"), 80)
                );
                let person = call.constant("PERSON")?;
                resume(call, &root_id, message, json!({ "origin": person }), "add-step");
            }
            Ok(())
        };
        let _ = kick(); // the step is already created
        status(201, task)
    })
}

fn stop_card(call: &mut Call, board: &Board, project_id: &str, task_id: &str) -> Routed {
    call.tried(|call| {
        let Some(got) = call.get(task_id, Some(project_id))? else { return task_not_found() };
        let task = &got["task"];
        let note = if str_of(task, "dispatchState") == Some("queued") { "NOTE_UNQUEUED_BY_HUMAN" } else { "NOTE_STOPPED_BY_HUMAN" };
        let Some(parked) = detach_live_agent(call, board, task, note, "user")? else {
            return refuse(409, "no active agent on this task", "invalid_transition");
        };
        call.task_updated(project_id, parked.clone())?;
        ok(parked)
    })
}

fn move_card(call: &mut Call, project_id: &str, task_id: &str) -> Routed {
    let body = call.body();
    call.tried(|call| {
        let dispatching = call.has("dispatcher")?;
        let named = str_of(&body, "toProjectId").map(crate::patch::js_trim).unwrap_or("");
        // Resolved and checked BEFORE the queue entry is touched: a refused move changes nothing.
        let card = if named == call.text("AUTO_PROJECT_ID")? { call.task(task_id, None)? } else { None };
        let to = match card {
            _ if named.is_empty() => String::new(),
            Some(card) => {
                let resolved = crate::intake::resolve_board_id(call, named, &card["text"], &card["description"], false)?;
                crate::intake::target_board(call, &resolved)?
            }
            None => crate::intake::target_board(call, named)?,
        };
        // A queued card drops its queue entry before leaving.
        if dispatching && call.task(task_id, None)?.as_ref().and_then(|t| str_of(t, "dispatchState")) == Some("queued") {
            call.ports.dispatcher_on_leave_todo(json!(task_id))?;
        }
        let task = call.ports.svc_move_to_project(json!({ "taskId": task_id, "projectId": project_id, "toProjectId": to }))?;
        call.task_updated(project_id, task.clone())?;
        let target = field(&task, "projectId");
        if target != project_id {
            call.task_updated(&target, task.clone())?;
            if dispatching && str_of(&task, "status") == Some("todo") {
                call.ports.dispatcher_on_enter_todo(json!(target), task["id"].clone())?;
            }
        }
        ok(task)
    })
}

fn merge_cards(call: &mut Call, board: &Board, project_id: &str, task_id: &str) -> Routed {
    let body = call.body();
    let into = str_of(&body, "intoTaskId").unwrap_or("").to_string();
    if into.is_empty() {
        return invalid("intoTaskId is required");
    }
    call.tried(|call| {
        let note = owner_archive::check_merge(call, task_id, &body)?;
        let merged = call.ports.svc_merge(json!({ "taskId": task_id, "intoTaskId": into, "projectId": project_id, "by": board.signer }))?;
        owner_archive::post_note(call, task_id, project_id, &board.signer, &note)?;
        crate::shared::stop_card_processes(call, task_id);
        let torn = call.ports.teardown_task_browser_state(json!(task_id))?;
        let ids = torn.get("taskIds").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| json!([task_id]));
        call.broadcast(json!({ "type": "task:deleted", "projectId": project_id, "taskId": task_id, "taskIds": ids }))?;
        call.task_updated(project_id, merged["survivor"].clone())?;
        ok(merged)
    })
}

/// `Number(x.toFixed(3))`: a tie (only an odd number of sixteenths) goes up.
fn to_fixed_3(x: f64) -> f64 {
    let sixteenths = x * 16.0;
    if sixteenths.fract() == 0.0 && (sixteenths as i64) % 2 != 0 {
        return (x * 1000.0 + 0.5).floor() / 1000.0;
    }
    format!("{x:.3}").parse().unwrap_or(x)
}

fn duplicates(call: &mut Call, project_id: &str) -> Routed {
    let include_done = call.req.param("includeDone") == Some("1");
    call.tried(|call| {
        let cards = call.ports.svc_list(json!({ "scope": "project", "projectId": project_id }))?;
        let scope: Vec<Value> = cards
            .as_array()
            .into_iter()
            .flatten()
            .filter(|t| include_done || str_of(t, "status") != Some("done"))
            .map(|t| object([("id", t.get("id").cloned()), ("text", t.get("text").cloned()), ("description", t.get("descriptionPreview").cloned()), ("createdAt", t.get("createdAt").cloned())]))
            .collect();
        let scanned = scope.len();
        let groups = call.ports.find_duplicate_groups(Value::Array(scope))?;
        let brief = |t: &Value| object([("id", t.get("id").cloned()), ("text", t.get("text").cloned())]);
        let groups: Vec<Value> = groups
            .as_array()
            .into_iter()
            .flatten()
            .map(|g| {
                json!({
                    "survivor": brief(&g["survivor"]),
                    "duplicates": g["duplicates"].as_array().into_iter().flatten().map(brief).collect::<Vec<_>>(),
                    "minScore": to_fixed_3(g["minScore"].as_f64().unwrap_or(0.0)),
                })
            })
            .collect();
        ok(json!({ "groups": groups, "scanned": scanned, "includeDone": include_done }))
    })
}

/// A response another module built, as the port describes it.
fn forwarded(response: &Value, warning: &Value) -> Reply {
    let code = response["status"].as_u64().unwrap_or(200) as u16;
    let mut body = response["body"].clone();
    if truthy(warning) && body.is_object() {
        body["approvalWarning"] = warning.clone();
    }
    reply(&body, code)
}

/// "Landa e pubblica": land (in the queue), then push only what main confirmed.
fn publish_after_land(call: &mut Call, project_id: &str, task_id: &str) {
    let (project, task) = (project_id.to_string(), task_id.to_string());
    call.later(move |d: &Detached| {
        let publish = || -> Result<(), PortError> {
            let ports = &*d.ports;
            let settled = ports.land_when_settled(json!(task))?;
            if str_of(&settled, "phase") != Some("settled") {
                return Ok(()); // the land failed and already said so
            }
            let announce = || -> Result<(), PortError> {
                let fresh = ports.svc_get(json!(task), json!(project))?;
                if !fresh["task"].is_null() {
                    ports.broadcast(crate::call::event("task:updated", &project, fresh["task"].clone()))?;
                }
                Ok(())
            };
            let landed = ports.svc_get(json!(task), json!(project))?;
            if str_of(&landed["task"], "landingState") != Some("landed") {
                ports.svc_add_comment(json!({ "taskId": task, "author": "system", "content": "Pubblicazione NON eseguita: il land non è arrivato su main, quindi non c'è niente di nuovo da spingere." }))?; // allow-italian
                return announce();
            }
            let published = crate::deploy::publish_project(ports, &project)?;
            let content = if truthy(&published["ok"]) {
                format!("Pubblicato: push di `{}` su origin (deploy CI dove configurato).", field(&published, "branch")) // allow-italian
            } else {
                format!("Pubblicazione FALLITA: {}. Il merge locale (se avvenuto) resta. Ripeti la pubblicazione col bottone Pubblica.", field(&published, "error")) // allow-italian
            };
            ports.svc_add_comment(json!({ "taskId": task, "author": "system", "content": content }))?;
            announce()
        };
        if let Err(error) = publish() {
            eprintln!("[land] publish after land failed for {task}: {error}");
        }
    });
}

/// The merge switch is off and there is code to land: the card waits in review.
fn hold_for_land(call: &Call, project_id: &str, task_id: &str, card: &Value, said: &str) -> Result<Option<Value>, PortError> {
    let code_to_land = truthy(&call.ports.has_code_to_land(card.clone())?);
    if !code_to_land || truthy(&call.ports.is_land_action_label(json!(said))?) {
        return Ok(None);
    }
    let auto_merge = match call.ports.svc_get_board_settings(json!(project_id)) {
        Ok(settings) => truthy(&settings["dispatchAutoMerge"]),
        Err(error) => {
            eprintln!("[review] board settings unreadable for {project_id}: {error}");
            false
        }
    };
    if auto_merge {
        return Ok(None);
    }
    let branch = field(card, "deliveryBranch");
    // The card stays in review either way.
    let _ = call.comment(json!({
        "taskId": task_id, "author": "system", "kind": "comment", "replaces": "Pronta per il land:", // allow-italian
        "content": format!("Pronta per il land: il merge automatico è spento per questa board (impostazioni della board, «Fondi su main quando la card arriva in Done»). Il lavoro resta sul branch `{branch}`. Premi «Landa su main» sulla card per fonderlo: la card chiude da sola quando main lo confermerà."), // allow-italian
    }));
    let noted = call.task(task_id, Some(project_id))?.unwrap_or_else(|| card.clone());
    call.task_updated(project_id, noted.clone())?;
    Ok(Some(noted))
}

fn review(call: &mut Call, board: &Board, project_id: &str, task_id: &str) -> Routed {
    let body = call.body();
    let decision = match str_of(&body, "decision") {
        Some(d @ ("approve" | "reject")) => d.to_string(),
        _ => return invalid("decision must be 'approve' or 'reject'"),
    };
    let approve = decision == "approve";
    let got = call.get(task_id, Some(project_id))?;
    if let Some(archived) = refuse_archived(call, got.as_ref())? {
        return Ok(Some(archived));
    }
    if let Some(task) = no_resume_button(call, &board.signer, board.origin, (project_id, task_id), got.as_ref().filter(|_| !approve), str_of(&body, "comment"))? {
        return ok(task);
    }
    // The land and publish labels merge under any decision, a "reject" included.
    let said = str_of(&body, "comment").unwrap_or("");
    // A card a person took is not sent back by an agent either.
    if approve
        || truthy(&call.ports.is_land_action_label(json!(said))?)
        || truthy(&call.ports.is_publish_action_label(json!(said))?)
        || owners_read(call, task_id, step_owners::is_held)?
    {
        if let Some((code, refusal)) = persons_approval(call, project_id, task_id)? {
            return status(code, refusal);
        }
    }
    // Carried by every accepted answer: what the card's own CI did not measure.
    let mut warning = Value::Null;
    let mut force = body.get("force").cloned().unwrap_or(Value::Null);
    let superseded = body.get("superseded") == Some(&json!(true));
    let with_warning = |answer: Value, warning: &Value, code: u16| -> Routed {
        let answer = if truthy(warning) { spread(&answer, json!({ "approvalWarning": warning })) } else { answer };
        status(code, answer)
    };
    if approve {
        if let Some(gate) = checks_red_gate(call, project_id, task_id, &force)? {
            return Ok(Some(gate));
        }
        let read = |call: &Call| call.task(task_id, Some(project_id));
        let mut card = read(call)?;
        // A card that asks for a sight-ok waits for the person's words in the thread.
        let got = call.get(task_id, Some(project_id))?.unwrap_or(Value::Null);
        let hold = call.ports.sight_ok_hold(got, json!(task_id), json!(project_id))?;
        if truthy(&hold) {
            return status(409, json!({ "error": hold, "code": "visual_ok_missing" }));
        }
        let in_review = |c: &Value| str_of(c, "status") == Some("review");
        // Before that restore: a card with nothing recorded may hold a LATER round's branch, and
        // putting the one sent back in its place would approve the old code.
        if let Some(current) = card.clone() {
            if in_review(&current) && !superseded && !truthy(&call.ports.landed_on_main(current.clone())?) {
                let unrecorded = call.ports.unrecorded_work_reason(current)?;
                if truthy(&unrecorded) {
                    return status(409, json!({ "error": unrecorded, "code": "delivery_missing" }));
                }
            }
        }
        // Sent back and returned to review by hand: the work is on `prior_branch`.
        if let Some(current) = card.clone() {
            let prior = str_of(&current, "priorBranch").map(js_trim).unwrap_or("");
            if in_review(&current) && !truthy(&current["deliveryBranch"]) && !prior.is_empty() && !superseded {
                call.ports.svc_set_delivery_branch(json!(task_id), json!(prior))?;
                card = read(call)?.or(Some(current));
            }
        }
        // A card that names a delivery branch closes or lands only over a delivery that exists.
        if let Some(current) = card.clone() {
            if in_review(&current) && truthy(&current["deliveryBranch"]) && !superseded && !truthy(&call.ports.landed_on_main(current.clone())?) {
                let guard = call.ports.approve_delivery_guard(current)?;
                card = Some(guard["task"].clone()).filter(|t| !t.is_null());
                if truthy(&guard["refusal"]) {
                    return status(409, guard["refusal"].clone());
                }
            }
        }
        if !superseded {
            let queue = call.ports.pass_queue_gate(json!(project_id), json!(task_id), force.clone())?;
            if let Some(response) = queue.get("response") {
                return Ok(Some(forwarded(response, &Value::Null)));
            }
            force = queue["force"].clone();
            warning = queue["warning"].clone();
        }
        let said = str_of(&body, "comment").map(js_trim).unwrap_or("").to_string();
        // The clock of a real approval: an older queue removal is re-armed.
        call.ports.record_path_event(json!(task_id), json!("approved"))?;
        let note = str_of(&body, "note").map(js_trim).unwrap_or("");
        if !note.is_empty() {
            // The verdict counts more than its note.
            let _ = call.comment(json!({ "taskId": task_id, "author": board.signer, "content": note, "projectId": project_id, "origin": board.origin }));
        }
        let publish = truthy(&call.ports.is_publish_action_label(json!(said))?);
        let forced = force == json!(true);
        if let Some(current) = card.as_ref().filter(|c| in_review(c) && truthy(&c["deliveryBranch"])) {
            if forced && !superseded && !publish {
                if let Some(held) = hold_for_land(call, project_id, task_id, current, &said)? {
                    return with_warning(held, &warning, 202);
                }
            }
            if !truthy(&call.ports.landed_on_main(current.clone())?) && !publish && !forced && !superseded {
                // The words go in BEFORE the phase starts.
                if !said.is_empty() && !truthy(&call.ports.is_land_action_label(json!(said))?) {
                    let _ = call.comment(json!({ "taskId": task_id, "author": board.signer, "content": said, "projectId": project_id, "origin": board.origin }));
                }
                if truthy(&call.ports.enter_ci_phase(json!(project_id), json!(task_id))?) {
                    let answer = read(call)?.unwrap_or_else(|| current.clone());
                    return with_warning(answer, &warning, 202);
                }
                // The phase declined (merge switch off): never close over work nobody merged.
                if let Some(held) = hold_for_land(call, project_id, task_id, current, &said)? {
                    return with_warning(held, &warning, 202);
                }
            }
        }
    }
    call.tried(|call| {
        let comment = str_of(&body, "comment").map(String::from);
        if truthy(&call.ports.is_publish_action_label(json!(comment))?) {
            // Publishing is landing plus the push: the same gate.
            let gated = call.ports.gate_then_load_before_land(json!(project_id), json!(task_id), body.get("force").cloned().unwrap_or(Value::Null))?;
            if let Some(response) = gated.get("response") {
                return Ok(Some(forwarded(response, &Value::Null)));
            }
            if !truthy(&warning) {
                warning = gated["warning"].clone();
            }
            let ticket = call.ports.land_direct(json!(project_id), json!(task_id), json!({ "force": true }))?;
            publish_after_land(call, project_id, task_id);
            let queued = call.task(task_id, Some(project_id))?.unwrap_or_else(|| gated["task"].clone());
            return with_warning(spread(&queued, json!({ "landing": ticket })), &warning, 202);
        }
        if let Some(told) = crate::routed_answer::from_review(call, &board.signer, board.origin, (project_id, task_id), comment.as_deref().filter(|_| !approve))? {
            return with_warning(told, &warning, 200);
        }
        // The quick replies the system itself offers are board actions, not a verdict.
        let archive_gate = owner_archive::board_gate(call, &body)?;
        let intercepted = call.ports.intercept_board_action(object([
            ("archiveGate", Some(archive_gate)),
            ("projectId", Some(json!(project_id))),
            ("taskId", Some(json!(task_id))),
            ("comment", comment.clone().map(Value::from)),
            ("force", Some(force.clone())),
            ("by", Some(json!(board.signer))),
            ("queueGate", Some(json!(!approve))),
        ]))?;
        if truthy(&intercepted) {
            // The land leaves only a service row: without the person's words the question would still take a press.
            let thread = got.as_ref().map(|g| g["comments"].clone()).unwrap_or(Value::Null);
            let asks = thread.as_array().is_some_and(|all| all.iter().any(|c| str_of(c, "content").is_some_and(|t| t.contains("```question"))));
            if let Some(said) = comment.as_ref().filter(|_| asks && intercepted["status"].as_u64().is_some_and(|s| s < 300)) {
                if truthy(&call.ports.offers_pending(thread, json!(said))?) {
                    call.comment(json!({ "taskId": task_id, "author": board.signer, "content": said, "projectId": project_id, "origin": board.origin }))?;
                }
            }
            return Ok(Some(forwarded(&intercepted, &warning)));
        }
        // The rejection text is written first, so the row has an id before the resume.
        let mut reject_comment = None;
        if let Some(text) = comment.as_ref().filter(|c| !approve && !c.is_empty()) {
            reject_comment = call
                .comment(json!({ "taskId": task_id, "author": board.signer, "content": text, "projectId": project_id, "origin": board.origin }))
                .ok()
                .and_then(|c| str_of(&c, "id").map(String::from));
        }
        let prev = call.task(task_id, Some(project_id))?.map(|t| field(&t, "status"));
        let task = call.ports.svc_review_decision(object([
            ("taskId", Some(json!(task_id))),
            ("by", Some(json!(board.signer))),
            ("decision", Some(json!(decision))),
            ("comment", comment.clone().map(Value::from)),
            ("projectId", Some(json!(project_id))),
            ("origin", Some(json!(board.origin))),
        ]))?;
        let done = str_of(&task, "status") == Some("done");
        if prev.as_deref() != Some("done") && done {
            crate::shared::stop_card_processes(call, task_id);
        }
        call.task_updated(project_id, task.clone())?;
        // Reject re-kicks the SAME agent. A node's card goes back to todo instead.
        let sent_back = !approve && str_of(&task, "status") == Some("in_progress");
        let dispatching = call.has("dispatcher")?;
        // Nor is a card that waits for a pull request: resuming it starts the very round the wait exists to stop.
        if dispatching && sent_back && truthy(&task["assignedTopicId"]) && !truthy(&task["blockedByPr"]) && !truthy(&call.ports.is_node_card(task.clone())?) {
            let person = call.constant("PERSON")?;
            let opts = match &reject_comment {
                Some(id) => json!({ "commentIds": [id], "origin": person }),
                None => json!({ "origin": person }),
            };
            resume(call, task_id, comment.clone().unwrap_or_default(), opts, "reject");
        } else if dispatching && sent_back {
            // No session to resume: left in progress nothing would ever claim it.
            match requeue_unbound_reject(call, board, task_id, project_id) {
                Ok((back, _)) => return ok(back),
                Err(error) => eprintln!("[Tasks] requeue after unbound reject failed for {task_id}: {error}"),
            }
        }
        // Closed on purpose without landing: an explicit gesture of the reviewer.
        if approve && superseded {
            let _ = call.ports.svc_record_landing_state(json!({ "taskId": task_id, "state": "superseded", "checkedAt": js::iso_time(js::now_ms()) }));
            // Stored on the card: the archive sweeps it again later. Written before the sweep,
            // and a failed write stops it, since a deleted branch does not come back.
            call.ports.svc_keep_remote_branch(json!({ "taskId": task_id, "keep": body.get("keepBranch") == Some(&json!(true)) }))?;
            sweep_later(call, project_id, task_id, "Closed by the Topics board: the card was approved as superseded, this branch will not land.", vec![], "a superseded approval");
        }
        if dispatching && approve && done {
            call.ports.dispatcher_on_blocker_done(json!(task_id))?;
            // Accepted, not landed: the preview server is no longer needed.
            crate::shared::teardown_preview(call, task_id);
        }
        // Post-approve deploy PROPOSAL, never automatic.
        if approve && done {
            crate::deploy::propose_deploy_if_configured(call, project_id, task_id);
        }
        with_warning(task, &warning, 200)
    })
}

fn land(call: &mut Call, board: &Board, project_id: &str, task_id: &str) -> Routed {
    call.tried(|call| {
        let Some(task) = call.task(task_id, Some(project_id))? else { return task_not_found() };
        let body = call.body();
        let force = body.get("force").cloned().unwrap_or(Value::Null);
        if let Some((code, refusal)) = persons_approval(call, project_id, task_id)? {
            return status(code, refusal);
        }
        // The same gates as approve: landing is a stronger acceptance.
        if let Some(gate) = checks_red_gate(call, project_id, task_id, &force)? {
            return Ok(Some(gate));
        }
        let got = call.get(task_id, Some(project_id))?.unwrap_or(Value::Null);
        let hold = call.ports.sight_ok_hold(got, json!(task_id), json!(project_id))?;
        if truthy(&hold) {
            return status(409, json!({ "error": hold, "code": "visual_ok_missing" }));
        }
        // The card does not move until the merge is confirmed on main.
        let queue = call.ports.pass_queue_gate(json!(project_id), json!(task_id), force)?;
        if let Some(response) = queue.get("response") {
            return Ok(Some(forwarded(response, &Value::Null)));
        }
        let ticket = call.ports.enqueue_land(json!(project_id), json!(task_id), json!({ "force": queue["force"] == json!(true), "signer": board.signer }))?;
        let fresh = call.task(task_id, Some(project_id))?.unwrap_or(task);
        let mut answer = spread(&fresh, json!({ "landing": ticket }));
        if truthy(&queue["warning"]) {
            answer["approvalWarning"] = queue["warning"].clone();
        }
        status(202, answer)
    })
}

fn land_status(call: &mut Call, project_id: &str, task_id: &str) -> Routed {
    let ticket = call.ports.landing_status(json!(task_id))?;
    let ticket = Some(ticket).filter(|t| !t.is_null());
    if !ticket.as_ref().is_some_and(open_ticket) {
        // In the CI phase the land is asked and not yet queued: say so.
        let card = call.task(task_id, Some(project_id))?.unwrap_or(Value::Null);
        if card["stage"] == call.constant("STAGE_CI")? && str_of(&card, "status") == Some("review") {
            let last = ticket.filter(|t| !open_ticket(t) && str_of(t, "outcome").is_some_and(|o| !o.is_empty() && o != "landed"));
            return ok(json!({
                "landing": { "taskId": task_id, "phase": "queued", "ahead": 0, "queuedAt": null, "settledAt": null, "error": null, "outcome": null, "reason": "fase CI" }, // allow-italian
                "lastLanding": last, "pending": 0,
            }));
        }
        if ticket.is_none() {
            return not_found("no land was requested for this task");
        }
        return ok(json!({ "landing": ticket, "pending": call.ports.landing_pending(json!(project_id))? }));
    }
    ok(json!({ "landing": ticket, "pending": call.ports.landing_pending(json!(project_id))? }))
}

fn deploy(call: &mut Call, project_id: &str, task_id: &str) -> Routed {
    call.tried(|call| {
        let Some(before) = call.task(task_id, Some(project_id))? else { return task_not_found() };
        // The only door that runs a deploy command: the human click.
        let claim = call.ports.svc_begin_deploy(json!({ "taskId": task_id }))?;
        if !truthy(&claim) {
            return refuse(409, "no deploy pending on this card (never proposed, or already running/done)", "invalid_transition");
        }
        let running = call.task(task_id, Some(project_id))?.unwrap_or(before);
        call.task_updated(project_id, running.clone())?;
        let (project, task, command) = (project_id.to_string(), task_id.to_string(), field(&claim, "command"));
        call.later(move |d: &Detached| crate::deploy::run_deploy(d, &project, &task, &command));
        status(202, running)
    })
}

fn preview(call: &mut Call, project_id: &str, task_id: &str) -> Routed {
    call.tried(|call| {
        let Some(before) = call.task(task_id, Some(project_id))? else { return task_not_found() };
        if str_of(&before, "status") != Some("review") {
            return refuse(409, "la ricattura dell'evidenza vale solo su un task in review", "invalid_transition"); // allow-italian
        }
        if !call.has("preparePreview")? {
            return refuse(503, "preview manager unavailable", "unavailable");
        }
        call.ports.prepare_preview(json!(task_id), json!({ "explain": true }))?;
        // Read AFTER: the preview manager writes the database itself.
        let task = call.task(task_id, Some(project_id))?.unwrap_or(before);
        call.task_updated(project_id, task.clone())?;
        ok(json!({ "task": task, "previewImage": task["previewImage"], "outputUrl": task["outputUrl"] }))
    })
}

fn retitle(call: &mut Call, project_id: &str, task_id: &str) -> Routed {
    let Some(task) = call.task(task_id, Some(project_id))? else { return status(404, json!({ "error": "not_found" })) };
    if !call.has("namingProvider")? {
        return ok(json!({ "ok": false, "reason": "no_provider" }));
    }
    let better = call.ports.title_better(json!({ "text": task["text"], "description": task["description"] }))?;
    if !truthy(&better) {
        return ok(object([("ok", Some(json!(false))), ("reason", Some(json!("nothing_better"))), ("text", task.get("text").cloned())]));
    }
    let updated = call.ports.svc_update(json!({ "taskId": task["id"], "actor": "agent", "by": "system", "projectId": project_id, "patch": { "text": better } }))?;
    if truthy(&updated) {
        call.task_updated(project_id, updated)?;
    }
    ok(object([("ok", Some(json!(true))), ("text", Some(better)), ("before", task.get("text").cloned())]))
}

/// A card an AGENT delivered to review has a pending review approval.
fn has_pending_delivery(call: &Call, task_id: &str) -> bool {
    let id = task_id.to_string();
    let found = call.ports.db().read_blocking(move |db| {
        db.prepare("SELECT 1 FROM approvals WHERE task_id = ? AND approval_type = 'review' AND status = 'pending' LIMIT 1")?.exists([id])
    });
    found.unwrap_or(false)
}

fn is_archived(call: &Call, task_id: &str) -> Result<bool, PortError> {
    let id = task_id.to_string();
    let found = call.ports.db().read_blocking(move |db| {
        let mut read = db.prepare("SELECT archived FROM tasks WHERE id = ?")?;
        let mut rows = read.query([id])?;
        Ok(match rows.next()? {
            Some(row) => row.get::<_, Option<i64>>(0)? == Some(1),
            None => false,
        })
    });
    found.map_err(|e| PortError::new(e.to_string()))
}

/// Open, not yet judged, not yet on main: the states a plain yes is about.
fn waits_for_a_yes(call: &Call, card: &Value) -> Result<bool, PortError> {
    Ok(str_of(card, "status") == Some("review")
        && !truthy(&card["parentTaskId"])
        && !truthy(&call.ports.is_landed_work(card.clone())?)
        && !truthy(&card["archived"]))
}

/// The door that fills in how an already open question is said, without moving the card or commenting on it: no status
/// change, no turn woken. `human_ask` is the question as read, so a question rewritten in the meantime is not filled.
fn ask_fields(call: &mut Call, board: &Board, project_id: &str, task_id: &str) -> Routed {
    let body = call.body();
    let by = if truthy(&call.ports.is_person_by_interface(call.headers())?) { "user" } else { "agent" };
    call.tried(|call| {
        if call.task(task_id, Some(project_id))?.is_none() {
            return task_not_found();
        }
        let written = call.ports.write_ask_fields(json!(task_id), body.clone(), json!(by))?;
        if written["ok"] != json!(true) {
            let code = written["status"].as_u64().unwrap_or(400) as u16;
            return status(code, json!({ "error": written["error"], "code": written["code"] }));
        }
        let task = call.task(task_id, Some(project_id))?;
        call.task_updated(project_id, task.clone().unwrap_or(Value::Null))?;
        ok(task.unwrap_or(Value::Null))
    })
}

/// A person's approval (`approvalIsPersons`) is theirs alone at every door that approves or merges.
fn persons_approval(call: &mut Call, project_id: &str, task_id: &str) -> Result<Option<(u16, Value)>, PortError> {
    let card = call.task(task_id, Some(project_id))?.unwrap_or(Value::Null);
    let marked = matches!(str_of(&card, "autoMergeIntent"), Some("no" | "ai_ask"));
    if !(marked || owners_read(call, task_id, step_owners::approval_is_persons)?) || truthy(&call.ports.is_person_by_interface(call.headers())?) {
        return Ok(None);
    }
    Ok(Some((403, call.ports.person_only_body(json!("approving this card"))?)))
}

/// A read of who does the card's steps; an error is an error, never "nobody chose".
fn owners_read(call: &Call, task_id: &str, read: fn(&Connection, &str) -> rusqlite::Result<bool>) -> Result<bool, PortError> {
    let id = task_id.to_string();
    call.ports.db().read_blocking(move |db| read(db, &id)).map_err(|e| PortError::new(e.to_string()))
}

/// A line the board writes under a comment that did not do what was clicked. Best effort.
fn explain(call: &Call, board: &Board, project_id: &str, task_id: &str, content: Value) {
    let write = || -> Result<(), PortError> {
        call.comment(json!({ "taskId": task_id, "author": "system", "content": content, "projectId": project_id, "origin": board.origin }))?;
        if let Some(updated) = call.task(task_id, Some(project_id))? {
            call.task_updated(project_id, updated)?;
        }
        Ok(())
    };
    let _ = write();
}

fn comment(call: &mut Call, board: &Board, project_id: &str, task_id: &str) -> Routed {
    let body = call.body();
    call.tried(|call| {
        let mut delivery = "note";
        // Only the interface writes a person's row.
        let author = &board.signer;
        let person = call.text("PERSON_SIGNER")?;
        let is_person = *author == person;
        let content = body.get("content").cloned().unwrap_or(Value::Null);
        let quiet = body.get("quiet") == Some(&json!(true));
        // Read BEFORE the comment is saved: was this card still waiting for a yes?
        let mut sight_ok_wanted = Value::Null;
        // An agent's yes on a card in review is refused, not saved.
        if !is_person && !quiet && truthy(&call.ports.is_sight_ok_yes(content.clone())?) {
            let card = call.task(task_id, Some(project_id))?;
            let target = root_or(&bound_root(call, task_id)?, task_id);
            if let Some(card) = card {
                if waits_for_a_yes(call, &card)? && !truthy(&call.ports.pending_routed_ask(json!(target))?) {
                    return refuse(403, "an ok written by an agent is not a person's sight-ok: nothing was saved and the card stays in review. Ask the person (ask_user_question with approve_task_ids on the option) or let them write it on the card", "agent_ok_refused");
                }
            }
        }
        if is_person && !quiet && truthy(&call.ports.is_sight_ok_yes(content.clone())?) {
            let got = call.get(task_id, Some(project_id))?;
            if let Some(got) = &got {
                if waits_for_a_yes(call, &got["task"])? {
                    let target = root_or(&bound_root(call, task_id)?, task_id);
                    if !truthy(&call.ports.pending_routed_ask(json!(target))?) && !truthy(&call.ports.is_person_by_interface(call.headers())?) {
                        return status(403, call.ports.person_only_body(json!("the sight-ok"))?);
                    }
                }
            }
            sight_ok_wanted = call.ports.sight_ok_hold(got.clone().unwrap_or(Value::Null), json!(task_id), Value::Null)?;
            // A plain yes on a card in review is never feedback.
            if !truthy(&sight_ok_wanted) && got.as_ref().is_some_and(|g| str_of(&g["task"], "status") == Some("review")) {
                sight_ok_wanted = json!("plain yes");
            }
        }
        if !is_person {
            let unanswered = call.ports.comment_ask_refusal(asked_on(task_id, Some(author)), body.clone())?;
            if truthy(&unanswered) {
                return status(400, json!({ "error": unanswered, "code": "ask_incomplete" }));
            }
        }
        let nobody_resumes = !quiet && resumes_nobody(call, project_id, task_id, str_of(&body, "content").unwrap_or(""))?;
        let mentions = body.get("mentions").filter(|m| m.is_array()).cloned();
        let media = filter_media(call, body.get("media").unwrap_or(&Value::Null)).map(|m| json!(m));
        // A press on a question that is over runs nothing. Locked from the read of the thread to the row, so a double press is one.
        let api = call.api;
        let answering = api.answering.lock().unwrap_or_else(|p| p.into_inner());
        let mut over = Value::Null;
        // The thread as this answer found it, and whether a card's button has taken the block meanwhile.
        let (mut found, mut taken) = (Value::Null, false);
        if let Some(answer_to) = str_of(&body, "answerTo").filter(|a| !quiet && !a.is_empty()) {
            let target = root_or(&bound_root(call, task_id)?, task_id);
            if str_of(&call.ports.pending_routed_ask(json!(target))?, "askId") != Some(answer_to) {
                // A block a card's button has taken waits for nobody, whatever the thread says yet.
                taken = api.claimed.lock().unwrap_or_else(|p| p.into_inner()).contains(answer_to);
                found = call.get(task_id, Some(project_id))?.map(|g| g["comments"].clone()).unwrap_or(Value::Null);
                let thread = if taken { json!([]) } else { found.clone() };
                // A send confirmation keeps its own road: the mail register answers it, or nobody.
                let yes = is_person && truthy(&call.ports.is_sight_ok_yes(content.clone())?) && !truthy(&call.ports.is_confirm_reply(content.clone())?);
                over = call.ports.stale_answer(thread, json!(answer_to), content.clone(), json!(yes))?;
            }
        }
        let written = if is_person { body.get("content").cloned() } else { said_as_question(call, &body)? };
        // The answers an agent offers are buttons here as at its own door: dropped, a plan waited for nobody. A text with
        // a block of its own already holds them.
        let fenced = str_of(&body, "content").is_some_and(|said| said.contains("```"));
        let options = body.get("options").filter(|o| o.is_array() && !is_person && !fenced).map(|o| json!(strings(o)));
        let saved = call.comment(object([
            ("taskId", Some(json!(task_id))),
            ("author", Some(json!(author))),
            ("content", written),
            ("mentions", mentions),
            ("media", media),
            ("projectId", Some(json!(project_id))),
            ("questionOptions", options),
            ("origin", Some(json!(board.origin))),
            // The gesture is kept on the row.
            ("quiet", Some(json!(quiet || over.is_string()))),
            ("agentNote", Some(json!(!is_person && body.get("forPerson") != Some(&json!(true))))),
        ]))?;
        if !is_person {
            call.ports.store_comment_ask(json!(task_id), body.clone(), json!(author))?;
        }
        drop(answering);
        let task = call.task(task_id, Some(project_id))?;
        call.task_updated(project_id, task.clone().unwrap_or(Value::Null))?;
        let answered = |delivery: &str| spread(&saved, json!({ "delivery": delivery }));
        if let Some(why) = over.as_str() {
            let line = crate::routed_answer::over_line(why);
            call.comment(json!({ "taskId": task_id, "author": "system", "content": line, "projectId": project_id, "origin": board.origin, "quiet": true }))?;
            call.task_updated(project_id, call.task(task_id, Some(project_id))?.unwrap_or(Value::Null))?;
            return ok(spread(&saved, json!({ "delivery": "note", "stale": why })));
        }
        // `quiet` is an annotation, a `no-resume` answer is its asker's: nothing below runs.
        if quiet || nobody_resumes {
            return status(201, answered(delivery));
        }
        // An open question on the card: this comment is the ANSWER, and names the question.
        let mut dead_click = false;
        {
            let target = root_or(&bound_root(call, task_id)?, task_id);
            let answer_to = str_of(&body, "answerTo");
            let open = truthy(&call.ports.pending_routed_ask(json!(target))?);
            let text = str_of(&body, "content").unwrap_or("");
            // No signature on a send.
            let may_confirm = !truthy(&call.ports.is_confirm_reply(json!(text))?) || truthy(&call.ports.is_person_by_interface(call.headers())?);
            // A mail waiting in the register is answered from its row.
            if may_confirm && !open && truthy(&call.ports.answer_pending_mail_from_thread(json!(answer_to), json!(text))?) {
                return ok(answered("answered"));
            }
            if let Some(answer_to) = answer_to.filter(|a| !open && !a.is_empty()) {
                dead_click = taken || truthy(&call.ports.pressed_a_dead_quick_reply(found, json!(answer_to), json!(text))?);
            }
            if open && (may_confirm || !truthy(&call.ports.routed_ask_is_confirmation(json!(target))?)) {
                let said = match &content {
                    Value::Null => String::new(),
                    Value::String(s) => s.clone(),
                    other => js::stringify(other),
                };
                let outcome = call.ports.answer_routed_ask(json!(target), json!(said), json!(answer_to))?;
                if truthy(&outcome["delivered"]) {
                    return ok(answered("answered"));
                }
                if truthy(&outcome["stale"]) {
                    explain(call, board, project_id, task_id, json!("Questa risposta era per una domanda che non e' piu' quella aperta su questa card: non e' stata consegnata e non e' partito niente. La domanda aperta adesso e' un'altra.")); // allow-italian
                    return ok(answered("note"));
                }
            }
        }
        // A system label clicked from the drawer is an update, never a turn.
        {
            let root = bound_root(call, task_id)?;
            let label = str_of(&body, "content").unwrap_or("");
            if truthy(&call.ports.is_land_action_label(json!(label))?) || truthy(&call.ports.is_publish_action_label(json!(label))?) {
                let root = root_or(&bound_root(call, task_id)?, task_id);
                if let Some((code, refusal)) = persons_approval(call, project_id, &root)? {
                    return status(code, refusal);
                }
            }
            let archive_gate = owner_archive::board_gate(call, &body)?;
            let intercepted = call.ports.intercept_board_action(object([
                ("archiveGate", Some(archive_gate)),
                ("projectId", Some(json!(project_id))),
                ("taskId", Some(json!(root_or(&root, task_id)))),
                ("comment", Some(json!(str_of(&body, "content").unwrap_or("")))),
                ("force", body.get("force").cloned()),
                ("by", Some(json!(board.signer))),
                ("queueGate", Some(json!(true))),
            ]))?;
            if truthy(&intercepted) {
                return Ok(Some(forwarded(&intercepted, &Value::Null)));
            }
        }
        // A person's yes on a card waiting for it lands the card.
        if truthy(&sight_ok_wanted) {
            if let Some(card) = &task {
                if waits_for_a_yes(call, card)? {
                    let landed = call.ports.land_after_person_ok(json!(project_id), json!(task_id), json!(board.origin))?;
                    let mut answer = answered("note");
                    if truthy(&landed["landing"]) {
                        answer["landing"] = landed["landing"].clone();
                    }
                    return status(201, answer);
                }
            }
        }
        if dead_click {
            let line = call.constant("DEAD_QUESTION_LINE")?;
            explain(call, board, project_id, task_id, line);
            return ok(answered("note"));
        }
        // A comment on a dispatched card is DELIVERED to the agent. Best effort.
        let mut deliver = || -> Result<bool, PortError> {
            let dispatching = call.has("dispatcher")?;
            let is_step = task.as_ref().is_some_and(|t| truthy(&t["parentTaskId"]));
            // A root card in review with no session to resume goes back to the queue.
            if let Some(card) = task.as_ref().filter(|_| dispatching && !is_step) {
                if str_of(card, "status") == Some("review") && !truthy(&call.ports.is_landed_work(card.clone())?) && !truthy(&card["archived"]) {
                    let id = field(card, "id");
                    if truthy(&call.ports.is_node_card(card.clone())?) || truthy(&card["blockedByPr"]) || (!truthy(&card["assignedTopicId"]) && has_pending_delivery(call, &id)) {
                        let rejected = call.ports.svc_review_decision(json!({ "taskId": id, "by": board.signer, "decision": "reject", "projectId": project_id, "origin": board.origin }))?;
                        call.task_updated(project_id, rejected.clone())?;
                        if str_of(&rejected, "status") == Some("in_progress") && requeue_unbound_reject(call, board, &id, project_id)?.1 {
                            delivery = "queued";
                        }
                        return Ok(false);
                    }
                }
            }
            // Never on a card already on main; a step only ever wakes its dispatch root.
            let root = bound_root(call, task_id)?;
            if !dispatching || !truthy(&root["assignedTopicId"]) || truthy(&call.ports.is_landed_work(root.clone())?) || truthy(&root["archived"]) {
                return Ok(false);
            }
            let root_status = str_of(&root, "status");
            if !matches!(root_status, Some("review" | "in_progress")) {
                return Ok(false);
            }
            let root_id = field(&root, "id");
            if root_status == Some("review") {
                let rejected = call.ports.svc_review_decision(json!({ "taskId": root_id, "by": board.signer, "decision": "reject", "projectId": project_id, "origin": board.origin }))?;
                call.task_updated(project_id, rejected.clone())?;
                // Refused by the bounce cap: the comment stays a note.
                if str_of(&rejected, "status") != Some("in_progress") {
                    return Ok(true);
                }
            }
            let text = str_of(&body, "content").unwrap_or("");
            let mut message = if root_id == task_id {
                text.to_string()
            } else {
                let step = task.as_ref().map(|t| field(t, "text")).unwrap_or_default();
                format!("Commento sul tuo sottotask \"{}\" (id={task_id}): {text}", utf16_head(&step, 60)) // allow-italian
            };
            // Attachments ride along as disk paths.
            let attached = strings(&saved["media"]);
            if !attached.is_empty() {
                message.push_str(&format!("\nAllegati (file su disco, leggili): {}", attached.join(" "))); // allow-italian
            }
            let person = call.constant("PERSON")?;
            resume(call, &root_id, message, json!({ "commentIds": [saved["id"]], "origin": person }), "comment");
            delivery = "queued";
            Ok(false)
        };
        let _ = deliver(); // the root may have moved meanwhile
        status(201, spread(&saved, json!({ "delivery": delivery })))
    })
}

fn get_card(call: &mut Call, project_id: &str, task_id: &str) -> Routed {
    let Some(got) = call.get(task_id, Some(project_id))? else { return task_not_found() };
    // A card asks for the children alone: it already has the row.
    if call.req.param("fields") == Some("children") {
        return ok(object([("children", got.get("children").cloned())]));
    }
    ok(got)
}

fn patch_card(call: &mut Call, board: &Board, project_id: &str, task_id: &str) -> Routed {
    let mut body = call.body();
    if let Some(refusal) = reject_delivery_patch(&body) {
        return Ok(Some(refusal));
    }
    let reason = take_status_reason(&mut body);
    let mut patch = match parse_patch(call, &body, Scope::Human, &Value::Null)? {
        Parsed::Patch(patch) => patch,
        Parsed::Refused(refusal) => return status(400, refusal),
    };
    if let Some(model) = patch.get("model") {
        let current = call.task(task_id, Some(project_id))?.map(|t| t["model"].clone()).unwrap_or(Value::Null);
        if truthy(&call.ports.is_stale_model_change(model.clone(), current)?) {
            let snapshot = call.ports.task_model_snapshot()?;
            return status(400, call.ports.stale_task_model_error(model.clone(), snapshot)?);
        }
    }
    // The machine must exist.
    if let Some(machine) = patch.get("machineId").and_then(Value::as_str).filter(|m| !m.is_empty()) {
        if !truthy(&call.ports.machine_get(json!(machine))?) {
            return status(400, json!({ "error": format!("machineId \"{machine}\" is not a known machine"), "code": "unknown_machine" }));
        }
    }
    call.tried(|call| {
        // An automation may hold the id and board it got before its fault card was moved or folded.
        let born_id = task_id;
        let fault = if board.origin == "interface" { Value::Null } else { call.ports.fault_card_target(json!(task_id))? };
        let (project_id, task_id) = (str_of(&fault, "projectId").unwrap_or(project_id), str_of(&fault, "taskId").unwrap_or(born_id));
        let prev = call.task(task_id, Some(project_id))?.unwrap_or(Value::Null);
        let prev_status = str_of(&prev, "status").map(String::from);
        let wanted = patch.get("status").cloned();
        // A card its owner closed does not leave Done because a script said so.
        if prev_status.as_deref() == Some("done")
            && prev["doneActor"] == json!("human")
            && wanted.as_ref().is_some_and(|s| s != "done")
            && board.origin != "interface"
            && call.req.header("X-Topics-Confirm-Reopen").as_deref() != Some("1")
        {
            return refuse(409, "card closed by its owner: to reopen it from the API send the header X-Topics-Confirm-Reopen: 1", "closed_by_owner");
        }
        // A new url needs a fresh probe.
        if patch.get("outputUrl").is_some() {
            if let Some(old) = call.task(task_id, Some(project_id))?.filter(|t| truthy(&t["outputUrl"])) {
                call.ports.invalidate_probe_cache(old["outputUrl"].clone())?;
            }
        }
        if wanted.as_ref().is_some_and(|s| s == "done") {
            if let Some((code, refusal)) = persons_approval(call, project_id, task_id)? {
                return status(code, refusal);
            }
        }
        // The card's choice of who approves: only `no` tightens, anything else can take the person away.
        if let Some(intent) = patch.get("autoMergeIntent").filter(|i| Some(*i) != prev.get("autoMergeIntent")) {
            let allowed = if intent == "no" { call.ports.is_person_by_interface(call.headers())? } else { call.ports.is_verified_person(call.headers())? };
            if !truthy(&allowed) {
                return status(403, call.ports.person_only_body(json!("changing who approves the merge"))?);
            }
        }
        // A silent CI holds the land of a card closed here.
        let closing = wanted.as_ref().is_some_and(|s| s == "done") && prev_status.as_deref() == Some("review");
        if closing && truthy(&call.ports.hold_done_for_silent_ci(json!(project_id), json!(task_id))?) {
            patch.shift_remove("status");
        }
        if !fault.is_null() {
            let done = patch.get("status").is_some_and(|s| s == "done");
            if done && truthy(&call.ports.hold_automated_close(json!({ "taskId": task_id, "projectId": project_id, "bornId": born_id }))?) {
                patch.shift_remove("status");
            }
            // One runner's facts do not replace the card the others share: they are a comment on it.
            if let Some(facts) = patch.get("description").filter(|d| truthy(d)).cloned() {
                let described = str_of(&prev, "description").is_some_and(|d| !js_trim(d).is_empty());
                if described && truthy(&call.ports.has_several_reporters(json!(task_id))?) {
                    call.comment(json!({ "taskId": task_id, "author": "system", "kind": "service", "quiet": true, "once": true, "projectId": project_id, "content": facts }))?;
                    patch.shift_remove("description");
                }
            }
            if task_id != born_id {
                patch.shift_remove("text");
            }
        }
        // The description often arrives after the create: only now can a fault card find its cure.
        let described = board.origin != "interface" && patch.get("description").is_some_and(truthy);
        let task = if patch.is_empty() {
            call.task(task_id, Some(project_id))?.ok_or_else(|| PortError::new("null is not an object"))?
        } else {
            let input = json!({ "taskId": task_id, "actor": "human", "by": board.signer, "projectId": project_id, "origin": board.origin, "patch": patch });
            call.ports.svc_update(with_status_reason(input, reason))?
        };
        let settled = if described { call.ports.settle_cure_card(json!(task_id))? } else { Value::Null };
        if !settled.is_null() {
            let (home, absorbed) = (&settled["task"], &settled["absorbed"]);
            let moved_from = str_of(&settled, "movedFrom");
            let dispatching = call.has("dispatcher")?;
            if !absorbed.is_null() {
                if dispatching {
                    call.ports.dispatcher_on_leave_todo(absorbed["id"].clone())?;
                }
                call.broadcast(json!({ "type": "task:deleted", "projectId": absorbed["projectId"], "taskId": absorbed["id"], "taskIds": [absorbed["id"]] }))?;
            }
            crate::shared::announce_moved(call, home, moved_from)?;
            if dispatching && moved_from.is_some() && str_of(home, "status") == Some("todo") {
                call.ports.dispatcher_on_enter_todo(home["projectId"].clone(), home["id"].clone())?;
            }
            // The caller keeps the id it has: that is what tells its recovery from the others'.
            return ok(spread(home, json!({ "id": born_id, "merged": !absorbed.is_null() })));
        }
        if prev_status.as_deref() != Some("done") && str_of(&task, "status") == Some("done") {
            crate::shared::stop_card_processes(call, task_id);
        }
        let task = crate::shared::capture_delivery(&*call.ports, task, prev_status.as_deref())?;
        call.task_updated(project_id, task.clone())?;
        crate::guards::after_agent_update(call, project_id, task_id, &task, prev_status.as_deref())?;
        // Into todo is the "go" signal, out of it cancels it.
        follow_status(call, project_id, task_id, prev_status.as_deref(), str_of(&task, "status"))?;
        // `done` must mean LANDED, and the board decides. An archived card going back is a restore.
        let archived = is_archived(call, task_id)?;
        if prev_status.as_deref() != Some("done") && str_of(&task, "status") == Some("done") && truthy(&task["deliveryBranch"]) && !archived {
            call.ports.enqueue_land_on_done(json!(project_id), json!(task_id), task["deliveryBranch"].clone())?;
        }
        ok(if fault.is_null() { task } else { spread(&task, json!({ "id": born_id })) })
    })
}

fn archive_card(call: &mut Call, board: &Board, project_id: &str, task_id: &str) -> Routed {
    call.tried(|call| {
        // Without `withChildren=1` the open children are unhooked and stay on the board.
        let with_children = call.req.param("withChildren") == Some("1");
        let header = call.text("STOP_CAUSE_HEADER")?;
        let cause = string(&call.ports.stop_cause_of(call.headers(), json!(call.req.header(&header)))?);
        let keep_remote = call.req.param("keepRemote") == Some("1");
        let input = json!({ "taskId": task_id, "projectId": project_id, "detachingOpenChildren": !with_children });
        if let Err(error) = call.ports.svc_assert_archivable(input) {
            // A machine's revoke is a fact: the agent stops even if nothing is archived.
            if error.name == "TaskServiceError" && error.code.as_deref() == Some("blocks_live_dependent") && cause != "user" {
                if let Some(stuck) = call.task(task_id, Some(project_id))?.filter(|t| str_of(t, "status") != Some("done")) {
                    detach_live_agent(call, board, &stuck, "NOTE_ARCHIVED_BY_HUMAN", &cause)?;
                }
            }
            return Err(error);
        }
        let note = owner_archive::check_archive(call, task_id, with_children, &cause)?;
        // A card that leaves the board takes its agent with it.
        let got = call.task(task_id, Some(project_id))?;
        if let Some(task) = &got {
            if str_of(task, "status") == Some("done") {
                // A done card is never parked: a stream still open is cut all the same.
                let note = call.constant("NOTE_ARCHIVED_BY_HUMAN")?;
                call.ports.cut_live_turn(task.clone(), note, json!(cause))?;
            } else {
                detach_live_agent(call, board, task, "NOTE_ARCHIVED_BY_HUMAN", &cause)?;
            }
        }
        // Read BEFORE the archive: the sweep needs the delivery branch.
        let branch = got.map(|t| t["deliveryBranch"].clone()).unwrap_or(Value::Null);
        let detached = if with_children {
            json!([])
        } else {
            call.ports.svc_detach_open_children(json!({ "taskId": task_id, "projectId": project_id }))?
        };
        let tree = card_tree_ids(call, task_id)?;
        let task = call.ports.svc_archive(json!({ "taskId": task_id, "projectId": project_id }))?;
        owner_archive::post_note(call, task_id, project_id, &board.signer, &note)?;
        for id in tree {
            crate::shared::stop_card_processes(call, &id);
        }
        crate::shared::teardown_preview(call, task_id);
        // A node archiving its OWN old run keeps the pull request and branch of the origin card.
        if !keep_remote {
            sweep_later(call, project_id, task_id, "Closed by the Topics board: the card was archived, this branch will not land.", vec![branch], "an archive");
        }
        let torn = call.ports.teardown_task_browser_state(json!(task_id))?;
        let ids = torn.get("taskIds").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| json!([task_id]));
        call.broadcast(json!({ "type": "task:deleted", "projectId": project_id, "taskId": task_id, "taskIds": ids }))?;
        for id in strings(&detached) {
            if let Some(moved) = call.task(&id, Some(project_id))? {
                call.task_updated(project_id, moved)?;
            }
        }
        ok(json!({ "ok": true, "task": task, "detachedTaskIds": detached }))
    })
}

fn start_anyway(call: &mut Call, board: &Board, project_ref: &str, task_ref: &str) -> Routed {
    let decode = |call: &Call, r: &str| -> Result<String, PortError> { Ok(string(&call.ports.decode_memory_queue_ref(json!(r))?)) };
    let (project_id, task_id) = (decode(call, project_ref)?, decode(call, task_ref)?);
    if project_id.is_empty() || task_id.is_empty() {
        return invalid_reference();
    }
    let Some(task) = call.task(&task_id, Some(&project_id))? else { return task_not_found() };
    let unavailable = || refuse(503, "dispatcher unavailable", "dispatcher_unavailable");
    if !call.has("dispatcher")? {
        return unavailable();
    }
    call.tried(|call| {
        // Starting a card the heat holds is a person's decision, never an agent's.
        if truthy(&call.ports.dispatcher_heat_holds()?) && !truthy(&call.ports.is_person_by_interface(call.headers())?) {
            return status(403, call.ports.person_only_body(json!("starting a card held for load"))?);
        }
        let result = call.ports.dispatcher_start_anyway(json!(project_id), json!(task_id))?;
        if result.is_null() {
            return unavailable();
        }
        if !truthy(&result["ok"]) {
            let code = str_of(&result, "code").unwrap_or("start_rejected");
            let missing = code == "not_found" || code == "task_not_found";
            return refuse(if missing { 404 } else { 409 }, "task cannot be started", code);
        }
        // `once`: concurrent retries leave one trace.
        call.comment(json!({ "taskId": task["id"], "projectId": project_id, "author": "system", "kind": "service", "content": "Partita per scelta dell'utente.", "once": true, "origin": board.origin }))?; // allow-italian
        let updated = call.task(&field(&task, "id"), Some(&project_id))?.unwrap_or(task);
        call.task_updated(&project_id, updated.clone())?;
        status(202, json!({ "task": updated }))
    })
}

/// `boardRoutes`.
pub(crate) fn board_routes(call: &mut Call, path: &str) -> Routed {
    let method = call.req.method.clone();
    let m = method.as_str();
    let scheduled = call.has("scheduledCards")?;
    if let Some(p) = match_route(path, "/api/boards/:projectId/scheduled-cards")?.filter(|_| scheduled) {
        let project = param(&p, "projectId").to_string();
        if m == "GET" {
            let list = call.ports.scheduled_cards_list(json!(project))?;
            return ok(json!({ "schedules": list }));
        }
        if m == "POST" {
            return scheduled_create(call, &project);
        }
    }
    if let Some(p) = match_route(path, "/api/boards/:projectId/scheduled-cards/:scheduleId")?.filter(|_| scheduled) {
        if let Some(answer) = scheduled_item(call, param(&p, "projectId"), param(&p, "scheduleId")) {
            return answer;
        }
    }
    // Presentation metadata only; it never takes part in a person's permission.
    let origin = if call.req.header("X-Topics-Action-Origin").as_deref() == Some("interface") { "interface" } else { "api" };
    let board = Board { signer: string(&call.ports.request_signer(call.headers())?), origin };
    if let Some(answer) = crate::settings::board_settings_routes(call, path)? {
        return Ok(answer);
    }
    if let Some(p) = match_route(path, "/api/boards/:projectId/intake/suggest")?.filter(|_| m == "POST") {
        return intake_suggest(call, param(&p, "projectId"));
    }
    if let Some(p) = match_route(path, "/api/boards/:projectId/tasks")? {
        let project = param(&p, "projectId");
        return match m {
            "GET" => list_cards(call, project),
            "POST" => create_card(call, &board, project),
            _ => Ok(None),
        };
    }
    if let Some(answer) = crate::owners::owner_routes(call, path)? {
        return answer;
    }
    macro_rules! card_route {
        ($pattern:literal, $verb:expr, |$project:ident, $task:ident| $answer:expr) => {
            if let Some(p) = match_route(path, $pattern)?.filter(|_| $verb) {
                let ($project, $task) = (param(&p, "projectId"), param(&p, "taskId"));
                return $answer;
            }
        };
    }
    card_route!("/api/boards/:projectId/tasks/:taskId/restore", m == "POST", |project, task| call.tried(|call| {
        let restored = call.ports.svc_restore(json!({ "taskId": task, "projectId": project }))?;
        if !truthy(&restored) {
            return task_not_found();
        }
        call.broadcast(crate::guards::created(project, restored.clone()))?;
        ok(restored)
    }));
    card_route!("/api/boards/:projectId/tasks/:taskId/start-anyway", m == "POST", |project, task| start_anyway(call, &board, project, task));
    card_route!("/api/boards/:projectId/tasks/:taskId/stop", m == "POST", |project, task| stop_card(call, &board, project, task));
    card_route!("/api/boards/:projectId/tasks/:taskId/move", m == "POST", |project, task| move_card(call, project, task));
    card_route!("/api/boards/:projectId/tasks/:taskId/merge", m == "POST", |project, task| merge_cards(call, &board, project, task));
    // How many cards reached `done` on their own in the last 7 days.
    if let Some(p) = match_route(path, "/api/boards/:projectId/autonomy")?.filter(|_| m == "GET") { return call.tried(|call| ok(call.ports.board_autonomy(json!(param(&p, "projectId")))?)); }
    if let Some(p) = match_route(path, "/api/boards/:projectId/duplicates")?.filter(|_| m == "GET") {
        return duplicates(call, param(&p, "projectId"));
    }
    card_route!("/api/boards/:projectId/tasks/:taskId/review", m == "POST", |project, task| crate::routed_answer::from_question(call, &board, (project, task), false, |call| review(call, &board, project, task)));
    card_route!("/api/boards/:projectId/tasks/:taskId/land", m == "POST", |project, task| crate::routed_answer::from_question(call, &board, (project, task), true, |call| land(call, &board, project, task)));
    card_route!("/api/boards/:projectId/tasks/:taskId/land", m == "GET", |project, task| land_status(call, project, task));
    card_route!("/api/boards/:projectId/tasks/:taskId/deploy", m == "POST", |project, task| deploy(call, project, task));
    card_route!("/api/boards/:projectId/tasks/:taskId/preview", m == "POST", |project, task| preview(call, project, task));
    card_route!("/api/boards/:projectId/tasks/:taskId/retitle", m == "POST", |project, task| retitle(call, project, task));
    card_route!("/api/boards/:projectId/tasks/:taskId/answers", m == "POST", |project, task| crate::card_answers::answer(call, &board, project, task));
    card_route!("/api/boards/:projectId/tasks/:taskId/ask-fields", m == "PUT", |project, task| ask_fields(call, &board, project, task));
    card_route!("/api/boards/:projectId/tasks/:taskId/comments", m == "POST", |project, task| comment(call, &board, project, task));
    card_route!("/api/boards/:projectId/tasks/:taskId", true, |project, task| match m {
        "GET" => get_card(call, project, task),
        "PATCH" => patch_card(call, &board, project, task),
        "DELETE" => archive_card(call, &board, project, task),
        _ => Ok(None),
    });
    Ok(None)
}

#[cfg(test)]
mod heat_tests {
    use std::sync::Arc;

    use serde_json::{json, Value};
    use topics_server_core::Db;

    use super::*;
    use crate::api::{Request, TasksApi};
    use crate::ports::{Answer, Forward};

    /// «Resume now» on a card: who asks, and whether the heat holds the queue.
    fn started(person: bool, hot: bool) -> (u16, String) {
        let call = move |port: &str, args: Vec<Value>| -> Answer {
            Ok(match port {
                "decode_memory_queue_ref" => args[0].clone(),
                "svc_get" => json!({ "task": { "id": "c", "projectId": "p" } }),
                "host_has" => json!(true),
                "is_person_by_interface" => json!(person),
                "dispatcher_heat_holds" => json!(hot),
                "person_only_body" => json!({ "code": "person_only", "what": args[0] }),
                "dispatcher_start_anyway" => json!({ "ok": true }),
                _ => Value::Null,
            })
        };
        let api = TasksApi::new(Arc::new(Forward { call, db: Db::new(None, []) }));
        let request = Request { method: "POST".into(), ..Request::default() };
        let reply = board_routes(&mut Call::new(&api, &request), "/api/boards/p/tasks/c/start-anyway").unwrap().unwrap();
        (reply.status, String::from_utf8(reply.body).unwrap())
    }

    /// @covers TURN-CEILING-05
    #[test]
    fn a_card_held_for_load_is_started_by_a_person_only() {
        let (status, body) = started(false, true);
        assert!(status == 403 && body.contains("starting a card held for load"), "{status} {body}");
        assert_eq!((started(true, true).0, started(false, false).0), (202, 202));
    }
}
