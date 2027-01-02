//! `tasks-guards.ts` and `tasks-archived.ts`: attachments, who a session is,
//! and the gates of review and fan-out.

use serde_json::{json, Value};

use crate::api::Reply;
use crate::call::{event, field, reply, str_of, string, strings, truthy, Call, Routed};
use crate::patch::{self, js_trim, Parsed, Scope};
use crate::ports::PortError;

/// Ceiling of a delivery step that has no poll leg of its own.
const DELIVERY_STEP_TIMEOUT_MS: i64 = 30_000;

/// `refuseArchived`: the 409 of a write on an archived card; `None` when it is live.
pub(crate) fn refuse_archived(call: &Call, got: Option<&Value>) -> Result<Option<Reply>, PortError> {
    let Some(got) = got.filter(|g| truthy(&g["task"]["archived"])) else { return Ok(None) };
    let id = field(&got["task"], "id");
    let sentence = string(&call.ports.archived_sentence(got["comments"].clone())?);
    Ok(Some(reply(
        &json!({
            "error": format!("card {} «{}» is {sentence}: it is off the board and nothing was changed. Work on the card that carries it now, or ask a person to restore it.", crate::call::utf16_head(&id, 8), field(&got["task"], "text")),
            "code": "task_archived",
        }),
        409,
    )))
}

/// `fail(e)`.
fn fail(error: &PortError) -> Reply {
    if error.name == "TaskServiceError" {
        let code = error.code.clone().unwrap_or_default();
        return reply(&json!({ "error": error.message, "code": code }), crate::shared::error_status(&code));
    }
    reply(&json!({ "error": error.message }), 500)
}

/// [`fail`] with the CHECK reading, which needs the statuses of the board.
pub(crate) fn fail_in(call: &Call, error: &PortError) -> Reply {
    if error.name != "TaskServiceError" {
        let statuses = call.constant("TASK_STATUSES").map(|v| strings(&v)).unwrap_or_default();
        if let Some(body) = patch::check_constraint_body(error, &statuses) {
            return reply(&body, 400);
        }
    }
    fail(error)
}

