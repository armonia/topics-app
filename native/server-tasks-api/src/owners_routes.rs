//! The two doors of `owners.rs`: the board's routes and the chat's hand-over.

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::params;
use topics_server_core::step_owners;

use crate::call::{match_route, ok, param, refuse, status, str_of, task_not_found, truthy, utf16_head, Call, Routed};
use crate::owners::{announce, auto_merge, give_back, now, read, set_step, take, write};
use crate::patch::js_trim;

const QUOTE_MAX: usize = 300;
const STEPS: [&str; 4] = ["work", "review", "approval", "conflict"];
const STEP_OWNERS: [&str; 3] = ["ai", "person", "ai_ask"];
const BAD_STEP: &str = "send { step, owner } (owner: ai, person, ai_ask or null)";

/// (pattern, action, method)
const CARD_ROUTES: [(&str, &str, &str); 4] = [
    ("/api/boards/:projectId/tasks/:taskId/step-owners", "step-owners", "PUT"),
    ("/api/boards/:projectId/tasks/:taskId/take", "take", "POST"),
    ("/api/boards/:projectId/tasks/:taskId/give-back", "give-back", "POST"),
    ("/api/boards/:projectId/tasks/:taskId/review-ok", "review-ok", "POST"),
];

fn person_only(call: &Call, what: &str) -> Routed {
    let body = call.ports.person_only_body(json!(what))?;
    status(403, body)
}

/// `{ step, owner }` with `owner` present: one of the three, or `null`.
fn step_and_owner(body: &Value) -> Option<(String, Option<String>)> {
    let step = str_of(body, "step").filter(|s| STEPS.contains(s))?;
    match body.get("owner")? {
        Value::Null => Some((step.to_string(), None)),
        Value::String(o) if STEP_OWNERS.contains(&o.as_str()) => Some((step.to_string(), Some(o.clone()))),
        _ => None,
    }
}

fn board_choices(call: &mut Call, project_id: &str) -> Routed {
    if call.req.method == "PUT" {
        // Read before the check: the signature covers the body's digest.
        let body = call.body();
        if !truthy(&call.ports.is_verified_person(call.headers())?) {
            return person_only(call, "changing who does a step on a board");
        }
        let Some((step, owner)) = step_and_owner(&body) else { return refuse(400, BAD_STEP, "invalid_input") };
        // `approval` ai/person IS the board's merge switch: one setting, not two.
        if step == "approval" && owner.as_deref().is_some_and(|o| o != "ai_ask") {
            call.ports.svc_update_board_settings(json!(project_id), json!({ "dispatchAutoMerge": owner.as_deref() == Some("ai") }))?;
        }
        write(call, |db| {
            match owner.as_deref().filter(|o| !(step == "approval" && *o != "ai_ask")) {
                Some(owner) => db.execute(
                    "INSERT INTO board_step_owners (project_id, step, owner, updated_at) VALUES (?, ?, ?, ?)
                     ON CONFLICT(project_id, step) DO UPDATE SET owner = excluded.owner, updated_at = excluded.updated_at",
                    params![project_id, step, owner, now()],
                )?,
                None => db.execute("DELETE FROM board_step_owners WHERE project_id = ? AND step = ?", [project_id, step.as_str()])?,
            };
            Ok(())
        })?;
        let settings = call.ports.svc_get_board_settings(json!(project_id))?;
        call.broadcast(json!({ "type": "board:settings", "projectId": project_id, "settings": settings }))?;
    }
    let choices: Map<String, Value> = read(call, |db| {
        if !step_owners::has_tables(db)? {
            return Ok(Map::new());
        }
        let mut query = db.prepare("SELECT step, owner FROM board_step_owners WHERE project_id = ?")?;
        let rows = query.query_map([project_id], |r| Ok((r.get::<_, String>(0)?, Value::String(r.get(1)?))))?;
        rows.collect()
    })?;
    ok(json!({ "choices": choices, "autoMerge": auto_merge(call, project_id)? }))
}

