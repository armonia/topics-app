//! The four routes where a CLI stops to wait for a person, and the standing grants.

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};

use super::jsval::{self, set, truthy};
use super::Answer;
use crate::ports::{Judged, PermissionPorts, RequestInfo, Reviewed};

/// How long a permission may wait for a row to announce its tool before it is refused.
pub const UNANNOUNCED_PERMISSION_GRACE_MS: i64 = 15_000;

/// The tools whose `command` is a free shell line.
const SHELL_TOOLS: [&str; 3] = ["Bash", "Monitor", RUN_COMMAND_TOOL];
const RUN_COMMAND_TOOL: &str = "mcp__topics__run_command";

/// The reviewer's verdict per open request: legs come back every few seconds and
/// must not call the model again.
#[derive(Default)]
struct ReviewedRequests {
    verdicts: HashMap<String, Reviewed>,
    order: VecDeque<String>,
}
const MAX_REVIEWED_REQUESTS: usize = 500;
static REVIEWED_REQUESTS: Mutex<Option<ReviewedRequests>> = Mutex::new(None);

fn known_verdict(key: &str) -> Option<Reviewed> {
    let held = REVIEWED_REQUESTS.lock().unwrap_or_else(PoisonError::into_inner);
    held.as_ref().and_then(|r| r.verdicts.get(key).cloned())
}

fn keep_verdict(key: String, verdict: Reviewed) {
    let mut held = REVIEWED_REQUESTS.lock().unwrap_or_else(PoisonError::into_inner);
    let held = held.get_or_insert_default();
    if held.order.len() >= MAX_REVIEWED_REQUESTS {
        if let Some(oldest) = held.order.pop_front() {
            held.verdicts.remove(&oldest);
        }
    }
    if held.verdicts.insert(key.clone(), verdict).is_none() {
        held.order.push_back(key);
    }
}

/// What a permission asks, in the words a list can show.
pub fn permission_label(tool_name: &str, input: &Value) -> String {
    let command = input.get("command").and_then(Value::as_str).map(jsval::trim).filter(|c| !c.is_empty());
    if let (true, Some(command)) = (SHELL_TOOLS.contains(&tool_name), command) {
        return jsval::head(command.split('\n').next().unwrap_or(""), 120);
    }
    tool_name.strip_prefix("mcp__").unwrap_or(tool_name).replace("__", " ")
}

/// `matchRoute`: parameters decoded. `Err` where `decodeURIComponent` throws.
fn match_route(path: &str, pattern: &str) -> Result<Option<String>, ()> {
    let (parts, wanted): (Vec<_>, Vec<_>) = (path.split('/').collect(), pattern.split('/').collect());
    if parts.len() != wanted.len() {
        return Ok(None);
    }
    let mut param = None;
    for (part, want) in parts.iter().zip(wanted) {
        if want.starts_with(':') {
            param = Some(jsval::decode_uri_component(part).ok_or(())?);
        } else if want != *part {
            return Ok(None);
        }
    }
    Ok(param)
}

/// The router. `Ok(None)`: not one of these routes. `Err`: Bun throws here (a
/// malformed percent escape). `body` is the parsed JSON, `Null` when unreadable.
pub async fn route<P: PermissionPorts>(
    ports: &P,
    request: &RequestInfo,
    path: &str,
    body: &Value,
) -> Result<Option<Answer>, String> {
    let uri = |_| "URIError".to_string();
    let method = request.method.as_str();
    // The session key is decoded twice, by `matchRoute` and again by the route: a Bun defect, kept.
    let session = |pattern: &str| -> Result<Option<String>, String> {
        match match_route(path, pattern).map_err(uri)? {
            Some(once) if method == "POST" => jsval::decode_uri_component(&once).map(Some).ok_or_else(|| "URIError".to_string()),
            _ => Ok(None),
        }
    };
    if let Some(sk) = session("/api/sessions/:sessionKey/ask-user")? {
        return Ok(Some(ask_user(ports, &sk, body).await));
    }
    if let Some(sk) = session("/api/sessions/:sessionKey/permission")? {
        return Ok(Some(permission(ports, &sk, body).await));
    }
    if let Some(sk) = session("/api/sessions/:sessionKey/permission-response")? {
        return Ok(Some(permission_response(ports, request, &sk, body).await));
    }
    if path == "/api/tool-grants" && method == "GET" {
        return Ok(Some(Answer::ok(json!({ "grants": ports.list_tool_grants() }))));
    }
    if path == "/api/tool-grants" && method == "POST" {
        return Ok(Some(add_grant(ports, request, body).await));
    }
    if let Some(once) = match_route(path, "/api/tool-grants/:pattern").map_err(uri)? {
        if method == "DELETE" {
            let pattern = jsval::decode_uri_component(&once).ok_or_else(|| "URIError".to_string())?;
            let removed = ports.remove_tool_grant(&pattern);
            return Ok(Some(Answer::ok(json!({ "ok": true, "removed": removed, "grants": ports.list_tool_grants() }))));
        }
    }
    Ok(None)
}