/// `path.isAbsolute`.
fn is_absolute(path: &str) -> bool {
    if cfg!(windows) {
        let bytes = path.as_bytes();
        path.starts_with(['/', '\\']) || (bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\'))
    } else {
        path.starts_with('/')
    }
}

/// Attachment paths are later handed to the agent as files to read: only the
/// allowlist that serves them gets through, the rest is dropped.
pub(crate) fn filter_media(call: &Call, raw: &Value) -> Option<Vec<String>> {
    let allowed = |m: &str| is_absolute(m) && call.ports.is_path_allowed(json!(m)).map(|v| truthy(&v)).unwrap_or(false);
    raw.as_array().map(|list| list.iter().filter_map(Value::as_str).filter(|m| allowed(m)).map(String::from).collect())
}

/// `acceptPreview`: the value for `previewImage`, or why not.
pub(crate) fn accept_preview(call: &Call, raw: &Value) -> Result<Result<Value, String>, PortError> {
    if raw.is_null() {
        return Ok(Ok(Value::Null));
    }
    let Some(path) = raw.as_str() else {
        return Ok(Err("atteso il path (string) di uno screenshot, video o diagramma".into())); // allow-italian
    };
    if js_trim(path).is_empty() {
        return Ok(Ok(json!("")));
    }
    if filter_media(call, &json!([path])).is_none_or(|kept| kept.is_empty()) {
        return Ok(Err("path outside the allowed folders (~/.topics/media, the app data media folder, workspace)".into()));
    }
    if !truthy(&call.ports.is_previewable_path(json!(path))?) {
        return Ok(Err("extension not previewable: it takes a .png/.jpg, a video or an .svg".into()));
    }
    if !truthy(&call.ports.file_exists(json!(path))?) {
        return Ok(Err(format!("file not found on disk: {path}")));
    }
    // A blank image is not evidence. Unreadable means unmeasured: it passes.
    let blank = || -> Result<bool, PortError> {
        let shape = call.ports.image_shape_of(json!(path))?;
        if !truthy(&shape) {
            return Ok(false);
        }
        let bytes = call.ports.file_size(json!(path))?;
        if bytes.is_null() {
            return Ok(false);
        }
        let measure = json!({ "bytes": bytes, "width": shape["width"], "height": shape["height"], "vector": shape["vector"] });
        Ok(truthy(&call.ports.is_blank_like_image(measure)?))
    };
    if blank().unwrap_or(false) {
        return Ok(Err("image is blank (flat colour): not evidence of the work".into()));
    }
    Ok(Ok(raw.clone()))
}

/// The delivery snapshot is not edited by a PATCH: the 400, or `None`.
pub(crate) fn reject_delivery_patch(body: &Value) -> Option<Reply> {
    let touched: Vec<&str> =
        ["deliveryCommit", "delivery_commit", "deliveryBranch", "delivery_branch"].into_iter().filter(|k| body.get(*k).is_some()).collect();
    if touched.is_empty() {
        return None;
    }
    let message = format!(
        "{}: the delivery snapshot is not edited from here. It is what the reviewer approved, and the distance between it and the tip of the branch is information, not an error to correct. If the branch moved on, or sits behind main, press \"Land on main\" again: the land realigns the branch by itself and publishes the tip, saying in the thread what it realigned.",
        touched.join(", ")
    );
    Some(reply(&json!({ "error": message, "code": "invalid_input" }), 400))
}

#[derive(Debug, Clone)]
pub(crate) struct Session {
    pub project_id: String,
    pub actor: String,
    pub topic_id: Option<String>,
}

/// `resolveSession`: the board and the actor behind a session key.
pub(crate) fn resolve_session(call: &Call, session_key: &str) -> Result<Option<Session>, PortError> {
    // The coordinator never gains the ordinary session surface.
    if truthy(&call.ports.is_global_orchestrator_session(json!(session_key))?) {
        return Ok(None);
    }
    let topic = call.ports.topic_by_session_key(json!(session_key))?;
    let topic_id = str_of(&topic, "id").filter(|i| !i.is_empty()).map(String::from);
    let agent = call.text("AGENT_AUTHOR_PREFIX")?;
    let actor = match &topic_id {
        Some(id) => format!("{agent}{id}"),
        None => call.text("AGENT_AUTHOR")?,
    };
    let topic_id_raw = str_of(&topic, "id").map(String::from);
    // A dispatched agent's board is that of the card bound to its topic, not of the topic's folder.
    let bound = || -> Result<Option<String>, PortError> {
        let Some(id) = &topic_id else { return Ok(None) };
        Ok(call.ports.svc_board_project_for_topic(json!(id))?.as_str().map(String::from))
    };
    if let Some(path) = str_of(&topic, "projectPath").filter(|p| !p.is_empty()) {
        let project_id = match bound()? {
            Some(project) => project,
            None => call.project_id_for(path)?,
        };
        return Ok(Some(Session { project_id, actor, topic_id: topic_id_raw }));
    }
    let cwd = call.ports.terminal_session_cwd(json!(session_key))?;
    if let Some(cwd) = cwd.as_str().filter(|c| !c.is_empty()) {
        return Ok(Some(Session {
            project_id: call.project_id_for(cwd)?,
            actor: format!("{agent}{}", crate::call::utf16_head(session_key, 16)),
            topic_id: None,
        }));
    }
    // A real chat with no project folder works the board of the cards without a project.
    if !topic.is_null() {
        let project_id = match bound()? {
            Some(project) => project,
            None => call.text("UNASSIGNED_PROJECT_ID")?,
        };
        return Ok(Some(Session { project_id, actor, topic_id: topic_id_raw }));
    }
    Ok(None)
}

fn session_token_refusal() -> Reply {
    reply(&json!({ "error": "the session token does not belong to this session: an agent can only act as its own session", "code": "session_token_mismatch" }), 403)
}

fn proof(call: &Call, session_key: &str) -> Result<String, PortError> {
    Ok(string(&call.ports.session_proof(call.headers(), json!(session_key))?))
}

/// The session a request speaks AS: without its token, an anonymous agent.
pub(crate) fn proven_session(call: &Call, session_key: &str) -> Result<Result<Session, Reply>, PortError> {
    let Some(session) = resolve_session(call, session_key)? else {
        return Ok(Err(reply(
            &json!({
                "error": "session is not bound to a project: this chat has no project folder, so it has no board. Open a project first (open_project with the project name) and retry; the cards then land on that project's board.",
                "code": "no_project",
            }),
            400,
        )));
    };
    Ok(match proof(call, session_key)?.as_str() {
        "invalid" => Err(session_token_refusal()),
        "absent" => Ok(Session { project_id: session.project_id, actor: call.text("AGENT_AUTHOR")?, topic_id: None }),
        _ => Ok(session),
    })
}

/// The coordinator's surface is a capability: a missing token is a refusal too.
pub(crate) fn proven_global_orchestrator(call: &Call, session_key: &str) -> Result<Result<Session, Reply>, PortError> {
    let registered = call.ports.eligible_global_orchestrator(json!(session_key))?;
    if registered.is_null() {
        return Ok(Err(reply(&json!({ "error": "global orchestrator session required", "code": "global_orchestrator_required" }), 403)));
    }
    if proof(call, session_key)? != "valid" {
        return Ok(Err(session_token_refusal()));
    }
    let topic = field(&registered, "topicId");
    Ok(Ok(Session { project_id: String::new(), actor: format!("{}{topic}", call.text("AGENT_AUTHOR_PREFIX")?), topic_id: Some(topic) }))
}

/// `resolveGlobalTask`: the board comes from storage, never from the caller.
pub(crate) fn resolve_global_task(call: &Call, task_id: &str) -> Result<Option<(Value, String)>, PortError> {
    Ok(call.get(task_id, None)?.map(|got| {
        let project = field(&got["task"], "projectId");
        (got, project)
    }))
}

/// A board id is accepted only when it is that of a known project folder.
pub(crate) fn resolve_explicit_global_board(call: &Call, raw: &str) -> Result<Option<String>, PortError> {
    let board = js_trim(raw);
    if board.is_empty() || board == call.text("AUTO_PROJECT_ID")? || board == call.text("UNASSIGNED_PROJECT_ID")? {
        return Ok(None);
    }
    for raw in call.project_dirs() {
        if !raw.starts_with('/') {
            continue;
        }
        let path = Some(raw.trim_end_matches('/')).filter(|p| !p.is_empty()).unwrap_or("/");
        // `generale` is the old catch-all, not a board to name.
        if path.rsplit('/').next().unwrap_or("").to_lowercase() == "generale" {
            continue;
        }
        let known = call.project_id_for(path)?;
        if known == board {
            return Ok(Some(known));
        }
    }
    Ok(None)
}

pub(crate) fn reject_unexpected_global_fields(body: &Value, allowed: &[&str]) -> Option<Reply> {
    let unexpected: Vec<&str> = body.as_object()?.keys().map(String::as_str).filter(|k| !allowed.contains(k)).collect();
    if unexpected.is_empty() {
        return None;
    }
    Some(reply(&json!({ "error": format!("global orchestrator does not accept: {}", unexpected.join(", ")), "code": "invalid_input" }), 400))
}

/// `?status=`: a value outside the closed domain is said, not queried.
pub(crate) fn as_task_status(call: &Call, raw: Option<&str>) -> Result<Value, PortError> {
    let Some(raw) = raw.filter(|r| !r.is_empty()) else { return Ok(Value::Null) };
    let statuses = strings(&call.constant("TASK_STATUSES")?);
    if statuses.iter().any(|s| s == raw) {
        return Ok(json!(raw));
    }
    Err(PortError {
        name: "TaskServiceError".into(),
        message: format!("stato \"{raw}\" inesistente: gli stati sono {}", statuses.join(", ")), // allow-italian
        code: Some("invalid_input".into()),
        status: None,
    })
}

/// The pre-review checks gate of the gestures that close a card. `force` overrides it.
pub(crate) fn checks_red_gate(call: &Call, project_id: &str, task_id: &str, force: &Value) -> Result<Option<Reply>, PortError> {
    if force == &json!(true) {
        return Ok(None);
    }
    // The watchdog never blocks an acceptance: an unreadable card goes through.
    let Ok(Some(card)) = call.task(task_id, Some(project_id)) else { return Ok(None) };
    if str_of(&card, "checksState") != Some("fail") {
        return Ok(None);
    }
    let mut red = card["checks"].as_array().and_then(|runs| runs.iter().find(|r| !truthy(&r["ok"]))).map(|r| r["name"].clone());
    // The stored verdict is of an older commit: ask what the pull request shows now.
    let branch = js_trim(str_of(&card, "deliveryBranch").unwrap_or(""));
    if !branch.is_empty() && call.has("integrationRepo")? {
        let repo = call.ports.integration_repo(json!(task_id)).unwrap_or(Value::Null);
        if truthy(&repo) {
            let now = call.ports.read_pr_checks_now(repo, json!(branch)).unwrap_or_else(|_| json!({ "kind": "unknown" }));
            if now["kind"] == json!("green") {
                let record = || -> Result<(), PortError> {
                    let row = json!({ "name": "pull request checks", "cmd": "gh pr view --json statusCheckRollup", "ok": true, "code": 0, "ms": 0, "timedOut": false, "tail": "every check of the pull request is green now" });
                    let commit = if now["head"].is_null() { card["checksCommit"].clone() } else { now["head"].clone() };
                    let mut input = json!({ "taskId": task_id, "state": "pass", "runs": [row] });
                    if !commit.is_null() || card.get("checksCommit").is_some() {
                        input["commit"] = commit;
                    }
                    let updated = call.ports.svc_record_checks(input)?;
                    call.task_updated(project_id, updated)
                };
                let _ = record(); // the gesture goes through either way
                return Ok(None);
            }
            if now["kind"] == json!("red") {
                red = Some(now["name"].clone());
            }
        }
    }
    let named = red.map(|name| format!(" (`{}`)", name.as_str().unwrap_or("undefined"))).unwrap_or_default();
    Ok(Some(reply(
        &json!({
            "error": format!("the pre-review checks are RED{named}. The normal road is to send it back to the agent; to accept it anyway use the card button that says \"anyway\"."),
            "code": "checks_failed",
        }),
        409,
    )))
}

/// While parallel attempts work one card, no single agent moves it.
pub(crate) fn fan_out_gate(call: &Call, task_id: &str, forbidden: &str) -> Result<Option<Reply>, PortError> {
    let Ok(attempts) = call.ports.attempts_list(json!(task_id)) else { return Ok(None) };
    let running: Vec<&Value> = attempts.as_array().map(|a| a.iter().filter(|x| x["state"] == json!("running")).collect()).unwrap_or_default();
    let bound = call.task(task_id, None)?.map(|t| field(&t, "assignedTopicId")).unwrap_or_default();
    if !running.iter().any(|a| bound.is_empty() || str_of(a, "topicId") != Some(&bound)) {
        return Ok(None);
    }
    Ok(Some(reply(
        &json!({
            "error": format!("this task is in fan-out: {} parallel attempts are working the same task. {forbidden}. work in YOUR worktree, commit everything on your branch, and end your turn with 2-3 sentences describing what you did: the board composes the comparison from those.", running.len()),
            "code": "fanout_running",
        }),
        409,
    )))
}

pub(crate) fn step_timeout(call: &Call) -> Result<i64, PortError> {
    Ok(call.ports.step_timeout_ms()?.as_i64().unwrap_or(DELIVERY_STEP_TIMEOUT_MS))
}

/// The chat a delivery was asked from.
pub(crate) struct Chat<'a> {
    pub session_key: &'a str,
    pub topic_id: Option<&'a str>,
}