fn card_action(call: &mut Call, project_id: &str, task_id: &str, action: &str) -> Routed {
    let Some(task) = call.task(task_id, Some(project_id))? else { return task_not_found() };
    match action {
        "take" => {
            if !truthy(&call.ports.is_person_by_interface(call.headers())?) {
                return person_only(call, "taking a card");
            }
            if str_of(&task, "status") == Some("done") {
                return refuse(409, "the card is closed", "invalid_transition");
            }
            ok(take(call, project_id, &task, "user", None)?)
        }
        "give-back" => {
            if !truthy(&call.ports.is_verified_person(call.headers())?) {
                return person_only(call, "giving a card back to the AI");
            }
            match give_back(call, project_id, &task, "user")? {
                Some(back) => ok(back),
                None => refuse(409, "nobody took this card", "invalid_transition"),
            }
        }
        "review-ok" => {
            if !truthy(&call.ports.is_verified_person(call.headers())?) {
                return person_only(call, "clearing a review");
            }
            let commit = str_of(&task, "deliveryCommit").filter(|c| !c.is_empty() && str_of(&task, "status") == Some("review"));
            let Some(commit) = commit else { return refuse(409, "there is no delivered commit to clear", "invalid_transition") };
            write(call, |db| {
                db.execute(
                    "INSERT INTO card_review_oks (card_id, commit_sha, at) VALUES (?, ?, ?) ON CONFLICT(card_id) DO UPDATE SET commit_sha = excluded.commit_sha, at = excluded.at",
                    params![task_id, commit, now()],
                )?;
                Ok(())
            })?;
            ok(announce(call, project_id, task_id)?)
        }
        _ => {
            let body = call.body();
            let Some((step, owner)) = step_and_owner(&body) else { return refuse(400, BAD_STEP, "invalid_input") };
            // Only `person` tightens; everything else can take `person` away.
            let allowed = if owner.as_deref() == Some("person") { call.ports.is_person_by_interface(call.headers())? } else { call.ports.is_verified_person(call.headers())? };
            if !truthy(&allowed) {
                return person_only(call, "changing who does a step");
            }
            ok(set_step(call, project_id, &task, &step, owner.as_deref(), "user", None)?)
        }
    }
}

/// The board's door. `None`: not one of these routes.
pub(crate) fn board_routes(call: &mut Call, path: &str) -> Option<Routed> {
    let method = call.req.method.clone();
    match match_route(path, "/api/boards/:projectId/step-owners") {
        Ok(Some(p)) if method == "GET" || method == "PUT" => {
            let project = param(&p, "projectId").to_string();
            return Some(call.tried(|call| board_choices(call, &project)));
        }
        Err(error) => return Some(Err(error)),
        _ => {}
    }
    for (pattern, action, wanted) in CARD_ROUTES {
        match match_route(path, pattern) {
            Ok(Some(p)) if method == wanted => {
                let (project, task) = (param(&p, "projectId").to_string(), param(&p, "taskId").to_string());
                return Some(call.tried(|call| card_action(call, &project, &task, action)));
            }
            Err(error) => return Some(Err(error)),
            _ => {}
        }
    }
    None
}

/// The chat's door: "I'll do this one", typed by a person. It can only set
/// `person` (one step, or the whole card), and the sentence is required.
pub(crate) fn hand_card_to_person(call: &mut Call, project_id: &str, task_id: &str) -> Routed {
    let (project, id) = (project_id.to_string(), task_id.to_string());
    call.tried(move |call| {
        let body = call.body();
        let quote = utf16_head(js_trim(str_of(&body, "quote").unwrap_or("")), QUOTE_MAX).to_string();
        if quote.is_empty() {
            return refuse(400, "quote is required: the person's own words asking to do it themselves", "invalid_input");
        }
        if body.get("owner").is_some_and(|o| o != "person") {
            return refuse(403, "a chat can only hand a step to the person: giving it back to the AI is the person's, from the card", "person_only");
        }
        let step = body.get("step").map(|s| s.as_str().filter(|s| STEPS.contains(s)));
        if step == Some(None) {
            return refuse(400, "step must be work, review, approval or conflict", "invalid_input");
        }
        let Some(task) = call.task(&id, Some(&project))? else { return task_not_found() };
        if str_of(&task, "status") == Some("done") {
            return refuse(409, "the card is closed", "invalid_transition");
        }
        match step.flatten() {
            None => ok(take(call, &project, &task, "user:chat", Some(&quote))?),
            Some(step) => ok(set_step(call, &project, &task, step, Some("person"), "user:chat", Some(&quote))?),
        }
    })
}
