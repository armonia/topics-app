//! `server/routes/fork.ts`: `POST /api/topics/:id/fork` and the ephemeral side
//! question. Every refusal comes before the first write. With `tools` the branch
//! can also be made to be read (CHAT-FORK-07): `from`/`until` keep one period,
//! `textOnly` only what was said, `sentWith` included.

use serde_json::{json, Map, Value};
use topics_server_chat::external::fork_reading::{requested_reading, rows_to_read};
use topics_server_core::js;

use super::{js_trim, one_param, text_of, Answer};
use crate::ports::ForkPorts;

/// `LIMITED_CHAT_PROVIDER` (`lib/chat-tools.ts`).
const LIMITED_CHAT_PROVIDER: &str = "topics";

/// The sweep of side questions a crash left behind; run once when the slice starts.
pub fn boot_sweep(ports: &dyn ForkPorts) {
    match ports.cleanup_stale_side_questions() {
        Ok(0) => {}
        Ok(removed) => eprintln!("[fork] removed {removed} stale side question(s)"),
        Err(error) => eprintln!("[fork] startup side-question cleanup failed: {error}"),
    }
}

pub fn fork(ports: &dyn ForkPorts, method: &str, path: &str, body: &[u8]) -> Option<Answer> {
    route(ports, method, path, body).unwrap_or_else(Some)
}

fn route(ports: &dyn ForkPorts, method: &str, path: &str, raw: &[u8]) -> Result<Option<Answer>, Answer> {
    let asked = one_param(path, "/api/topics/:id/fork")?;
    let side = one_param(path, "/api/topics/:id/side-question")?;
    if let (Some(id), "DELETE") = (&side, method) {
        if !ports.is_side_question_topic_id(id) {
            return Ok(Some(Answer::error(400, "not an ephemeral side question")));
        }
        let Some(topic) = ports.topic_by_id(id) else { return Ok(Some(Answer::ok(json!({ "ok": true })))) };
        return Ok(Some(match ports.delete_side_question(&topic) {
            Ok(()) => Answer::ok(json!({ "ok": true })),
            Err(m) if m == "side question is still running" => Answer::error(409, &m),
            Err(m) if m == "not a Claude side question" => Answer::error(404, &m),
            Err(m) => {
                eprintln!("[fork] side-question cleanup for {} failed: {m}", text_of(&topic, "sessionKey"));
                Answer::error(500, "could not clean up the side question")
            }
        }));
    }
    let is_side = side.is_some();
    let Some(parent_id) = asked.or(side).filter(|_| method == "POST") else { return Ok(None) };
    if is_side {
        match ports.cleanup_stale_side_questions() {
            Ok(0) => {}
            Ok(removed) => eprintln!("[fork] removed {removed} stale side question(s)"),
            Err(error) => {
                eprintln!("[fork] side-question cleanup before create failed: {error}");
                return Ok(Some(Answer::error(500, "could not clean up stale side questions")));
            }
        }
    }
    Ok(Some(create(ports, &parent_id, is_side, raw)))
}