fn said(code: &str, error: Value) -> Option<Reply> {
    Some(reply(&json!({ "error": error, "code": code }), 409))
}

fn needs_commit(error: &str) -> Option<Reply> {
    said("review_needs_commit", json!(error))
}

/// [`review_delivery_gate_now`] behind the answer deadline of `delivery.rs`. A
/// PATCH the server sent to itself has nobody waiting and is never cut.
pub(crate) fn review_delivery_gate(
    call: &mut Call,
    task_id: &str,
    project_id: &str,
    body: &Value,
    leg_ms: i64,
    path: &str,
    chat: Chat,
) -> Result<Option<Reply>, PortError> {
    // Said before any check runs: a delivery accepted «in the background» and refused after it wakes nobody in time.
    if str_of(body, "status") == Some("review") {
        let unanswered = call.ports.delivery_ask_refusal(asked_on(task_id, chat.topic_id), body.clone())?;
        if truthy(&unanswered) {
            return Ok(Some(reply(&json!({ "error": unanswered, "code": "ask_incomplete" }), 400)));
        }
    }
    if str_of(body, "status") != Some("review") || call.req.header(crate::delivery::REISSUE_HEADER).is_some() {
        return review_delivery_gate_now(call, task_id, project_id, body, leg_ms, path, chat);
    }
    crate::delivery::gate(call, crate::delivery::Ask { task_id, project_id, body, leg_ms, path }, chat)
}

