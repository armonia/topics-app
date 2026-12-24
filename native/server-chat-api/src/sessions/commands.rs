//! `server/routes/topics-commands.ts`: `POST /api/command`, the processes and
//! live work of a chat, and its project id. `POST /api/open-project` is in the
//! module above, answered from `Ctx` alone.

use serde_json::{json, Value};
use topics_server_core::js;

use super::session_control::safe_name;
use super::{js_string, js_trim, match_route, one_param, set, text_of, truthy, Answer};
use crate::ports::CommandPorts;
use crate::session_status::session_status;

/// `EFFORT_TIERS` (`shared/effort.ts`).
const EFFORT_TIERS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
const COORDINATOR: &str = "orchestrator_topic_invariant";

/// `JSON.stringify(value, null, 2)`.
pub fn pretty(value: &Value) -> String {
    fn write(value: &Value, depth: usize, out: &mut String) {
        let pad = |out: &mut String, depth| out.push_str(&"  ".repeat(depth));
        match value {
            Value::Array(items) if !items.is_empty() => {
                out.push_str("[\n");
                for (i, item) in items.iter().enumerate() {
                    pad(out, depth + 1);
                    write(item, depth + 1, out);
                    out.push_str(if i + 1 < items.len() { ",\n" } else { "\n" });
                }
                pad(out, depth);
                out.push(']');
            }
            Value::Object(map) if !map.is_empty() => {
                out.push_str("{\n");
                for (i, (key, item)) in map.iter().enumerate() {
                    pad(out, depth + 1);
                    out.push_str(&Value::from(key.as_str()).to_string());
                    out.push_str(": ");
                    write(item, depth + 1, out);
                    out.push_str(if i + 1 < map.len() { ",\n" } else { "\n" });
                }
                pad(out, depth);
                out.push('}');
            }
            other => out.push_str(&js::stringify(other)),
        }
    }
    let mut out = String::new();
    write(value, 0, &mut out);
    out
}

/// The copy `/clear` leaves behind. A failure is logged and the clear goes on.
fn backup(ports: &dyn CommandPorts, key: &str, messages: &[Value]) {
    let dir = ports.base_dir().join("backups");
    // One `_` per UTF-16 unit, as the regular expression replaces.
    let safe: String = key.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_string() } else { "_".repeat(c.len_utf16()) }).collect();
    let stamp = js::iso_time(js::now_ms()).replace([':', '.'], "-");
    let file = dir.join(format!("{safe}_{stamp}.json"));
    let written = std::fs::create_dir_all(&dir).and_then(|()| std::fs::write(&file, pretty(&Value::Array(messages.to_vec()))));
    if let Err(error) = written {
        eprintln!("[clear] Backup failed: {error}");
    }
}

/// `model` and `effort`: the column is written, the windows told, the provider refreshed if it changed.
fn set_on_topic(ports: &dyn CommandPorts, mut topic: Value, field: &str, wanted: Value) -> (Value, serde_json::Map<String, Value>) {
    let previous = topic.get(field).cloned().unwrap_or(Value::Null);
    set(&mut topic, field, wanted.clone());
    set(&mut topic, "updatedAt", js::iso_time(js::now_ms()).into());
    ports.save_topic(&topic);
    ports.broadcast(json!({ "type": "topic:updated", "topic": topic }));
    let pending = if previous != wanted { ports.refresh_and_say(&topic, field) } else { Default::default() };
    (topic, pending)
}

