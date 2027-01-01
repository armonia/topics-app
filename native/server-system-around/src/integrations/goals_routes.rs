//! `server/routes/goals.ts`: the goal and the open questions of a chat. The
//! rows belong to `services/goals` and `services/open-questions`
//! ([`super::ports::GoalsStore`]).

use serde_json::{json, Value};
use topics_server_shared::shared::ask_class::{parse_person_ask_class, USER_ASK_REFUSAL};

use super::jsx;
use super::ports::GoalsStore;

/// Status and JSON body.
pub type Answer = (u16, Value);

fn error(status: u16, message: &str) -> Answer {
    (status, json!({ "error": message }))
}

/// `matchRoute`: the decoded parameters, `Err` where decoding throws.
fn match_route(path: &str, pattern: &str) -> Result<Option<Vec<String>>, String> {
    let parts: Vec<&str> = path.split('/').collect();
    let wanted: Vec<&str> = pattern.split('/').collect();
    if parts.len() != wanted.len() {
        return Ok(None);
    }
    let mut params = Vec::new();
    for (part, want) in parts.iter().zip(wanted) {
        if want.starts_with(':') {
            params.push(jsx::decode_component(part).ok_or("URIError: URI error")?);
        } else if *part != want {
            return Ok(None);
        }
    }
    Ok(Some(params))
}

fn coordinator() -> Answer {
    (403, json!({ "error": "the global coordinator cannot access generic topic goals", "code": "orchestrator_topic_invariant" }))
}

fn steps_of(body: &Value) -> Option<Vec<Value>> {
    let raw = body["steps"].as_array()?;
    Some(
        raw.iter()
            .map(|s| match s {
                Value::String(s) => json!({ "content": s }),
                _ => {
                    let content = match s.get("content") {
                        None | Some(Value::Null) => String::new(),
                        Some(v) => jsx::string(v),
                    };
                    match s.get("status") {
                        Some(status) => json!({ "content": content, "status": status }),
                        None => json!({ "content": content }),
                    }
                }
            })
            .collect(),
    )
}

fn trimmed(body: &Value, key: &str) -> String {
    body[key].as_str().map(jsx::trim).unwrap_or("").to_string()
}

fn announce(store: &dyn GoalsStore, topic: &str) -> Result<(), String> {
    let goal = store.active_goal(topic)?;
    store.broadcast(json!({ "type": "goal:updated", "topicId": topic, "goal": goal }));
    Ok(())
}

fn announce_questions(store: &dyn GoalsStore, topic: &str) -> Result<(), String> {
    let questions = store.open_questions(topic)?;
    store.broadcast(json!({ "type": "open-questions:updated", "topicId": topic, "questions": questions }));
    Ok(())
}

fn close(store: &dyn GoalsStore, topic: &str, body: &Value) -> Result<Answer, String> {
    let active = store.active_goal(topic)?;
    if active.is_null() {
        return Ok(error(404, "no active goal"));
    }
    let status = if body["status"] == "achieved" { "achieved" } else { "abandoned" };
    let goal = store.close_goal(&jsx::string(&active["id"]), status)?;
    announce(store, topic)?;
    Ok((200, json!({ "goal": goal })))
}

