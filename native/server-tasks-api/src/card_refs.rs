//! `tasks-card-refs.ts`: a card named by its short id is named in full before
//! any route reads it, in the path and in the body.

use serde_json::{json, Value};

use crate::api::Reply;
use crate::call::{decode_component, encode_component, field, reply, str_of, Call};
use crate::patch::js_trim;
use crate::ports::PortError;

/// The body fields that name a card on the agent routes.
const CARD_REF_FIELDS: [&str; 5] = ["task_id", "parent_task_id", "blocked_by_task_id", "blockedByTaskId", "until_task_id"];

pub(crate) enum Resolved {
    Path(String),
    Refused(Reply),
}

/// `resolveTaskIdRef`: the full id, or the 409 that lists the candidates.
fn hit(call: &Call, reference: &str, scope: Option<&str>) -> Result<Result<String, Reply>, PortError> {
    let found = call.ports.resolve_task_id_ref(json!(reference), json!(scope))?;
    Ok(match found.get("conflict") {
        Some(conflict) => Err(reply(conflict, 409)),
        None => Ok(field(&found, "id")),
    })
}

/// `(base, surface, key, ref, rest)` of an agent path naming tasks or mail waits.
fn agent_path(path: &str) -> Option<(String, &str, &str, Option<&str>, String)> {
    let parts: Vec<&str> = path.split('/').collect();
    let (surface, key, kind) = (*parts.get(2)?, *parts.get(3)?, *parts.get(4)?);
    if !parts[0].is_empty() || parts[1] != "api" || !matches!(surface, "sessions" | "orchestrator-sessions") || key.is_empty() || !matches!(kind, "tasks" | "mail-waits") {
        return None;
    }
    let reference = parts.get(5).copied().filter(|r| !r.is_empty());
    let rest = parts.get(if reference.is_some() { 6 } else { 5 }..).filter(|r| !r.is_empty());
    let rest = rest.map(|r| format!("/{}", r.join("/"))).unwrap_or_default();
    Some((format!("/api/{surface}/{key}/{kind}"), surface, key, reference, rest))
}

pub(crate) fn resolve(call: &mut Call, path: &str) -> Result<Resolved, PortError> {
    let method = call.req.method.as_str();
    if method == "GET" {
        if let Some(reference) = path.strip_prefix("/api/all-boards/tasks/").filter(|r| !r.is_empty() && !r.contains('/')) {
            return Ok(match hit(call, &decode_component(reference)?, None)? {
                Ok(id) => Resolved::Path(format!("/api/all-boards/tasks/{}", encode_component(&id))),
                Err(conflict) => Resolved::Refused(conflict),
            });
        }
    }
    let Some((base, surface, key, reference, rest)) = agent_path(path) else { return Ok(Resolved::Path(path.into())) };
    // An unproven caller is left to the route's own refusal: no candidate is listed to it.
    let key = decode_component(key)?;
    let mut scope = None;
    if surface == "sessions" {
        match crate::guards::proven_session(call, &key)? {
            Ok(session) => scope = Some(session.project_id),
            Err(_) => return Ok(Resolved::Path(path.into())),
        }
    } else if crate::guards::proven_global_orchestrator(call, &key)?.is_err() {
        return Ok(Resolved::Path(path.into()));
    }

    let mut resolved = path.to_string();
    // `mail-waits/:waitId` is a wait, not a card.
    if let Some(reference) = reference.filter(|_| base.ends_with("/tasks")) {
        match hit(call, &decode_component(reference)?, scope.as_deref())? {
            Ok(id) => resolved = format!("{base}/{}{rest}", encode_component(&id)),
            Err(conflict) => return Ok(Resolved::Refused(conflict)),
        }
    }
    if !matches!(call.req.method.as_str(), "POST" | "PATCH" | "PUT") {
        return Ok(Resolved::Path(resolved));
    }
    let mut body = call.body();
    if body.is_object() {
        for name in CARD_REF_FIELDS {
            let Some(value) = str_of(&body, name).map(js_trim).filter(|v| !v.is_empty()).map(String::from) else { continue };
            match hit(call, &value, scope.as_deref())? {
                Ok(id) => body[name] = Value::from(id),
                Err(conflict) => return Ok(Resolved::Refused(conflict)),
            }
        }
        // The list of blockers names cards too.
        if let Some(list) = body.get("blockedByTaskIds").and_then(Value::as_array).cloned() {
            let mut named = Vec::with_capacity(list.len());
            for entry in list {
                let Some(value) = entry.as_str().map(js_trim).filter(|v| !v.is_empty()) else {
                    named.push(entry);
                    continue;
                };
                match hit(call, value, scope.as_deref())? {
                    Ok(id) => named.push(Value::from(id)),
                    Err(conflict) => return Ok(Resolved::Refused(conflict)),
                }
            }
            body["blockedByTaskIds"] = Value::from(named);
        }
    }
    call.set_body(body);
    Ok(Resolved::Path(resolved))
}
