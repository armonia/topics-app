//! `server/routes/chat-move.ts`: the doors of the chat move. The move itself is
//! `lib/chat-move.ts`, behind the port.

use axum::http::HeaderMap;
use serde_json::{json, Map, Value};

use super::{decoded, one_param, set, truthy, Answer};
use crate::ports::MovePorts;

/// The destination in a body, with the project folder checked the way `PATCH /api/topics/:id` checks it.
fn destination(ports: &dyn MovePorts, headers: &HeaderMap, body: &Value) -> Result<Value, Answer> {
    let mut to = Map::new();
    match body.get("parent") {
        Some(Value::Null) => to.insert("parent".into(), Value::Null),
        Some(Value::String(p)) => to.insert("parent".into(), if p.is_empty() { Value::Null } else { p.clone().into() }),
        _ => None,
    };
    match body.get("projectPath") {
        Some(Value::Null) => {
            to.insert("projectPath".into(), Value::Null);
        }
        Some(Value::String(p)) if p.is_empty() => {
            to.insert("projectPath".into(), Value::Null);
        }
        Some(Value::String(p)) => {
            if let Some(refusal) = ports.client_project_path_refusal(headers, p) {
                return Err(Answer::error(400, &refusal));
            }
            let path = ports.canonical_project_path(p);
            if !std::fs::metadata(&path).is_ok_and(|m| m.is_dir()) {
                return Err(Answer::coded(400, &format!("project folder does not exist: {path}"), "project_not_found"));
            }
            to.insert("projectPath".into(), path.into());
        }
        _ => {}
    }
    Ok(Value::Object(to))
}

fn moved(ports: &dyn MovePorts, actor: Value, topic_id: &str, to: Value, may_widen: bool) -> Answer {
    let res = ports.move_chat(&actor, topic_id, &to, may_widen);
    if !truthy(&res["ok"]) {
        let status = res["status"].as_u64().and_then(|s| u16::try_from(s).ok()).unwrap_or(500);
        return Answer::status(status, super::object(vec![("error", res.get("error").cloned()), ("code", res.get("code").cloned())]));
    }
    let mut body = json!({ "ok": true });
    for field in ["topic", "undo", "changed"] {
        if let Some(v) = res.get(field) {
            set(&mut body, field, v.clone());
        }
    }
    Answer::ok(body)
}

/// `body` is the raw request body.
pub fn chat_move(ports: &dyn MovePorts, method: &str, path: &str, headers: &HeaderMap, body: &[u8]) -> Option<Answer> {
    route(ports, method, path, headers, body).unwrap_or_else(Some)
}

fn route(ports: &dyn MovePorts, method: &str, path: &str, headers: &HeaderMap, raw: &[u8]) -> Result<Option<Answer>, Answer> {
    let body = super::read_json(raw);
    if method == "POST" {
        if let Some(topic_id) = one_param(path, "/api/topics/:id/move")? {
            let to = destination(ports, headers, &body)?;
            let mut actor = json!({ "kind": "person", "label": "human" });
            if ports.agent_auth_ok(headers) {
                let Some(caller) = body["callerSessionKey"].as_str().filter(|s| !s.is_empty()) else {
                    return Ok(Some(Answer::coded(400, "an agent names its own session: callerSessionKey (string) is required", "caller_required")));
                };
                actor = json!({ "kind": "agent", "sessionKey": caller });
            } else if !ports.signer_is_human(headers) {
                return Ok(Some(Answer::coded(403, "a person's move comes from the interface; an agent uses its credential", "person_only")));
            }
            // Decoded twice, as Bun does.
            let may_widen = actor["kind"] == "person" && ports.is_verified_person(headers);
            return Ok(Some(moved(ports, actor, &decoded(&topic_id)?, to, may_widen)));
        }
        if let Some(session) = one_param(path, "/api/sessions/:sessionKey/move-chat")? {
            if !ports.agent_auth_ok(headers) {
                return Ok(Some(Answer::error(401, "unauthorized")));
            }
            let Some(topic_id) = body["topicId"].as_str().filter(|s| !s.is_empty()) else {
                return Ok(Some(Answer::error(400, "topicId (string) is required")));
            };
            let to = destination(ports, headers, &body)?;
            let actor = json!({ "kind": "agent", "sessionKey": decoded(&session)? });
            return Ok(Some(moved(ports, actor, topic_id, to, false)));
        }
    }
    let Some(session) = one_param(path, "/api/sessions/:sessionKey/move-grant")? else { return Ok(None) };
    if method != "GET" && method != "PUT" {
        return Ok(None);
    }
    let session = decoded(&session)?;
    if method == "GET" {
        return Ok(Some(Answer::ok(json!({ "sessionKey": session, "granted": ports.has_move_grant(&session) }))));
    }
    let Some(granted) = body["granted"].as_bool() else { return Ok(Some(Answer::error(400, "granted (boolean) is required"))) };
    // Only the direction that concedes is the person's.
    if granted && (ports.agent_auth_ok(headers) || !ports.is_verified_person(headers)) {
        let mut refusal = ports.person_only_body("letting a session move chats");
        set(&mut refusal, "code", "person_only".into());
        return Ok(Some(Answer::status(403, refusal)));
    }
    ports.set_move_grant(&session, granted, "human");
    Ok(Some(Answer::ok(json!({ "sessionKey": session, "granted": granted }))))
}