fn command(ports: &dyn CommandPorts, body: &Value) -> Answer {
    let (asked, key) = (&body["command"], &body["sessionKey"]);
    if !truthy(asked) || !truthy(key) {
        return Answer::error(400, "command and sessionKey required");
    }
    let key = js_string(key);
    let key = key.as_str();
    let args = &body["args"];
    if ports.is_global_orchestrator_session(key) && !ports.is_eligible_global_orchestrator_session(key) {
        return Answer::coded(409, "the global coordinator topic invariant is violated", COORDINATOR);
    }
    let no_topic = || Answer::error(404, "No topic found for this session");
    match asked.as_str().unwrap_or("") {
        "status" => {
            let topic = ports.topic_by_session_key(key).unwrap_or(Value::Null);
            let fallback = if truthy(&topic["model"]) { None } else { ports.default_model_of_provider(topic["provider"].as_str()) };
            let output = session_status(key, &topic, fallback.as_deref());
            Answer::ok(json!({ "ok": true, "command": "status", "output": output }))
        }
        "clear" => {
            let existing = ports.load_local_messages(key);
            if !existing.is_empty() {
                backup(ports, key, &existing);
            }
            ports.save_local_messages(key, &[]);
            // A branch emptied by the person takes nobody's history back.
            ports.consume_fork(key);
            // The table is what is seen: the provider is told apart, or it remembers.
            let told = match ports.clear_action(key).as_str() {
                "reset" => ports.reset_provider_session(key),
                "in-band" => ports.send_to_session(key, "/clear"),
                _ => {
                    eprintln!("[clear] the provider cannot forget a session: only the chat was emptied");
                    Ok(())
                }
            };
            if let Err(error) = told {
                eprintln!("Failed to clear provider session: {error}");
            }
            ports.broadcast(json!({ "type": "clear", "sessionKey": key }));
            Answer::ok(json!({ "ok": true, "command": "clear", "message": "Conversation cleared" }))
        }
        "model" => {
            let name = &args["model"];
            if !truthy(name) {
                return Answer::error(400, "model name required");
            }
            let Some(topic) = ports.topic_by_session_key(key) else { return no_topic() };
            let name = js_string(name);
            let name = js_trim(&name);
            let wanted = if name.is_empty() { Value::Null } else { name.into() };
            let (topic, pending) = set_on_topic(ports, topic, "model", wanted);
            let mut answer = json!({ "ok": true, "command": "model", "model": topic["model"] });
            for (k, v) in pending {
                set(&mut answer, &k, v);
            }
            set(&mut answer, "message", format!("Modello impostato: {}. Attivo dal prossimo turno.", js_string(&topic["model"])).into());
            Answer::ok(answer)
        }
        "effort" => {
            let level = if truthy(&args["level"]) { &args["level"] } else { &args["effort"] };
            let tier = if truthy(level) { js_trim(&js_string(level)).to_lowercase() } else { String::new() };
            if !EFFORT_TIERS.contains(&tier.as_str()) {
                return Answer::error(400, "Uso: /effort <low|medium|high|xhigh|max>");
            }
            let Some(topic) = ports.topic_by_session_key(key) else { return no_topic() };
            let (_, pending) = set_on_topic(ports, topic, "effort", tier.clone().into());
            let mut answer = json!({ "ok": true, "command": "effort", "level": tier });
            for (k, v) in pending {
                set(&mut answer, &k, v);
            }
            set(&mut answer, "message", format!("Effort impostato: {tier}. Attivo dal prossimo turno.").into());
            Answer::ok(answer)
        }
        "compact" => {
            let Some(done) = ports.compact_now(key) else {
                return Answer::coded(400, "this engine does not compact on request", "compact_unsupported");
            };
            if !done.compacted && done.busy {
                return Answer::coded(409, "a turn is running", "turn_in_progress");
            }
            if !done.compacted {
                return Answer::ok(json!({ "ok": true, "command": "compact", "compacted": false }));
            }
            // The same divider the automatic compaction draws, marked manual.
            let topic_id = ports.topic_by_session_key(key).map(|t| t["id"].clone()).unwrap_or(Value::Null);
            let after = ports.load_local_messages(key).last().map(|m| m["id"].clone()).unwrap_or(Value::Null);
            let number = |n: f64| serde_json::from_str::<Value>(&js::number(n)).unwrap_or(Value::Null);
            let stored = ports.insert_compaction_marker(json!({
                "sessionKey": key, "topicId": topic_id, "afterMessageId": after,
                "marker": { "trigger": "manual", "preTokens": number(done.before), "postTokens": number(done.after) },
            }));
            let owner = ports.topic_by_session_key(key);
            ports.broadcast(super::object(vec![
                ("type", Some("stream:compaction".into())),
                ("sessionKey", Some(key.into())),
                ("topicId", owner.and_then(|t| t.get("id").cloned())),
                ("markerId", stored.get("id").cloned()),
                ("afterMessageId", stored.get("afterMessageId").cloned()),
                ("trigger", stored.get("trigger").cloned()),
                ("preTokens", stored.get("preTokens").filter(|v| !v.is_null()).cloned()),
                ("postTokens", stored.get("postTokens").filter(|v| !v.is_null()).cloned()),
                ("createdAt", stored.get("createdAt").cloned()),
            ]));
            Answer::ok(json!({ "ok": true, "command": "compact", "compacted": true, "before": number(done.before), "after": number(done.after) }))
        }
        "reasoning" => {
            let provider = ports.topic_by_session_key(key).and_then(|t| t["provider"].as_str().map(str::to_string));
            Answer::ok(json!({ "ok": true, "command": "reasoning", "message": ports.reasoning_message(provider.as_deref()) }))
        }
        "project" => project(ports, key, args),
        _ => Answer::error(400, &format!("Unknown command: {}", js_string(asked))),
    }
}