/// The structural gates a DELIVERY passes before the store sees the PATCH.
/// `Some`: the refusal (or the 202) to send.
pub(crate) fn review_delivery_gate_now(
    call: &mut Call,
    task_id: &str,
    project_id: &str,
    body: &Value,
    leg_ms: i64,
    path: &str,
    chat: Chat,
) -> Result<Option<Reply>, PortError> {
    if str_of(body, "status") != Some("review") {
        return Ok(None);
    }
    // Best effort: a store hiccup never blocks a delivery.
    let mut card: Option<Value> = None;
    let mut read = || -> Result<bool, PortError> {
        card = call.get(task_id, Some(project_id))?;
        let Some(got) = &card else {
            call.ports.comment_asks_human(Value::Null)?;
            return Ok(false);
        };
        let mut last_own = Value::Null;
        for comment in got["comments"].as_array().into_iter().flatten().rev() {
            if truthy(&call.ports.is_agent_author(comment["author"].clone())?) && comment["kind"] == json!("comment") {
                last_own = comment["content"].clone();
                break;
            }
        }
        let question = truthy(&call.ports.comment_asks_human(last_own)?);
        Ok(str_of(&got["task"], "status") != Some("review") && !question)
    };
    if !read().unwrap_or(false) {
        return Ok(None);
    }
    let task = card.as_ref().map(|c| c["task"].clone()).unwrap_or(Value::Null);
    let timeout = step_timeout(call)?;
    let timed_out = json!("timeout");

    // The user's own gate comes first, and it is the cheapest.
    if call.has("hooks")? {
        let reference = if call.has("taskCheckoutRef")? {
            call.ports.task_checkout_ref(json!(task_id), json!(timeout))?
        } else {
            Value::Null
        };
        let cwd = match reference.get("cwd").filter(|c| !c.is_null()) {
            Some(cwd) => cwd.clone(),
            None => {
                let assigned = task["assignedTopicId"].clone();
                let root = call.ports.repo_root_for(json!({ "taskId": task_id, "projectId": project_id, "assignedTopicId": assigned }))?;
                if root.is_null() {
                    json!("")
                } else {
                    root
                }
            }
        };
        let payload = json!({
            "hook_event_name": "task-deliver", "session_id": chat.session_key, "cwd": cwd,
            "task_id": task_id, "project_id": project_id, "commit": reference.get("commit").cloned().unwrap_or(Value::Null),
        });
        let verdict = call.ports.hooks_task_deliver(payload, json!(timeout))?;
        if verdict == timed_out {
            eprintln!("[review-gate] task-deliver hook exceeded the ceiling for {task_id}: delivery goes on");
        } else if !truthy(&verdict["ok"]) {
            return Ok(Some(reply(&crate::call::object([("error", verdict.get("reason").cloned()), ("code", Some(json!("review_hook_refused")))]), 409)));
        }
    }

    if call.has("taskStrayBranches")? {
        // Best effort: a git hiccup never blocks a delivery.
        if let Ok(stray) = call.ports.task_stray_branches(json!(task_id), json!(timeout)) {
            if stray != timed_out && truthy(&stray) {
                return Ok(said("review_commits_off_branch", stray));
            }
        }
    }

    // «Work not done» on an empty branch is not a delivery: see `not_done.rs`.
    if let Some(refusal) = crate::not_done::gate(call, task_id, project_id, body, card.as_ref(), timeout)? {
        return Ok(Some(refusal));
    }

    // The same work-ref check CI runs, before the push.
    if call.has("taskWorkRef")? {
        match call.ports.task_work_ref(json!(task_id), json!(timeout)) {
            Ok(refusal) if refusal == timed_out => eprintln!("[review-gate] work-ref check exceeded the ceiling for {task_id}: delivery goes on"),
            Ok(refusal) if truthy(&refusal) => return Ok(said("review_needs_work_ref", refusal)),
            Ok(_) => {}
            Err(error) => eprintln!("[review-gate] work-ref check failed for {task_id}: delivery goes on: {error}"),
        }
    }

    // Work cited on a branch that is on no origin and in no pull request goes
    // back before a review is spent on it.
    let summary = str_of(body, "summary");
    match call.ports.task_unpublished_delivery(json!(task_id), json!(project_id), json!(summary), json!(timeout)) {
        Ok(refusal) if refusal == timed_out => eprintln!("[review-gate] unpublished-branch check exceeded the ceiling for {task_id}: delivery goes on"),
        Ok(refusal) if truthy(&refusal) => return Ok(said("review_needs_published_branch", refusal)),
        Ok(_) => {}
        Err(error) => eprintln!("[review-gate] unpublished-branch check failed for {task_id}: delivery goes on: {error}"),
    }

    if call.has("taskPublishBranch")? {
        // Fail closed: a push that times out or throws is a card that is NOT in review.
        let unpublished = call
            .ports
            .task_publish_branch(json!(task_id), json!(timeout))
            .unwrap_or_else(|error| json!(format!("publishing the branch failed: {error}")));
        if unpublished == timed_out {
            let seconds = topics_server_core::js::number(timeout as f64 / 1000.0);
            return Ok(said("review_branch_unpublished", json!(format!("publishing the branch took more than {seconds} s: try again, THEN set status='review'"))));
        }
        if truthy(&unpublished) {
            return Ok(said("review_branch_unpublished", unpublished));
        }
    }

    if call.has("taskWorktreeDirtProbe")? {
        let probe_gate = || -> Result<Option<Reply>, PortError> {
            let mut probe = call.ports.task_worktree_dirt_probe(json!(task_id), json!(timeout))?;
            if probe == timed_out {
                eprintln!("[review-gate] worktree probe exceeded the ceiling for {task_id}: delivery goes on");
                probe = json!({ "ok": true, "paths": [] });
            }
            if probe.is_null() {
                let has_branch = truthy(&task["deliveryBranch"]) || call.ports.task_has_branch_attempt(json!(task_id))? == json!(true);
                // Released AFTER the land: accepted only when confirmed.
                let on_main = has_branch
                    && call.has("taskReleasedDeliverySafe")?
                    && call.ports.task_released_delivery_safe(json!(task_id), json!(project_id), json!(timeout)).unwrap_or(json!(false)) == json!(true);
                if has_branch && !on_main {
                    return Ok(needs_commit("cannot verify the worktree state: the branch worktree is no longer reachable (the slot was released before review). commit your work and ensure the worktree is still linked, THEN set status='review'"));
                }
                return Ok(None);
            }
            let dirt = strings(&probe["paths"]);
            if !truthy(&probe["ok"]) {
                return Ok(needs_commit("cannot read the worktree status (git status failed). make sure your worktree has no uncommitted changes, THEN set status='review'"));
            }
            if dirt.is_empty() {
                return Ok(None);
            }
            let named = dirt.iter().take(3).map(String::as_str).collect::<Vec<_>>().join(", ");
            Ok(needs_commit(&format!(
                "your worktree has {} uncommitted change{} ({named}{}). commit them on your branch (or discard leftovers), THEN set status='review'",
                dirt.len(),
                if dirt.len() == 1 { "" } else { "s" },
                if dirt.len() > 3 { ", …" } else { "" }
            )))
        };
        // Best effort: a git or store hiccup never blocks a delivery.
        if let Ok(Some(refusal)) = probe_gate() {
            return Ok(Some(refusal));
        }
    }

    // The preview gate, only for a card the board already labelled `visibile`.
    let visible = task["labels"].as_array().is_some_and(|l| l.iter().any(|x| x["label"] == json!("visibile")));
    if visible {
        let mut preview = js_trim(str_of(&task, "previewImage").unwrap_or("")).to_string();
        if preview.is_empty() && call.has("preparePreview")? {
            let ports = call.ports.clone();
            let (id, project) = (task_id.to_string(), project_id.to_string());
            let run = Box::new(move || {
                let _ = ports.prepare_preview(json!(id), Value::Null); // best effort
                let fresh = ports.svc_get(json!(id), json!(project)).unwrap_or(Value::Null);
                let shot = js_trim(str_of(&fresh["task"], "previewImage").unwrap_or("")).to_string();
                // The client may be gone: a remembered PATCH is re-issued from here.
                let _ = ports.settle_delivery(json!(id));
                json!({ "ok": !shot.is_empty(), "comment": shot })
            });
            let leg = call.ports.preview_leg(task_id, leg_ms, run).unwrap_or(Value::Null);
            if leg.get("pending").is_some() {
                if body.is_object() {
                    call.ports.remember_delivery(json!(task_id), json!(path), body.clone())?;
                }
                return Ok(Some(reply(&json!({ "pending": true, "code": "review_preview_running", "legMs": leg_ms, "status": task["status"] }), 202)));
            }
            if leg.get("ok").is_some() {
                preview = field(&leg, "comment");
            }
        }
        if preview.is_empty() {
            // A rejected delivery must not come back by itself.
            call.ports.preview_forget(json!(task_id))?;
            call.ports.forget_delivery_memo(json!(task_id))?;
            return Ok(said(
                "review_needs_preview",
                json!("this card is labelled `visibile` (it touches client/src), so the reviewer opens it to LOOK at something. attach the durable evidence with update_task(previewImage=<absolute path>): a screenshot of one state, a clip of a behaviour, or a diagram. THEN set status='review'"),
            ));
        }
    }

    // The commands run on committed code. In legs: a 202 means "call again".
    let outcome = call.ports.run_checks_gate(json!(task_id), json!(project_id), json!(leg_ms)).unwrap_or(Value::Null);
    let leg_in_flight = |fresh: &Value| {
        let checks = if fresh["checksState"].is_null() { json!("running") } else { fresh["checksState"].clone() };
        reply(&json!({ "pending": true, "code": "review_checks_running", "legMs": leg_ms, "status": fresh["status"], "checksState": checks }), 202)
    };
    let interrupted = outcome.get("interrupted").is_some();
    if interrupted || outcome.get("pending").is_some() {
        // Remembered as sent: the server re-issues THIS request when the run ends.
        if body.is_object() {
            call.ports.remember_delivery(json!(task_id), json!(path), body.clone())?;
        }
        let fresh = call.task(task_id, Some(project_id))?.unwrap_or(Value::Null);
        if !interrupted {
            call.ports.tell_chat_about_checks_wait(json!(chat.session_key), json!(chat.topic_id), json!(task_id), json!(project_id), fresh.clone())?;
        }
        return Ok(Some(leg_in_flight(&fresh)));
    }
    call.ports.forget_delivery_memo(json!(task_id))?;
    call.ports.clear_checks_wait(json!(task_id))?;
    if !outcome.is_null() && !truthy(&outcome["ok"]) {
        return Ok(Some(reply(&crate::call::object([("error", outcome.get("comment").cloned()), ("code", Some(outcome.get("code").cloned().unwrap_or_else(|| json!("review_needs_green_checks"))))]), 409)));
    }
    Ok(None)
}