async fn add_grant<P: PermissionPorts>(ports: &P, request: &RequestInfo, body: &Value) -> Answer {
    // A standing exception is the person's to write; revoking one stays open.
    if !ports.is_verified_person(request).await {
        return person_only(ports, "adding a tool grant");
    }
    let pattern = body.get("pattern").and_then(Value::as_str).map(jsval::trim).unwrap_or("");
    if pattern.is_empty() {
        return Answer::error(400, "pattern is required");
    }
    if !ports.add_tool_grant(pattern, None) {
        return Answer::status(400, json!({ "error": "invalid pattern (a bare '*' is not a rule)", "code": "invalid_pattern" }));
    }
    Answer::ok(json!({ "ok": true, "grants": ports.list_tool_grants() }))
}

fn person_only<P: PermissionPorts>(ports: &P, what: &str) -> Answer {
    let mut body = ports.person_only_body(what);
    set(&mut body, "code", Some("person_only".into()));
    Answer::status(403, body)
}

fn deny_global_coordinator<P: PermissionPorts>(ports: &P, sk: &str) -> Option<Answer> {
    ports.is_global_orchestrator_session(sk).then(|| {
        Answer::status(
            403,
            json!({ "error": "the global coordinator does not use generic ask or permission bridges", "code": "orchestrator_topic_invariant" }),
        )
    })
}

/// The caller picks the leg length; clamped so a bad value is neither a long poll nor a busy loop.
fn leg_ms(body: &Value) -> Option<f64> {
    body.get("legMs").and_then(Value::as_f64).filter(|n| n.is_finite()).map(|n| n.clamp(100.0, 60_000.0))
}

fn cancelled(reason: impl Into<String>) -> Answer {
    Answer::ok(json!({ "cancelled": true, "reason": reason.into() }))
}

/// The board writer of a routed question: the comment, then the updated task.
fn card_comment<P: PermissionPorts>(ports: &P, args: &Value) -> Option<String> {
    let text = |key: &str| args.get(key).and_then(Value::as_str);
    let mut comment = json!({ "taskId": args["taskId"], "author": "agent", "content": args["content"], "projectId": args["projectId"] });
    set(&mut comment, "questionOptions", args.get("options").cloned());
    let media = args.get("media").and_then(Value::as_array).map(|list| {
        Value::Array(list.iter().filter(|m| m.as_str().is_some_and(|m| ports.is_path_allowed(m))).cloned().collect())
    });
    set(&mut comment, "media", media);
    let message = text("sessionKey").filter(|s| !s.is_empty()).and_then(|sk| ports.streaming_message_id(sk));
    set(&mut comment, "messageId", Some(json!(message)));
    let written = ports.add_task_comment(comment).ok()?;
    let (task_id, project) = (text("taskId").unwrap_or(""), text("projectId").unwrap_or(""));
    if let Some(task) = ports.get_task(task_id, project).ok()? {
        ports.broadcast(json!({ "type": "task:updated", "projectId": args["projectId"], "task": task }));
    }
    written.and_then(|w| w.get("id").and_then(Value::as_str).map(str::to_string))
}