fn create(ports: &dyn ForkPorts, parent_id: &str, is_side: bool, raw: &[u8]) -> Answer {
    let Some(parent) = ports.topic_by_id(parent_id) else { return Answer::error(404, "topic not found") };
    let parent_key = text_of(&parent, "sessionKey");
    if ports.is_global_orchestrator_session(parent_key) {
        return Answer::coded(403, "the global coordinator cannot be forked", "orchestrator_topic_invariant");
    }
    if !is_side && ports.is_streaming(parent_key) {
        return Answer::coded(409, "wait for the turn to end before forking", "turn_in_progress");
    }
    // A branch of a limited chat would be a way out of its list.
    if ports.has_limited_tools(parent_key) {
        return Answer::coded(409, "a chat with a limited list of tools cannot be forked", "limited_fork");
    }
    let unsupported = |message: &str| Answer::coded(409, message, "fork_unsupported");
    // The resolved provider, not the column.
    let provider = match ports.resolve_fork_provider(&parent) {
        Ok(provider) => provider,
        Err(error) => return unsupported(&error),
    };
    let runtime = ports.fork_mode_for(&provider);
    if is_side && runtime.as_deref() != Some("claude-cli") {
        return unsupported("side questions require Claude Code session forking");
    }
    let Some(runtime) = runtime else {
        return unsupported(&format!("{provider} keeps its conversation outside Topics: this chat cannot be forked"));
    };
    let thread = ports.load_active_thread(parent_key);
    let Some(point) = ports.fork_point_index(&thread).filter(|p| *p < thread.len()) else {
        return Answer::coded(400, "there is no finished answer to fork from", "nothing_to_fork");
    };
    let through = thread.get(..=point).unwrap_or_default();

    let body = super::read_json(raw);
    let empty = || Answer::error(400, "tools must be a non-empty array of tool names");
    let tools = match ports.requested_chat_tools(&body["tools"]) {
        Ok(tools) => tools,
        Err(()) => return empty(),
    };
    if tools.as_ref().is_some_and(Vec::is_empty) {
        return empty();
    }
    // Only the native engine takes a list per chat.
    if tools.is_some() && provider != LIMITED_CHAT_PROVIDER {
        return unsupported(&format!("{provider} cannot limit the tools of one chat"));
    }
    let read = match requested_reading(&body, tools.is_some()) {
        Ok(ask) => ask.map(|ask| rows_to_read(through, &ask, |with_tools| ports.history_room(parent["model"].as_str(), with_tools))),
        Err((message, code)) => return Answer::coded(400, message, code),
    };
    if read.as_ref().is_some_and(|r| r.rows.is_empty()) {
        return Answer::coded(400, "no message of a person in that period", "empty_period");
    }
    let parent_name = text_of(&parent, "name");
    let name = js_trim(text_of(&body, "name"));
    let name = if name.is_empty() { format!("{parent_name} (ramo)") } else { name.to_string() };

    // A CLI runtime forks the parent's own session, unless its memory would not match the copy.
    let (mut parent_ref, mut parent_at, mut branch_ref) = (Value::Null, Value::Null, Value::Null);
    if runtime != "db-history" {
        let at_text = is_side.then(|| through.last().map(|m| text_of(m, "content"))).flatten();
        let from = ports.fork_point(parent_key, at_text);
        let fork_thread = if is_side { through } else { thread.as_slice() };
        let blocker = match &from {
            None => Some("no-parent-session".to_string()),
            Some(from) => {
                let last = (runtime == "claude-cli").then(|| json!({ "uuid": from["at"], "text": if from["text"].is_null() { "".into() } else { from["text"].clone() } }));
                let fork_at = if is_side { fork_thread.len().saturating_sub(1) } else { point };
                ports.cli_fork_blocker(fork_thread, fork_at, last.as_ref())
            }
        };
        if is_side && (from.is_none() || blocker.is_some()) {
            let reason = blocker.unwrap_or_else(|| "no-parent-session".into());
            return Answer::status(
                409,
                json!({ "error": format!("cannot fork the current answer into a side question ({reason})"), "code": "side_question_fork_unavailable", "reason": reason }),
            );
        }
        match (&from, &blocker) {
            (Some(from), None) => {
                parent_ref = from["ref"].clone();
                parent_at = from["at"].clone();
                if runtime == "claude-cli" {
                    branch_ref = super::new_uuid().into();
                }
            }
            _ => eprintln!("[fork] {parent_key}: the branch starts from the copied history ({})", blocker.as_deref().unwrap_or("")),
        }
    }

    let uuid = super::new_uuid();
    let id = if is_side { ports.side_question_topic_id(&uuid) } else { uuid.clone() };
    let session_key = format!("topic:{}", uuid.get(..8).unwrap_or(""));
    let now = js::iso_time(js::now_ms());
    let copy = if is_side { Vec::new() } else { ports.copy_thread_for_fork(read.as_ref().map_or(through, |r| &r.rows)) };
    // Inherited: how the chat works. Not inherited: what the page remembers.
    let mut topic = Map::new();
    let mut put = |key: &str, value: Option<Value>| {
        if let Some(value) = value {
            topic.insert(key.into(), value);
        }
    };
    let inherited = |key: &str| parent.get(key).cloned();
    let or_null = |key: &str| Some(parent.get(key).cloned().unwrap_or(Value::Null));
    let or_empty = |key: &str, empty: Value| Some(parent.get(key).filter(|v| !v.is_null()).cloned().unwrap_or(empty));
    put("id", Some(id.clone().into()));
    put("name", Some(name.clone().into()));
    put("slug", Some(ports.slugify(&name).into()));
    put("parentId", Some(Value::Null));
    put("links", Some(json!([])));
    put("sessionKey", Some(session_key.clone().into()));
    put("color", inherited("color"));
    put("icon", inherited("icon"));
    put("createdAt", Some(now.clone().into()));
    put("updatedAt", Some(now.clone().into()));
    put("archived", Some(false.into()));
    put("systemPrompt", or_empty("systemPrompt", "".into()));
    put("contextFiles", or_empty("contextFiles", json!([])));
    put("pinnedMessages", Some(json!([])));
    put("disabledContextSources", inherited("disabledContextSources"));
    put("sortOrder", Some(ports.count_topic_rows().into()));
    put(
        "provider",
        if is_side {
            Some(provider.clone().into())
        } else if tools.is_some() {
            Some(LIMITED_CHAT_PROVIDER.into())
        } else {
            or_null("provider")
        },
    );
    put("model", or_null("model"));
    put("effort", or_null("effort"));
    put("autonomyLevel", inherited("autonomyLevel"));
    // Absent follows the default, as `null` does.
    put("permissionPolicy", or_null("permissionPolicy"));
    put("fastMode", inherited("fastMode"));
    put("topicsRouting", or_null("topicsRouting"));
    put("projectPath", inherited("projectPath"));
    put("standalone", inherited("standalone"));
    put("worktreeId", or_null("worktreeId"));

    let fork_point = if is_side { through.last() } else { copy.last() }.map(|m| m["id"].clone()).unwrap_or(Value::Null);
    let session = if branch_ref.is_null() { Value::Null } else { json!({ "sessionKey": session_key, "claudeSessionId": branch_ref, "createdAt": now }) };
    let mut plan = json!({
        "topic": topic,
        "messages": copy,
        "fork": {
            "sessionKey": session_key, "parentTopicId": parent["id"], "parentName": parent["name"], "forkPointMessageId": fork_point,
            "runtime": runtime, "parentRef": parent_ref, "parentAt": parent_at, "branchRef": branch_ref, "createdAt": now,
        },
        "tools": tools,
        "claudeSession": session,
    });
    // Only when a part of the asked history did not fit the model.
    if let Some(from) = read.and_then(|r| r.cut_at) {
        plan["fork"]["historyFrom"] = from.into();
    }
    ports.write_fork(&plan);
    let branch = ports.topic_by_id(&id).unwrap_or(Value::Null);
    if !is_side {
        ports.broadcast(json!({ "type": "topic:created", "topic": branch }));
    }
    Answer::status(201, branch)
}