/// The card an agent writes on and the chat it writes from: a question is refused once to each.
pub(crate) fn asked_on(task_id: &str, asker: Option<&str>) -> Value {
    json!({ "card": task_id, "asker": asker.unwrap_or("agent") })
}

/// The words of an agent's comment as the thread keeps them.
pub(crate) fn said_as_question(call: &Call, body: &Value) -> Result<Option<Value>, PortError> {
    let asked = call.ports.comment_as_question(body.clone())?;
    Ok(if asked.is_string() { Some(asked) } else { body.get("content").cloned() })
}

/// `parseTaskPatch` as the routes call it.
pub(crate) fn parse_patch(call: &Call, body: &Value, scope: Scope, asked: &Value) -> Result<Parsed, PortError> {
    let statuses = strings(&call.constant("TASK_STATUSES")?);
    let classes = strings(&call.constant("ASK_CLASSES")?);
    let reserved = call.ports.resolve_reserved_ask_classes()?;
    patch::parse(&*call.ports, &statuses, &classes, body, scope, &|raw| accept_preview(call, raw), &reserved, asked)
}

/// What follows a status an agent moved: the dispatcher's queue accounting.
pub(crate) fn follow_status(call: &Call, project_id: &str, task_id: &str, prev: Option<&str>, now: Option<&str>) -> Result<(), PortError> {
    if !call.has("dispatcher")? || prev == now {
        return Ok(());
    }
    if now == Some("todo") {
        call.ports.dispatcher_on_enter_todo(json!(project_id), json!(task_id))?;
    } else if prev == Some("todo") {
        call.ports.dispatcher_on_leave_todo(json!(task_id))?;
    }
    if now == Some("done") {
        call.ports.dispatcher_on_blocker_done(json!(task_id))?;
    }
    Ok(())
}