/// One poll leg of a question: `{answers}`, `{pending}` or `{cancelled, reason}`.
pub async fn ask_user<P: PermissionPorts>(ports: &P, sk: &str, body: &Value) -> Answer {
    if let Some(denied) = deny_global_coordinator(ports, sk) {
        return denied;
    }
    // A sub-agent's question would sit in a chat nobody watches.
    if ports.spawned_child_of(sk) {
        return cancelled("ask_user_question: a sub-agent cannot put a question on screen. Put the choices in your result, whoever spawned you will carry them to the person");
    }
    if ports.stream_unattended(sk) {
        return cancelled("ask_user_question: nobody opened this turn (an automatic wake). Put the question and its options in your reply and end the turn; the answer will come as a new message");
    }
    let Some(questions) = body.get("questions").filter(|q| q.as_array().is_some_and(|a| !a.is_empty())) else {
        return Answer::error(400, "questions (non-empty array) is required");
    };
    let leg = leg_ms(body);
    let first = questions[0].get("question").and_then(Value::as_str).map(|q| jsval::head(jsval::trim(q), 200));
    ports.begin_ask(sk, ports.now_ms(), first.as_deref());
    let call = json!({ "args": { "questions": questions } });
    // The answer may already be on the row, given before a restart.
    let rows = ports.recent_active_rows(sk, None).unwrap_or_default();
    if let Some(recorded) = ports.answer_recorded_on_row(&rows, questions).filter(truthy) {
        ports.forget_buffered_answer(sk, ports.question_texts(&call));
        ports.end_ask(sk);
        return Answer::ok(json!({ "answers": recorded }));
    }
    let comment = |args: &Value| card_comment(ports, args);
    let mut ask_id = None;
    // A send confirmation of this session is waiting: this leg touches nothing.
    let mut held = ports.outbound_hold_of_session(sk);
    if !held {
        if let Ok(Some(routed)) = ports.route_ask_to_task_thread(sk, questions, &comment) {
            if routed.created {
                ask_id = routed.ask_id.filter(|id| !id.is_empty());
            }
            held = routed.busy_session.as_deref() == Some(sk);
        }
    }
    if held {
        let wait = leg.unwrap_or(ports.ask_leg_ms() as f64);
        tokio::time::sleep(Duration::from_secs_f64(wait / 1000.0)).await;
        return Answer::ok(json!({ "pending": true }));
    }
    match ports.wait_for_answer(sk, leg, ports.question_texts(&call)).await {
        Ok(answers) => {
            if let Some(id) = &ask_id {
                ports.clear_routed_ask(id);
            }
            ports.end_ask(sk);
            Answer::ok(json!({ "answers": answers }))
        }
        Err(error) if error.timeout => Answer::ok(json!({ "pending": true })),
        Err(error) => {
            if let Some(id) = &ask_id {
                ports.close_routed_ask(id, &comment);
            }
            cancelled(error.message)
        }
    }
}