/// `None` when the route is not one of these. `body` is the parsed JSON, or
/// `Null` when there was none to parse. `Err` is what the original throws.
pub fn handle(store: &dyn GoalsStore, method: &str, path: &str, body: &Value) -> Result<Option<Answer>, String> {
    let some = |a: Answer| Ok(Some(a));
    if path == "/api/open-questions" && method == "GET" {
        return some((200, json!({ "questions": store.all_open_questions()? })));
    }
    if let Some(p) = match_route(path, "/api/topics/:id/open-questions")? {
        if method == "GET" {
            return some((200, json!({ "questions": store.open_questions(&p[0])? })));
        }
    }
    let list = match_route(path, "/api/sessions/:sessionKey/open-questions")?;
    let item = match_route(path, "/api/sessions/:sessionKey/open-questions/:qid")?;
    let session = list.as_ref().or(item.as_ref()).map(|p| p[0].clone()).filter(|s| !s.is_empty());
    if let Some(session) = session {
        if (list.is_some() && (method == "POST" || method == "GET")) || (item.is_some() && method == "DELETE") {
            // Decoded a second time, as the original does.
            let key = jsx::decode_component(&session).ok_or("URIError: URI error")?;
            if store.is_coordinator_session(&key)? {
                return some(coordinator());
            }
            let Some(topic) = store.topic_of_session(&key)? else { return some(error(404, "no topic for this session")) };
            if method == "GET" {
                return some((200, json!({ "questions": store.open_questions(&topic)? })));
            }
            if method == "DELETE" {
                if let Some(item) = &item {
                    if !store.close_open_question(&topic, &item[1], "withdrawn")? {
                        return some(error(404, "no open question with this id: it was already answered or withdrawn, or the id is wrong"));
                    }
                    announce_questions(store, &topic)?;
                    return some((200, json!({ "ok": true })));
                }
            }
            let question = trimmed(body, "question");
            if question.is_empty() {
                return some(error(400, "question required"));
            }
            if let Some(unreadable) = topics_server_shared::shared::ask_forms::form_refusal(&question) {
                return some(error(400, &format!("question: {unreadable}")));
            }
            let Some(class) = parse_person_ask_class(&body["class"]) else { return some(error(400, USER_ASK_REFUSAL)) };
            let created = store.ask_open_question(&topic, &question, class, body.get("images"), body.get("options"))?;
            announce_questions(store, &topic)?;
            return some((201, json!({ "question": created })));
        }
    }
    let denied = |topic: &str| -> Result<bool, String> { store.is_coordinator_topic(topic) };

    if let Some(p) = match_route(path, "/api/topics/:id/goal")? {
        let topic = p[0].as_str();
        if matches!(method, "GET" | "PUT" | "DELETE") && denied(topic)? {
            return some(coordinator());
        }
        match method {
            "GET" => return some((200, json!({ "goal": store.active_goal(topic)?, "history": store.list_goals(topic)? }))),
            "PUT" => {
                let content = trimmed(body, "content");
                if content.is_empty() {
                    return some(error(400, "content required"));
                }
                let by = if body["createdBy"] == "agent" { "agent" } else { "human" };
                let goal = store.set_goal(topic, &content, by)?;
                announce(store, topic)?;
                return some((201, json!({ "goal": goal })));
            }
            "DELETE" => return some(close(store, topic, body)?),
            _ => {}
        }
    }
    if let Some(p) = match_route(path, "/api/topics/:id/goal/loop")? {
        if method == "POST" {
            let topic = p[0].as_str();
            if denied(topic)? {
                return some(coordinator());
            }
            let active = store.active_goal(topic)?;
            if active.is_null() {
                return some(error(404, "no active goal"));
            }
            let patch = if body["state"] == "running" { json!({ "state": "running", "continuations": 0, "idleTurns": 0 }) } else { json!({ "state": "stopped" }) };
            let goal = store.set_goal_loop(&jsx::string(&active["id"]), &patch)?;
            announce(store, topic)?;
            return some((200, json!({ "goal": goal })));
        }
    }
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/goal/steps")? {
        if method == "PUT" {
            let key = jsx::decode_component(&p[0]).ok_or("URIError: URI error")?;
            if store.is_coordinator_session(&key)? {
                return some(coordinator());
            }
            let Some(topic) = store.topic_of_session(&key)? else { return some(error(404, "no topic for this session")) };
            if denied(&topic)? {
                return some(coordinator());
            }
            let active = store.active_goal(&topic)?;
            if active.is_null() {
                return some(error(404, "no active goal"));
            }
            let Some(steps) = steps_of(body) else { return some(error(400, "steps array required")) };
            let id = jsx::string(&active["id"]);
            store.replace_steps(&id, &steps)?;
            announce(store, &topic)?;
            return some((200, json!({ "goal": store.goal(&id)? })));
        }
    }
    if let Some(p) = match_route(path, "/api/sessions/:sessionKey/goal")? {
        if matches!(method, "GET" | "PUT" | "DELETE") {
            let key = jsx::decode_component(&p[0]).ok_or("URIError: URI error")?;
            if store.is_coordinator_session(&key)? {
                return some(coordinator());
            }
            let Some(topic) = store.topic_of_session(&key)? else { return some(error(404, "no topic for this session")) };
            if denied(&topic)? {
                return some(coordinator());
            }
            if method == "PUT" {
                let content = trimmed(body, "content");
                if content.is_empty() {
                    return some(error(400, "content required"));
                }
                let active = store.active_goal(&topic)?;
                if active["createdBy"] == "human" {
                    let said = jsx::string(&active["content"]);
                    return some(error(409, &format!("a goal declared by the person is active («{said}»): only they can replace it. Plan inside it with update_goal_steps, or close it with close_goal when it is met.")));
                }
                if !active.is_null() && active["content"] == content.as_str() {
                    return some((200, json!({ "goal": active })));
                }
                let goal = store.set_goal(&topic, &content, "agent")?;
                announce(store, &topic)?;
                return some((201, json!({ "goal": goal })));
            }
            if method == "GET" {
                return some((200, json!({ "goal": store.active_goal(&topic)?, "history": store.list_goals(&topic)? })));
            }
            return some(close(store, &topic, body)?);
        }
    }
    for (pattern, verb) in [("/api/goals/:id/reopen", "POST"), ("/api/goals/:id/promote", "POST"), ("/api/goals/:id/steps", "PUT")] {
        let Some(p) = match_route(path, pattern)? else { continue };
        if method != verb {
            continue;
        }
        let id = p[0].as_str();
        let existing = store.goal(id)?;
        if existing.is_null() {
            return some(error(404, "goal not found"));
        }
        let topic = jsx::string(&existing["topicId"]);
        if denied(&topic)? {
            return some(coordinator());
        }
        let goal = if pattern.ends_with("reopen") {
            store.reopen_goal(id)?
        } else if pattern.ends_with("promote") {
            store.promote_goal(id)?
        } else {
            let Some(steps) = steps_of(body) else { return some(error(400, "steps array required")) };
            store.replace_steps(id, &steps)?;
            announce(store, &topic)?;
            return some((200, json!({ "goal": store.goal(id)? })));
        };
        announce(store, &topic)?;
        return some((200, json!({ "goal": goal })));
    }
    Ok(None)
}