/// A card that entered review through an agent's PATCH: with no turn open on it,
/// its preview and worktree slimming start here.
pub(crate) fn entered_review(call: &Call, task_id: &str, prev: Option<&str>, now: Option<&str>) -> Result<(), PortError> {
    if call.has("dispatcher")? && prev != Some("review") && now == Some("review") {
        call.ports.dispatcher_on_enter_review(json!(task_id))?;
    }
    Ok(())
}

/// The coordinator's PATCH: the agent transition path, board and actor resolved server side.
#[allow(clippy::too_many_arguments)] // the arguments of `patchGlobalOrchestratorTask`
pub(crate) fn patch_global_orchestrator_task(
    call: &mut Call,
    task_id: &str,
    project_id: &str,
    session: &Session,
    session_key: &str,
    mut body: Value,
    path: &str,
    origin: &str,
) -> Routed {
    let got = call.get(task_id, Some(project_id))?;
    if let Some(archived) = refuse_archived(call, got.as_ref())? {
        return Ok(Some(archived));
    }
    if let Some(refusal) = reject_delivery_patch(&body) {
        return Ok(Some(refusal));
    }
    const ALLOWED: &[&str] = &["status", "priority", "assignee", "text", "description", "summary", "legMs", "stage", "human_ask", "humanAsk", "human_ask_class", "humanAskClass", "human_ask_options", "humanAskOptions", "human_ask_short", "humanAskShort", "human_ask_yes", "humanAskYes", "human_ask_kind", "humanAskKind", "human_ask_topic", "humanAskTopic", "bar", "source", "createdSource", "created_source", "reason"];
    if let Some(refusal) = reject_unexpected_global_fields(&body, ALLOWED) {
        return Ok(Some(refusal));
    }
    let leg_ms = take_leg_ms(call, &mut body)?;
    let reason = take_status_reason(&mut body);
    let chat = Chat { session_key, topic_id: session.topic_id.as_deref() };
    if let Some(gated) = review_delivery_gate(call, task_id, project_id, &body, leg_ms, path, chat)? {
        return Ok(Some(gated));
    }
    let patch = match parse_patch(call, &body, Scope::Agent, &asked_on(task_id, session.topic_id.as_deref()))? {
        Parsed::Patch(patch) => Value::Object(patch),
        Parsed::Refused(refusal) => return Ok(Some(reply(&refusal, 400))),
    };
    let updated = (|| -> Routed {
        let prev = call.task(task_id, Some(project_id))?;
        let prev_status = prev.as_ref().and_then(|p| str_of(p, "status")).map(String::from);
        // No `agentTopicId`: the coordinator's authority does not depend on a card owning its topic.
        let task = call.ports.svc_update(with_status_reason(json!({
            "taskId": task_id, "actor": "agent", "by": session.actor, "origin": origin,
            "projectId": project_id, "patch": patch, "asCoordinator": true,
        }), reason))?;
        if prev_status.as_deref() != Some("done") && str_of(&task, "status") == Some("done") {
            crate::shared::stop_card_processes(call, task_id);
        }
        let timeout = json!(step_timeout(call)?);
        let task = crate::shared::capture_within_and_announce(call, project_id, prev_status.clone(), task, timeout)?;
        follow_status(call, project_id, task_id, prev_status.as_deref(), str_of(&task, "status"))?;
        entered_review(call, task_id, prev_status.as_deref(), str_of(&task, "status"))?;
        after_agent_update(call, project_id, task_id, &task, prev_status.as_deref())?;
        crate::call::ok(task)
    })();
    match updated {
        Ok(answer) => Ok(answer),
        Err(error) => Ok(Some(fail_in(call, &error))),
    }
}