/// One leg of the permission channel: `{decision}`, `{pending}` or `{cancelled, reason}`.
pub async fn permission<P: PermissionPorts>(ports: &P, sk: &str, body: &Value) -> Answer {
    if let Some(denied) = deny_global_coordinator(ports, sk) {
        return denied;
    }
    let text = |key: &str| body.get(key).and_then(Value::as_str).unwrap_or("");
    let (tool_name, tool_use_id) = (text("toolName"), text("toolUseId"));
    if tool_name.is_empty() || tool_use_id.is_empty() {
        return Answer::error(400, "toolName and toolUseId are required");
    }
    // The person decided between two legs: their word comes before any rule.
    if let Some(decided) = ports.take_buffered_decision(sk, tool_use_id) {
        return Answer::ok(json!({ "decision": decided }));
    }
    // «Approva per me» wins over a leftover `yolo` level: the reviewer must see the request.
    let session = ports.permission_session(sk);
    let reviewing = session.reviewing;
    let free = |ports: &P| {
        session.policy_free.unwrap_or_else(|| {
            let topic = ports.topic_by_session_key(sk);
            ports.session_is_free(topic.as_ref().and_then(|t| t.get("autonomyLevel")).and_then(Value::as_str))
        })
    };
    // Fixed refusals come before any consent, saved or free: none of them can overrule one.
    // `run_command` names its own folder, and starts there: the rules read that one.
    let agent_cwd = session.agent_cwd.as_deref().filter(|c| !c.is_empty());
    let runs = (tool_name == RUN_COMMAND_TOOL).then(|| body.get("input").filter(|i| jsval::truthy(i))).flatten().zip(agent_cwd);
    let run_cwd = runs.and_then(|(input, root)| ports.confine_command_cwd(root, input.get("cwd")));
    let judged = Judged {
        tool_name: tool_name.to_string(),
        input: body.get("input").cloned(),
        cwd: run_cwd.clone().or_else(|| agent_cwd.map(str::to_string)),
        new_shell_in_agent_folder: runs
            .map(|(_, root)| run_cwd.is_some() && run_cwd == ports.confine_command_cwd(root, None)),
    };
    // A free chat keeps only the refusals that hold at every level: asked again when it is one.
    let refusal = ports.fixed_refusal(&judged, false, reviewing).and_then(|refusal| {
        if !reviewing && free(ports) {
            ports.fixed_refusal(&judged, true, false)
        } else {
            Some(refusal)
        }
    });
    if let Some(refusal) = refusal {
        return cancelled(format!("permission for {tool_name} refused by a fixed rule: {refusal}"));
    }
    // A saved consent names a tool, never a command: on a shell and on Read it would switch the reviewer off.
    let too_broad = reviewing && (SHELL_TOOLS.contains(&tool_name) || tool_name == "Read");
    if !too_broad && ports.grant_allows_in_project(tool_name, session.project_path.as_deref()) {
        return Answer::ok(json!({ "decision": "allow" }));
    }
    if !reviewing && free(ports) {
        return Answer::ok(json!({ "decision": "allow" }));
    }
    // The reviewer answers in the person's place: allow and deny are final, a flag
    // falls through to the person, or becomes a deny where nobody can be asked.
    let mut reviewer_note = None;
    if reviewing {
        let key = format!("{sk}\u{0}{tool_use_id}");
        let on_card = ports.dispatched(sk);
        let verdict = match known_verdict(&key) {
            Some(known) => known,
            None => {
                let verdict = ports.review(&judged, on_card, session.project_path.as_deref()).await;
                keep_verdict(key, verdict.clone());
                // The start of the command asks no model again: it only needs to know that one judged it.
                if let (Some(cwd), Some((input, _))) = (&run_cwd, runs) {
                    if !matches!(verdict, Reviewed::Deny(_)) {
                        let command = input.get("command").and_then(Value::as_str).unwrap_or("");
                        ports.remember_reviewed_command(sk, command, cwd);
                    }
                }
                verdict
            }
        };
        match verdict {
            Reviewed::Allow => return Answer::ok(json!({ "decision": "allow" })),
            Reviewed::Deny(reason) => return cancelled(format!("permission for {tool_name} refused by the reviewer: {reason}")),
            // An automatic wake falls through to the unattended refusal below.
            Reviewed::Flag(reason) => {
                if on_card && !ports.stream_unattended(sk) {
                    return cancelled(format!("permission for {tool_name} was flagged by the reviewer and nobody can approve it here: {reason}. Do it another way, or say in your reply what you need and why"));
                }
                reviewer_note = Some(reason);
            }
        }
    }
    if ports.stream_unattended(sk) {
        return cancelled(format!("permission for {tool_name}: nobody opened this turn (an automatic wake), so nobody can approve it. Say in your reply what you need and why, and end the turn; the go-ahead will come as a new message"));
    }
    let leg = leg_ms(body);
    let input = body.get("input").cloned().unwrap_or(Value::Null);
    if !ports.begin_permission(sk, tool_use_id, &permission_label(tool_name, &input)) {
        ports.cancel_permission(sk, tool_use_id, "no answer: the request expired");
        return cancelled("permission: the request expired with no answer");
    }
    let mut leg_cap: Option<f64> = None;
    let mut request = json!({
        "toolName": tool_name,
        "input": if input.is_null() { json!({}) } else { input },
        "requestedAt": ports.now_ms(),
    });
    set(&mut request, "reviewerNote", reviewer_note.filter(|n| !n.is_empty()).map(Value::from));
    // The panel is painted until it is on screen, not once.
    ports.flush_turn_body(sk);
    let mut row = None;
    let mut carrying = None;
    let mut last = None;
    if let Ok(recent) = ports.recent_active_rows(sk, None) {
        carrying = ports.row_carrying_tool(&recent, tool_use_id);
        last = recent.first().and_then(|r| r["id"].as_str()).map(str::to_string);
        let target = recent.iter().find(|r| r["id"].as_str() == carrying.as_deref()).or_else(|| recent.first());
        row = target.map(|t| json!({ "tool_calls": ports.decode_col(&t["tool_calls"]), "blocks": ports.decode_col(&t["blocks"]) }));
    }
    let paint = ports.decide_permission_paint(row.as_ref(), tool_use_id, tool_name);
    let alias = paint.alias_to.as_deref().filter(|a| !a.is_empty());
    if let Some(alias) = alias {
        ports.alias_permission(sk, tool_use_id, alias);
    }
    let paint_row = carrying.or_else(|| alias.and(last)).filter(|id| !id.is_empty());
    // Nobody announced this tool: refuse, after a grace, instead of holding the session.
    if paint_row.is_none() {
        let open_for = ports.permission_age_ms(sk, tool_use_id).unwrap_or(0);
        if open_for >= UNANNOUNCED_PERMISSION_GRACE_MS {
            ports.cancel_permission(sk, tool_use_id, "no turn announced this tool");
            return cancelled("permission: no open turn announced this tool, so nobody can answer it");
        }
        leg_cap = Some((UNANNOUNCED_PERMISSION_GRACE_MS - open_for).max(100) as f64);
    }
    if !paint.already_painted {
        let topic = ports.topic_by_session_key(sk);
        if let Some(row_id) = &paint_row {
            // A `null` outcome removes the field.
            let patch = json!({ "status": "awaiting_permission", "permissionRequest": request, "permissionOutcome": null });
            ports.update_tool_call_fields(sk, &paint.target_id, patch, row_id);
        }
        let mut frame = json!({ "type": "stream:tool_permission_required", "sessionKey": sk });
        set(&mut frame, "topicId", topic.and_then(|t| t.get("id").cloned()));
        set(&mut frame, "toolCallId", Some(paint.target_id.clone().into()));
        set(&mut frame, "request", Some(request));
        ports.broadcast(frame);
    }
    let timeout = match leg_cap {
        Some(cap) => Some(leg.unwrap_or(cap).min(cap)),
        None => leg,
    };
    match ports.wait_for_decision(sk, tool_use_id, timeout).await {
        Ok(decision) => Answer::ok(json!({ "decision": decision })),
        Err(error) if error.timeout => Answer::ok(json!({ "pending": true })),
        Err(error) => cancelled(error.message),
    }
}