/// `/project create|open|info`. The answer is data; the client writes the sentence.
fn project(ports: &dyn CommandPorts, key: &str, args: &Value) -> Answer {
    let sub = if truthy(&args["sub"]) { args["sub"].as_str().unwrap_or("") } else { "info" };
    let raw = &args["value"];
    // `.trim` of something that is not a string throws in Bun.
    if truthy(raw) && !raw.is_string() {
        return Answer::error(500, "Command failed: (args?.value || \"\").trim is not a function");
    }
    let value = js_trim(raw.as_str().unwrap_or(""));
    let Some(topic) = ports.topic_by_session_key(key) else { return Answer::error(404, "No topic found for this session") };
    let topic_id = text_of(&topic, "id");
    if ports.is_global_orchestrator_topic(topic_id) {
        return Answer::coded(403, "the global coordinator has no project-control authority", COORDINATOR);
    }
    match sub {
        "create" => {
            if value.is_empty() {
                return Answer::coded(400, "/project create <name> requires a project name", "project_name_required");
            }
            let name = safe_name(value);
            if name.is_empty() {
                return Answer::coded(400, "Invalid project name (only letters, digits, _ and - allowed)", "project_name_invalid");
            }
            let dir = match ports.scaffold_project(&name) {
                Ok((dir, true)) => return Answer::coded(409, &format!("Project \"{name}\" already exists at {dir}"), "project_exists"),
                Ok((dir, false)) => dir,
                Err(error) => return Answer::error(500, &format!("Failed to create project: {error}")),
            };
            ports.bind_topic_to_project(topic_id, &dir, true, true);
            Answer::ok(json!({ "ok": true, "command": "project", "sub": "create", "code": "project_created", "name": name, "path": dir }))
        }
        "open" => {
            if value.is_empty() {
                return Answer::coded(400, "/project open <name-or-path> requires a target", "project_target_required");
            }
            let Some(dir) = ports.resolve_project_ref(value, true) else {
                return Answer::coded(404, &format!("Project not found: {value}"), "project_not_found");
            };
            ports.bind_topic_to_project(topic_id, &dir, true, true);
            Answer::ok(json!({ "ok": true, "command": "project", "sub": "open", "code": "project_opened", "path": dir }))
        }
        _ => {
            let all = ports.workspace_projects();
            let first: Vec<&String> = all.iter().take(20).collect();
            Answer::ok(json!({
                "ok": true, "command": "project", "sub": "info", "code": "project_info", "path": topic["projectPath"],
                "projects": first, "moreProjects": all.len().saturating_sub(20),
            }))
        }
    }
}

fn processes(ports: &dyn CommandPorts, query: &[(String, String)]) -> Answer {
    let topic_id = query.iter().find(|(k, _)| k == "topicId").map(|(_, v)| v.as_str()).unwrap_or("");
    if topic_id.is_empty() {
        return Answer::error(400, "topicId parameter required");
    }
    if ports.is_global_orchestrator_topic(topic_id) {
        return Answer::coded(403, "the global coordinator cannot enumerate generic processes", COORDINATOR);
    }
    // The chat's own commands first, then what its provider lists.
    let mut list = ports.topic_command_processes(topic_id);
    if let Ok(Some(result)) = ports.list_provider_sessions(topic_id) {
        let sessions = &result["result"]["sessions"];
        let sessions = if truthy(sessions) { sessions.clone() } else { json!([]) };
        list.extend(ports.subagent_processes(&sessions));
    }
    Answer::ok(Value::Array(list))
}

/// `body` is the raw request body.
pub fn commands(ports: &dyn CommandPorts, method: &str, path: &str, query: &[(String, String)], body: &[u8]) -> Option<Answer> {
    route(ports, method, path, query, body).unwrap_or_else(Some)
}

fn route(ports: &dyn CommandPorts, method: &str, path: &str, query: &[(String, String)], body: &[u8]) -> Result<Option<Answer>, Answer> {
    if method == "POST" && path == "/api/command" {
        return Ok(Some(command(ports, &super::read_json(body))));
    }
    if method == "GET" {
        if path == "/api/processes" {
            return Ok(Some(processes(ports, query)));
        }
        if path == "/api/live-work" {
            return Ok(Some(Answer::ok(ports.live_children())));
        }
        if let Some(id) = one_param(path, "/api/topics/:topicId/live-work")? {
            return Ok(Some(match ports.topic_by_id(&id) {
                Some(topic) => Answer::ok(ports.live_work(&topic)),
                None => Answer::error(404, "Topic not found"),
            }));
        }
        if let Some(id) = match_route(path, "/api/topics/:topicId/project-id")?.and_then(|p| p.into_iter().next()) {
            let project = if ports.is_global_orchestrator_topic(&id) { None } else { ports.project_id_for_topic(&id).filter(|p| !p.is_empty()) };
            return Ok(Some(match project {
                Some(project) => Answer::ok(json!({ "projectId": project })),
                None => Answer::error(400, "Topic has no project"),
            }));
        }
    }
    Ok(None)
}