/// `reason` says why the card changes column: it goes on the status line, not on
/// the card. Without a `status` it stays on the body, and the parser refuses it.
pub(crate) fn take_status_reason(body: &mut Value) -> Option<String> {
    body.get("status")?;
    let reason = body.get("reason")?.as_str()?.to_string();
    body.as_object_mut()?.shift_remove("reason");
    Some(reason)
}

/// The input of `svc_update`, with the reason when one was given.
pub(crate) fn with_status_reason(mut input: Value, reason: Option<String>) -> Value {
    if let (Some(input), Some(reason)) = (input.as_object_mut(), reason) {
        input.insert("statusReason".into(), reason.into());
    }
    input
}

/// `legMs` is transport, not a field of the card: read, then taken off the body.
pub(crate) fn take_leg_ms(call: &Call, body: &mut Value) -> Result<i64, PortError> {
    let raw = body.get("legMs").cloned();
    let leg = call.ports.clamp_leg_ms(raw.unwrap_or(Value::Null))?.as_i64().unwrap_or(0);
    if let Some(object) = body.as_object_mut() {
        object.shift_remove("legMs");
    }
    Ok(leg)
}

/// The review-ready edge and the url probe after an agent's PATCH.
pub(crate) fn after_agent_update(call: &mut Call, project_id: &str, task_id: &str, task: &Value, prev: Option<&str>) -> Result<(), PortError> {
    let id = field(task, "id");
    crate::shared::emit_review_ready_edge(&*call.ports, project_id, task, prev, None, || {
        Ok(call.get(&id, None)?.map(|g| g["comments"].clone()).unwrap_or(Value::Null))
    })?;
    crate::reap::trigger_url_probe(call, task_id, &task["outputUrl"], project_id);
    Ok(())
}

/// Broadcast of a new card.
pub(crate) fn created(project_id: &str, task: Value) -> Value {
    event("task:created", project_id, task)
}