/// The person's decision on one permission.
pub async fn permission_response<P: PermissionPorts>(ports: &P, request: &RequestInfo, sk: &str, body: &Value) -> Answer {
    if let Some(denied) = deny_global_coordinator(ports, sk) {
        return denied;
    }
    let tool_call_id = body.get("toolCallId").and_then(Value::as_str).unwrap_or("");
    if tool_call_id.is_empty() {
        return Answer::error(400, "toolCallId is required");
    }
    // A value we do not know is neither a yes nor a silent no.
    let raw = body.get("decision").unwrap_or(&Value::Null);
    let decision = raw.as_str().filter(|_| ports.is_permission_decision(raw));
    let Some(decision) = decision else {
        return Answer::status(400, json!({ "error": "decision must be allow | allow_always | deny | allow_free", "code": "invalid_decision" }));
    };
    // Widening what the agents may do is the person's; checked first, so a refusal leaves the request pending.
    let standing = decision == "allow_always" || decision == "allow_always_project";
    if (standing || ports.decision_frees_session(decision)) && !ports.is_verified_person(request).await {
        return person_only(ports, "a standing permission or free mode");
    }
    let Some(open_id) = ports.resolve_pending_permission(sk, tool_call_id).filter(|id| !id.is_empty()) else {
        return Answer::status(409, json!({ "error": "no permission request is open for this row", "code": "permission_not_pending" }));
    };
    let decided_at = topics_server_core::js::iso_time(ports.now_ms());
    let topic_id = ports.topic_by_session_key(sk).and_then(|t| t.get("id").cloned());
    // The row that carries a tool, among the recent ones: not the last row.
    let row_of_tool = |tool_id: &str| -> Option<Value> {
        let recent = ports.recent_active_rows(sk, None).ok()?;
        let id = ports.row_carrying_tool(&recent, tool_id)?;
        recent.into_iter().find(|r| r["id"].as_str() == Some(id.as_str()))
    };
    let tool_name = || -> Option<String> {
        let row = row_of_tool(tool_call_id)?;
        let cols = json!({ "tool_calls": ports.decode_col(&row["tool_calls"]), "blocks": ports.decode_col(&row["blocks"]) });
        ports.tool_name_on_row(&cols, tool_call_id)
    };
    let write_outcome = |tool_id: &str, outcome: &Value| {
        if let Some(row) = row_of_tool(tool_id) {
            let patch = json!({ "status": "running", "permissionOutcome": outcome });
            ports.update_tool_call_fields(sk, tool_id, patch, row["id"].as_str().unwrap_or(""));
        }
    };
    let resolved = |tool_id: &str, outcome: &Value| {
        let mut frame = json!({ "type": "stream:tool_permission_resolved", "sessionKey": sk });
        set(&mut frame, "topicId", topic_id.clone());
        set(&mut frame, "toolCallId", Some(tool_id.into()));
        set(&mut frame, "outcome", Some(outcome.clone()));
        ports.broadcast(frame);
    };
    if decision == "allow_always" {
        if let Some(name) = tool_name().filter(|n| !n.is_empty()) {
            ports.add_tool_grant(&name, Some(sk));
        }
    }
    if decision == "allow_always_project" {
        // Scoped to the project of this chat: the same pattern rule as the global grant.
        if let Some(name) = tool_name().filter(|n| !n.is_empty()) {
            ports.add_project_tool_grant(sk, &name);
        }
    }
    let mut outcome = json!({ "decision": decision, "decidedAt": decided_at });
    let mut freed = false;
    if ports.decision_frees_session(decision) {
        // The regime first, then the delivery.
        let Some(change) = ports.switch_session_to_free(sk) else {
            return Answer::status(409, json!({ "error": "this session has no topic: there is nowhere to write the mode", "code": "no_topic_for_session" }));
        };
        freed = true;
        let actor = ports.author_label(request);
        set(&mut outcome, "actor", Some(actor.clone()));
        let name = tool_name().unwrap_or_else(|| "unknown".into());
        let previous = change.get("previous").and_then(Value::as_str).unwrap_or("not chosen");
        ports.log_activity(json!({
            "category": "permission",
            "level": "warn",
            "title": "session switched to free mode from the permission panel",
            "detail": format!("tool allowed: {name} · previous level: {previous}"),
            "entityType": "topic",
            "entityId": change["topic"]["id"],
            "actor": actor,
            "sessionKey": sk,
        }));
    }
    ports.deliver_decision(sk, &open_id, &ports.cli_decision_for(decision));
    write_outcome(tool_call_id, &outcome);
    resolved(tool_call_id, &outcome);
    // The session is free: the other panels of this chat have nothing left to ask.
    if freed {
        for served in ports.allow_pending_permissions(sk) {
            let mut also = json!({ "decision": "allow", "decidedAt": decided_at });
            set(&mut also, "actor", outcome.get("actor").cloned());
            let ids = std::iter::once(&served["toolUseId"]).chain(served["rowIds"].as_array().into_iter().flatten());
            for id in ids.filter_map(Value::as_str) {
                write_outcome(id, &also);
                resolved(id, &also);
            }
        }
    }
    let mut body = json!({ "ok": true, "decidedAt": decided_at });
    if freed {
        set(&mut body, "autonomyLevel", Some("yolo".into()));
    }
    Answer::ok(body)
}
