//! `server/routes/topics-session-control.ts`:
//! `POST /api/sessions/:sessionKey/{switch-topic,new-topic,create-project,open-project}`.

use serde_json::{json, Value};

use super::{decoded, js_trim, one_param, text_of, Answer};
use crate::ports::SessionControlPorts;

/// `[^a-zA-Z0-9_-]` removed.
pub(crate) fn safe_name(raw: &str) -> String {
    raw.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect()
}

pub(crate) fn base_name(path: &str) -> &str {
    std::path::Path::new(path).file_name().and_then(|n| n.to_str()).unwrap_or("")
}

pub fn session_control(ports: &dyn SessionControlPorts, method: &str, path: &str, body: &[u8]) -> Option<Answer> {
    route(ports, method, path, body).unwrap_or_else(Some)
}

fn route(ports: &dyn SessionControlPorts, method: &str, path: &str, raw: &[u8]) -> Result<Option<Answer>, Answer> {
    let mut found = None;
    for action in ["switch-topic", "new-topic", "create-project", "open-project"] {
        if let Some(key) = one_param(path, &format!("/api/sessions/:sessionKey/{action}"))? {
            found = Some((action, key));
        }
    }
    let Some((action, key)) = found else { return Ok(None) };
    if method != "POST" {
        return Ok(None);
    }
    // Decoded twice, as Bun does.
    let key = decoded(&key)?;
    if ports.is_global_orchestrator_session(&key) {
        return Ok(Some(Answer::coded(403, "the global coordinator has no project or topic-control authority", "orchestrator_topic_invariant")));
    }
    let current = ports.topic_by_session_key(&key);
    let body = || super::read_json(raw);
    let not_a_chat = |message: &str, tool: &str| Answer::status(400, json!({ "error": message, "code": "not_a_chat_topic", "tool": tool }));
    let no_topic = || Answer::error(404, "no chat topic bound to this session");
    let answer = match action {
        "switch-topic" => match current {
            None if ports.terminal_session(&key).is_some() => not_a_chat(
                "switch_topic acts on chat topics; this is a terminal Claude tab with no conversation to switch. To move this tab into a project use open_project (or move_session_to_project with an absolute path).",
                "switch_topic",
            ),
            None => no_topic(),
            Some(current) => {
                let body = body();
                let target = text_of(&body, "topicId");
                if target.is_empty() {
                    Answer::error(400, "topicId (string) is required")
                } else {
                    let r = ports.switch_topic(&current, target);
                    let message = text_of(&r, "message");
                    match (r["ok"] == true, r["code"].as_str()) {
                        (true, _) => Answer::ok(super::object(vec![("ok", Some(true.into())), ("toTopicId", r.get("toTopicId").cloned())])),
                        // Archived is a client error: the topic is there, it just cannot be switched to.
                        (_, Some("archived")) => Answer::status(400, json!({ "error": message, "code": "topic_archived", "topicId": target })),
                        (_, Some("ambiguous")) => Answer::coded(409, message, "topic_ambiguous"),
                        _ => Answer::error(404, message),
                    }
                }
            }
        },
        "new-topic" => match current {
            None if ports.terminal_session(&key).is_some() => not_a_chat(
                "new_topic forks a new chat topic from the current one; this is a terminal Claude tab with no conversation. To move this tab into a project use open_project (or move_session_to_project with an absolute path).",
                "new_topic",
            ),
            None => no_topic(),
            Some(current) => {
                let body = body();
                let title = js_trim(text_of(&body, "title"));
                if title.is_empty() {
                    Answer::error(400, "title (string) is required")
                } else {
                    let topic = ports.create_topic(&current, title);
                    Answer::ok(json!({ "ok": true, "topicId": topic["id"] }))
                }
            }
        },
        _ => {
            let terminal: Option<Value> = if current.is_some() { None } else { ports.terminal_session(&key) };
            if current.is_none() && terminal.is_none() {
                return Ok(Some(no_topic()));
            }
            let body = body();
            let create = action == "create-project";
            let dir = if create {
                let name = safe_name(js_trim(text_of(&body, "name")));
                if name.is_empty() {
                    return Ok(Some(Answer::error(400, "name (alphanumeric) is required")));
                }
                // Create means create: a name already taken is never bound silently.
                let (dir, exists) = ports.scaffold_project(&name).map_err(|e| Answer::error(500, &e))?;
                if exists {
                    return Ok(Some(Answer::status(
                        409,
                        json!({ "error": format!("project \"{name}\" already exists"), "code": "project_exists", "name": name, "projectPath": dir }),
                    )));
                }
                dir
            } else {
                let reference = text_of(&body, "ref");
                if reference.is_empty() {
                    return Ok(Some(Answer::error(400, "ref (string) is required")));
                }
                // Raw paths are not trusted: a model never reaches a folder Topics does not know.
                match ports.resolve_project_ref(reference, false) {
                    Some(dir) => dir,
                    None => return Ok(Some(Answer::error(404, "project not found (must be a project Topics already knows)"))),
                }
            };
            if let Some(current) = &current {
                if !ports.bind_topic_to_project(text_of(current, "id"), &dir, true, true) {
                    let message = "topic not found for this session";
                    return Ok(Some(if create {
                        Answer::status(404, json!({ "error": message, "code": "project_created_unbound", "projectPath": dir }))
                    } else {
                        Answer::error(404, message)
                    }));
                }
            } else if let Some(terminal) = &terminal {
                ports.move_terminal_pane_to_project(terminal, &dir);
                ports.broadcast(json!({ "type": "open-project", "projectPath": dir }));
            }
            if create {
                ports.seed_chat_project_unless_card(&key, base_name(&dir));
            }
            Answer::ok(json!({ "ok": true, "projectPath": dir }))
        }
    };
    Ok(Some(answer))
}
