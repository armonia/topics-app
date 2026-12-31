//! `server/routes/topics.ts`: the routes written in the router itself.

use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use topics_server_core::js::iso_time;

use super::list::{archived_wanted, get_topics};
use super::update::{self, clean_initial_message, is_effort_tier};
use super::{js, projects, project_archive, ui_state, Answer, Body, Request};
use crate::intake::{mark_held_row, HELD_ROWS_SQL};
use crate::ports::{AdoptedSession, DiffTarget, TopicChangeInputs, TopicsPorts};

const LIMITED_CHAT_PROVIDER: &str = "topics";
const ARCHIVED_WORKTREE_ERROR_CODE: &str = "archived_worktree_unavailable";

/// The dev server address a piece of assistant text mentions, when the browser
/// pane should follow it. `app_port` is the server's own.
pub fn detect_localhost_auto_nav(content: &str, app_port: u32) -> Option<String> {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let (at, port) = content.match_indices("localhost:").find_map(|(at, found)| {
        let digits: String = content[at + found.len()..].chars().take_while(char::is_ascii_digit).collect();
        let boundary = !content[at + found.len() + digits.len()..].chars().next().is_some_and(word);
        ((4..=5).contains(&digits.len()) && boundary).then(|| (at, digits))
    })?;
    let number: u32 = port.parse().ok()?;
    if number == app_port || !(3000..=65535).contains(&number) {
        return None;
    }
    let scheme = ["https://", "http://"].into_iter().find(|s| content[..at].ends_with(s));
    Some(match scheme {
        Some(scheme) => format!("{scheme}localhost:{port}"),
        None => format!("http://localhost:{port}"),
    })
}

/// `parseInt(text)`; `None` is `NaN`.
fn parse_int(text: &str) -> Option<i64> {
    let text = js::trim(text);
    let (sign, rest) = match text.as_bytes().first() {
        Some(b'-') => (-1, &text[1..]),
        Some(b'+') => (1, &text[1..]),
        _ => (1, text),
    };
    let digits: String = rest.chars().take_while(char::is_ascii_digit).take(15).collect();
    digits.parse::<i64>().ok().map(|n| n * sign)
}

pub fn get_streaming(ports: &dyn TopicsPorts, db: &Connection) -> Answer {
    let mut sessions = Vec::new();
    for key in ports.active_stream_keys() {
        let Some(topic) = ports.topic_by_session_key(&key) else { continue };
        let Some(session) = js::text(&topic, "sessionKey").filter(|s| !s.is_empty()) else { continue };
        // Three sources, the most precise first: the engine, a held question
        // or permission, the latest row (the only one that survives a restart).
        let now = ports.now_ms();
        let awaiting = ports
            .pending_input_since(&topic)
            .or_else(|| ports.human_hold_age_ms(session).map(|age| now - age))
            .or_else(|| {
                let (tool_calls, blocks) = ports.latest_row_body(db, session)?;
                ports.waiting_ask_started_at(tool_calls, blocks, now)
            });
        let mut row = json!({ "topicId": topic["id"], "sessionKey": session, "state": if awaiting.is_some() { "waiting" } else { "streaming" } });
        if let Some(since) = awaiting {
            js::set(&mut row, "awaitingSince", Some(json!(since)));
        }
        sessions.push(row);
    }
    let sessions = ports.with_background_work(sessions);
    Answer::ok(json!({ "sessions": sessions, "services": ports.command_services() }))
}

fn slash_command_root(ports: &dyn TopicsPorts, req: &Request) -> String {
    req.param("topicId")
        .filter(|id| !id.is_empty())
        .and_then(|id| ports.topic_by_id(id))
        .and_then(|t| t["projectPath"].as_str().filter(|p| !p.is_empty()).map(str::to_string))
        .unwrap_or_else(|| ports.server_cwd())
}

fn slash_command_source(ports: &dyn TopicsPorts, req: &Request, encoded: &str) -> Answer {
    let Some(name) = js::decode_component(encoded) else { return Answer::error(500, "URI malformed") };
    if !ports.is_valid_slash_command_name(&name) {
        return Answer::error(400, "nome non valido");
    }
    match ports.slash_command_source(&name, &slash_command_root(ports, req)) {
        Some(source) => Answer::ok(source),
        None => Answer::error(404, "comando non trovato"),
    }
}

fn slash_commands(ports: &dyn TopicsPorts, req: &Request) -> Answer {
    let topic = req.param("topicId").filter(|id| !id.is_empty()).and_then(|id| ports.topic_by_id(id));
    let provider = match &topic {
        Some(topic) => ports.declared_provider_name(topic["provider"].as_str(), true),
        None => req.param("provider").filter(|p| !p.is_empty()).and_then(|p| ports.declared_provider_name(Some(p), false)),
    };
    let text = |key: &str| topic.as_ref().and_then(|t| t[key].as_str());
    Answer::ok(ports.slash_menu_entries(provider.as_deref(), text("sessionKey"), text("projectPath"), &slash_command_root(ports, req)))
}

fn resumable_sessions(ports: &dyn TopicsPorts, db: &Connection, req: &Request, id: &str) -> rusqlite::Result<Answer> {
    let Some(topic) = ports.topic_by_id(id) else { return Ok(Answer::coded(404, "topic not found", "not_found")) };
    let Some(project) = topic["projectPath"].as_str().filter(|p| !p.is_empty()) else {
        return Ok(Answer::coded(404, "this chat has no project", "no_project"));
    };
    let mut statement = db.prepare("SELECT claude_session_id FROM claude_code_sessions WHERE claude_session_id IS NOT NULL")?;
    let owned: HashSet<String> = statement.query_map([], |r| r.get::<_, String>(0))?.filter_map(Result::ok).collect();
    Ok(Answer::ok(ports.resumable_claude_sessions(project, &owned, req.param("before"))))
}

pub fn create_topic(ports: &dyn TopicsPorts, req: &Request) -> Answer {
    let body = req.json();
    let Some(name) = body["name"].as_str().filter(|n| !n.is_empty()) else { return Answer::error(400, "name (string) required") };
    let count = ports.count_topics();
    let id = ports.new_uuid();
    let or = |key: &str, fallback: Value| if js::truthy(&body[key]) { body[key].clone() } else { fallback };
    let now = iso_time(ports.now_ms());
    let mut topic = json!({
        "id": id, "name": name, "slug": ports.slugify(name), "parentId": or("parentId", Value::Null), "links": [],
        "sessionKey": "", "color": or("color", json!("#5865f2")), "icon": or("icon", json!("MessageSquare")),
        "createdAt": now, "updatedAt": now,
        "archived": false, "systemPrompt": or("systemPrompt", json!("")),
        "contextFiles": [], "pinnedMessages": [],
        "sortOrder": count,
        "provider": or("provider", Value::Null),
    });
    if name == "New Chat" || body["nameSource"] == "auto" {
        js::set(&mut topic, "nameSource", Some(json!("auto")));
    }
    if let Some(model) = body["model"].as_str().filter(|m| !m.is_empty()) {
        js::set(&mut topic, "model", Some(json!(model)));
    }
    let effort = &body["effort"];
    if !effort.is_null() && effort != "" && effort != "default" {
        let tier = js::trim(&js::to_string(effort)).to_lowercase();
        if !is_effort_tier(&tier) {
            return Answer::error(400, "invalid effort tier");
        }
        js::set(&mut topic, "effort", Some(json!(tier)));
    }
    if js::truthy(&body["projectPath"]) {
        let path = js::to_string(&body["projectPath"]);
        if ports.client_project_path_refused(req, &path) {
            return Answer::error(400, ports.client_project_path_error());
        }
        js::set(&mut topic, "projectPath", Some(json!(ports.canonical_project_path(&path))));
    }
    // The default session profile: what the request did not name comes from
    // the project's override, then the global one.
    let born = ports.apply_session_defaults(
        json!({ "provider": topic["provider"], "model": topic["model"], "effort": topic["effort"], "fast": body["fastMode"].as_bool() }),
        topic["projectPath"].as_str(),
    );
    js::set(&mut topic, "provider", Some(born["provider"].clone()));
    for key in ["model", "effort"] {
        if js::truthy(&born[key]) {
            js::set(&mut topic, key, Some(born[key].clone()));
        }
    }
    if js::truthy(&born["fast"]) {
        js::set(&mut topic, "fastMode", Some(Value::Bool(true)));
    }
    let tools = match ports.requested_chat_tools(body.get("tools")) {
        Ok(tools) => tools,
        Err(()) => return Answer::error(400, "tools must be an array of tool names"),
    };
    if let Some(tools) = &tools {
        let engine = match ports.provider_name(&topic) {
            Ok(engine) => engine,
            Err(why) => return Answer::coded(409, &why, "fork_unsupported"),
        };
        if engine != LIMITED_CHAT_PROVIDER {
            return Answer::coded(409, &format!("{engine} cannot limit the tools of one chat"), "fork_unsupported");
        }
        js::set(&mut topic, "provider", Some(json!(LIMITED_CHAT_PROVIDER)));
        js::set(&mut topic, "tools", Some(json!(tools)));
    }
    if !body["worktreeId"].is_null() {
        if ports.worktree(&js::to_string(&body["worktreeId"])).is_none() {
            return Answer::error(400, "worktreeId not found");
        }
        js::set(&mut topic, "worktreeId", Some(body["worktreeId"].clone()));
    }
    let mut initial = None;
    if !body["initialMessage"].is_null() {
        let cleaned = clean_initial_message(&body["initialMessage"]);
        if js::utf16_len(&cleaned) > 8000 {
            return Answer::error(400, "initialMessage too long (max 8000)");
        }
        if !cleaned.is_empty() {
            initial = Some(cleaned);
        }
    }
    if js::truthy(&topic["projectPath"]) && (initial.is_some() || body["listed"] == Value::Bool(true)) {
        js::set(&mut topic, "listed", Some(Value::Bool(true)));
    }
    let session_key = format!("topic:{}", js::utf16_slice(&id, 8));
    js::set(&mut topic, "sessionKey", Some(json!(session_key)));
    ports.create_topic(&topic, tools.as_deref());
    ports.broadcast(json!({ "type": "topic:created", "topic": topic }));
    if let Some(content) = initial {
        ports.send_initial_message(&session_key, &content);
    }
    Answer::status(201, topic)
}

/// Claude session ids are UUID-shaped, and the transcript is named after them:
/// the charset also stops path traversal.
pub fn is_session_id(id: &str) -> bool {
    id.len() <= 128
        && id.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn find_transcript(ports: &dyn TopicsPorts, session_id: &str, hinted: Option<&str>) -> Option<std::path::PathBuf> {
    let store = ports.home_dir().join(".claude").join("projects");
    let file = format!("{session_id}.jsonl");
    if let Some(hinted) = hinted {
        let path = ports.resolve_path(hinted);
        let under_store = path.parent().and_then(|p| p.parent()) == Some(store.as_path());
        if under_store && path.file_name().is_some_and(|n| n == file.as_str()) && path.exists() {
            return Some(path);
        }
    }
    std::fs::read_dir(&store).ok()?.filter_map(Result::ok).map(|d| d.path().join(&file)).find(|c| c.exists())
}

pub fn adopt_claude(ports: &dyn TopicsPorts, db: &Connection, req: &Request) -> Answer {
    match adopt(ports, db, req) {
        Ok(answer) => answer,
        Err(why) => Answer::error(500, &format!("adopt failed: {why}")),
    }
}

fn adopt(ports: &dyn TopicsPorts, db: &Connection, req: &Request) -> Result<Answer, String> {
    let sql = |e: rusqlite::Error| e.to_string();
    let body = req.json();
    let session_id = if js::truthy(&body["sessionId"]) { js::trim(&js::to_string(&body["sessionId"])).to_string() } else { String::new() };
    if !is_session_id(&session_id) {
        return Ok(Answer::error(400, "invalid sessionId"));
    }
    // Already bound to a topic: idempotent.
    let bound: Option<String> = db
        .query_row("SELECT session_key FROM claude_code_sessions WHERE claude_session_id = ?", [&session_id], |r| r.get(0))
        .optional()
        .map_err(sql)?
        .filter(|k: &String| !k.is_empty());
    if let Some(topic) = bound.as_deref().and_then(|k| ports.topic_by_session_key(k)) {
        if let Some(project) = topic["projectPath"].as_str().filter(|p| !p.is_empty()) {
            projects::bind_topic_to_project(ports, &js::to_string(&topic["id"]), project, true, false);
        }
        return Ok(Answer::ok(topic));
    }
    let Some(transcript) = find_transcript(ports, &session_id, body["transcriptPath"].as_str()) else {
        return Ok(Answer::error(404, "session transcript not found"));
    };
    let text = String::from_utf8_lossy(&std::fs::read(&transcript).map_err(|e| e.to_string())?).into_owned();
    let facts = ports.parse_transcript_facts(&text);
    let Some(cwd) = facts.cwd.filter(|c| !c.is_empty()) else { return Ok(Answer::error(400, "could not resolve session cwd")) };
    let messages = ports.parse_transcript_messages(&text);
    // Everything up to the last complete line has just been imported.
    let import_offset = text.rfind('\n').map_or(0, |at| at + 1) as i64;
    let transcript = transcript.to_string_lossy().into_owned();
    let binding = |key: &str, now: &str| AdoptedSession {
        session_key: key.to_string(),
        claude_session_id: session_id.clone(),
        now: now.to_string(),
        jsonl_path: transcript.clone(),
        import_offset,
    };

    // Into a chat that already has the conversation.
    if let Some(target_id) = body["topicId"].as_str().filter(|t| !t.is_empty()) {
        let target = ports.topic_by_id(target_id).filter(|t| js::truthy(&t["sessionKey"]));
        let Some(mut target) = target else { return Ok(Answer::error(404, "topic not found")) };
        let key = js::to_string(&target["sessionKey"]);
        if bound.as_ref().is_some_and(|b| *b != key) {
            return Ok(Answer::error(409, &format!("session {session_id} belongs to another chat")));
        }
        let own: Option<String> = db
            .query_row("SELECT claude_session_id FROM claude_code_sessions WHERE session_key = ?", [&key], |r| r.get(0))
            .optional()
            .map_err(sql)?
            .flatten();
        if let Some(own) = own.filter(|o| !o.is_empty() && *o != session_id) {
            return Ok(Answer::error(409, &format!("the chat already runs session {own}")));
        }
        ports.bind_claude_session(&binding(&key, &iso_time(ports.now_ms())));
        js::set(&mut target, "rebound", Some(Value::Bool(true)));
        return Ok(Answer::ok(target));
    }

    // A session in a linked worktree belongs to the repository.
    let checkout = ports.resolve_adopted_checkout(&cwd);
    let resolve = |dir: &str| projects::resolve_project_ref(ports, db, dir, true).map_err(sql);
    let mut project = resolve(&checkout.project_dir)?;
    let mut worktree_id = None;
    let mut worktree_path = None;
    if let (Some(dir), Some(folder)) = (project.clone(), checkout.worktree_dir.as_deref()) {
        let register = |dir: &str| projects::register_adopted_worktree(ports, dir, folder, checkout.worktree_name.as_deref(), facts.branch.as_deref());
        match register(&dir) {
            Ok(id) => {
                worktree_id = Some(id);
                worktree_path = Some(folder.to_string());
            }
            Err(_) => {
                // A worktree is never a project: when the repository is found
                // and a row can run the chat there, it belongs to the repository.
                let owner = ports.canonical_project_of(folder);
                let row = owner.as_ref().and_then(|_| ports.worktree_by_abs_path(folder));
                let owned_row = owner.as_ref().zip(row.as_ref()).filter(|(o, r)| r["projectId"].as_str() == Some(o.id.as_str()));
                let again = match (&owner, &owned_row) {
                    (Some(owner), None) => register(&owner.path).ok(),
                    _ => None,
                };
                if let Some((owner, row)) = owned_row {
                    project = Some(owner.path.clone());
                    worktree_id = Some(js::to_string(&row["id"]));
                    worktree_path = Some(folder.to_string());
                } else if let (Some(owner), Some(again)) = (&owner, again) {
                    project = Some(owner.path.clone());
                    worktree_id = Some(again);
                    worktree_path = Some(folder.to_string());
                } else {
                    project = resolve(folder)?;
                }
            }
        }
    }
    let id = ports.new_uuid();
    let session_key = format!("topic:{}", js::utf16_slice(&id, 8));
    let base = cwd.trim_end_matches('/').rsplit('/').next().filter(|b| !b.is_empty()).unwrap_or("sessione");
    let given = if js::truthy(&body["name"]) { js::trim(&js::to_string(&body["name"])).to_string() } else { String::new() };
    let name = if given.is_empty() { format!("{base} (ripresa)") } else { given };
    let now = iso_time(ports.now_ms());
    let or = |key: &str, fallback: &str| if js::truthy(&body[key]) { body[key].clone() } else { json!(fallback) };
    let mut topic = json!({
        "id": id, "name": name, "slug": ports.slugify(&name), "parentId": null, "links": [],
        "sessionKey": session_key,
        "color": or("color", "#5865f2"), "icon": or("icon", "TerminalSquare"),
        "createdAt": now, "updatedAt": now,
        "archived": false, "systemPrompt": "",
        "contextFiles": [], "pinnedMessages": [],
        "sortOrder": ports.count_topics(),
        "provider": "claude-code",
        // The same conversation, not a copy: an adopted session runs direct.
        "topicsRouting": false,
    });
    if let Some(project) = &project {
        js::set(&mut topic, "projectPath", Some(json!(project)));
    }
    if let Some(worktree) = &worktree_id {
        js::set(&mut topic, "worktreeId", Some(json!(worktree)));
    }
    if let Some(level) = ports.autonomy_for_permission_mode(facts.permission_mode.as_deref()) {
        js::set(&mut topic, "autonomyLevel", Some(json!(level)));
    }
    let model = body["model"].as_str().map(js::trim).filter(|m| !m.is_empty()).map(str::to_string).or_else(|| projects::last_transcript_model(&text));
    if let Some(model) = model {
        js::set(&mut topic, "model", Some(json!(model)));
    }
    let effort = body["effort"].as_str().map(|e| js::trim(e).to_lowercase()).unwrap_or_default();
    if is_effort_tier(&effort) {
        js::set(&mut topic, "effort", Some(json!(effort)));
    }
    let imported = messages.len();
    ports.create_adopted_topic(&topic, &binding(&session_key, &now), &messages)?;
    ports.broadcast(json!({ "type": "topic:created", "topic": topic }));
    if let Some(project) = &project {
        projects::bind_topic_to_project(ports, &id, project, true, false);
    }
    js::set(&mut topic, "importedMessages", Some(json!(imported)));
    js::set(&mut topic, "worktreePath", Some(json!(worktree_path)));
    Ok(Answer::status(201, topic))
}

pub fn bulk_archive(ports: &dyn TopicsPorts, req: &Request) -> Answer {
    let body = req.json();
    let (Some(path), Some(archived)) = (body["projectPath"].as_str().filter(|p| !p.is_empty()), body["archived"].as_bool()) else {
        return Answer::error(400, "projectPath and archived (boolean) required");
    };
    // «Restore project» reopens what «Archive project» closed, never the chats
    // that were archived before it: the note says which ones those are.
    let notes = if archived { Ok(Vec::new()) } else { project_archive::project_archive_notes(ports, path) };
    let notes = match notes {
        Ok(notes) => notes,
        Err(error) => return Answer::error(500, &error),
    };
    let noted = (!archived && body["restoreGesture"].as_bool() == Some(true)).then(|| {
        let mut ids: Vec<String> = notes.iter().flat_map(|n| n["topicIds"].as_array().into_iter().flatten()).map(js::to_string).collect();
        let mut seen = std::collections::HashSet::new();
        ids.retain(|id| seen.insert(id.clone()));
        ids
    });
    // A project with no chats answers 200 with nothing done, so it can be archived.
    let by_note = noted.is_some();
    let ids = noted.unwrap_or_else(|| ports.topic_ids_in_project(path));
    let now = iso_time(ports.now_ms());
    let (mut updated, mut in_project, mut closing) = (Vec::new(), Vec::new(), Vec::new());
    for id in ids {
        let Some(mut topic) = ports.topic_by_id(&id) else { continue };
        // Bulk archive is not a path around the coordinator invariant.
        if ports.is_global_orchestrator_topic(&js::to_string(&topic["id"])) || (!by_note && topic["projectPath"].as_str() != Some(path)) {
            continue;
        }
        let id = js::to_string(&topic["id"]);
        in_project.push(id.clone());
        // Archiving sweeps the already archived too (a process or a tab may
        // still hang on one), and dates only what it closes.
        let was = js::truthy(&topic["archived"]);
        if !archived && !was {
            continue;
        }
        if was != archived {
            js::set(&mut topic, "updatedAt", Some(json!(now)));
            if archived {
                closing.push(id);
            }
        }
        js::set(&mut topic, "archived", Some(Value::Bool(archived)));
        updated.push(topic);
    }
    let unpin = (archived && body["unpinContents"].as_bool() == Some(true)).then(|| project_archive::UnpinContents {
        topic_ids: in_project.clone(),
        pane_ids: body["unpinPaneIds"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|id| id.starts_with("browser:")).map(str::to_string).collect(),
    });
    if !archived {
        let checkout = |topic: &Value| {
            let id = topic["worktreeId"].as_str().filter(|w| !w.is_empty())?;
            ports.worktree(id).is_some_and(|w| js::truthy(&w["archivedCheckoutRef"])).then(|| id.to_string())
        };
        for topic in &updated {
            if let Some(worktree) = checkout(topic) {
                if let Err(details) = ports.restore_archived_worktree(&worktree) {
                    return Answer::status(409, json!({ "error": "Could not restore a chat worktree.", "details": details, "code": ARCHIVED_WORKTREE_ERROR_CODE }));
                }
            }
        }
        if updated.iter().any(|t| checkout(t).is_some()) {
            return Answer::coded(409, "Worktree cleanup is in progress. Try reopening the chats again.", ARCHIVED_WORKTREE_ERROR_CODE);
        }
    }
    let unread: Vec<String> = if archived { updated.iter().map(|t| js::to_string(&t["id"])).collect() } else { Vec::new() };
    ports.save_topics_and_unread(&updated, &unread, &now);
    let mut failures = Vec::new();
    // Before the purge, which already takes tabs and windows away.
    if archived {
        let gesture = project_archive::Closing {
            topic_ids: &closing,
            window_ids: &in_project,
            root: body["root"].as_str(),
            remember: body.get("remember"),
            unpin: unpin.as_ref(),
        };
        if let Err(error) = project_archive::note_project_archive(ports, path, &gesture) {
            return Answer::error(500, &error);
        }
    }
    for topic in &updated {
        let id = js::to_string(&topic["id"]);
        ports.broadcast(json!({ "type": "topic:archived", "topic": topic }));
        if archived {
            // The first retirement row wins (RETIRE-01): this road's reason goes in before the steps.
            ports.record_retirement(&id, &now, "bulk-archive");
            // The same steps as a single archive. The flag and the unread are already written
            // above, so it repeats neither write nor frame.
            if let Some(error) = update::archive_with_checkpoints(ports, topic).purge_error.filter(|e| !e.is_empty()) {
                failures.push(json!({ "topicId": id, "error": error }));
            }
        } else {
            ui_state::restore_topic_in_ui_state(ports, &id);
            ports.clear_retirement(&id);
            ports.set_topic_closed(&id, false);
        }
    }
    // The project's own tabs and pin, after the chats' purge (PROJECT-16).
    let project = if archived {
        project_archive::clear_project_from_ui_state(ports, path, unpin.as_ref())
    } else {
        project_archive::restore_project_archive(ports, &notes)
    };
    if let Err(error) = project {
        failures.push(json!({ "topicId": path, "error": error }));
    }
    let count = updated.len();
    if !failures.is_empty() {
        return Answer::status(500, json!({
            "ok": false, "count": count, "topics": updated,
            "error": "some ui_state purges failed. Stale topic ids may resurrect on client reload.",
            "purgeFailures": failures,
        }));
    }
    let mut answer = json!({ "ok": true, "count": count, "topics": updated });
    if let Some(remember) = notes.iter().find(|n| n["path"].as_str() == Some(path)).and_then(|n| n.get("remember")) {
        answer["remember"] = remember.clone();
    }
    Answer::ok(answer)
}

fn links(topic: &Value) -> Vec<Value> {
    topic["links"].as_array().cloned().unwrap_or_default()
}

fn link(ports: &dyn TopicsPorts, req: &Request, id: &str) -> Answer {
    let body = req.json();
    if !js::truthy(&body["targetId"]) {
        return Answer::error(400, "targetId required");
    }
    let target_id = body["targetId"].clone();
    let (Some(mut topic), Some(mut target)) = (ports.topic_by_id(id), ports.topic_by_id(&js::to_string(&target_id))) else {
        return Answer::error(404, "not found");
    };
    let now = json!(iso_time(ports.now_ms()));
    for (side, other) in [(&mut topic, target_id), (&mut target, json!(id))] {
        let mut list = links(side);
        if !list.contains(&other) {
            list.push(other);
        }
        js::set(side, "links", Some(Value::Array(list)));
        js::set(side, "updatedAt", Some(now.clone()));
    }
    ports.save_topics(&[topic, target]);
    Answer::ok(json!({ "ok": true }))
}

fn unlink(ports: &dyn TopicsPorts, id: &str, target_id: &str) -> Answer {
    let topic = ports.topic_by_id(id);
    let target = ports.topic_by_id(target_id);
    let Some(topic) = topic else { return Answer::error(404, "not found") };
    let now = json!(iso_time(ports.now_ms()));
    let without = |mut side: Value, other: &str| {
        let list: Vec<Value> = links(&side).into_iter().filter(|l| l != other).collect();
        js::set(&mut side, "links", Some(Value::Array(list)));
        js::set(&mut side, "updatedAt", Some(now.clone()));
        side
    };
    let mut both = vec![without(topic, target_id)];
    both.extend(target.map(|t| without(t, id)));
    ports.save_topics(&both);
    Answer::ok(json!({ "ok": true }))
}

fn reorder(ports: &dyn TopicsPorts, req: &Request) -> Answer {
    let body = req.json();
    let Some(order) = body["order"].as_array() else { return Answer::error(400, "order array required") };
    ports.reorder_topics(order, &iso_time(ports.now_ms()));
    ports.broadcast(json!({ "type": "topics:reordered", "order": order }));
    Answer::ok(json!({ "ok": true }))
}

fn move_to_project(ports: &dyn TopicsPorts, db: &Connection, req: &Request, session_key: &str) -> rusqlite::Result<Answer> {
    let Some(key) = js::decode_component(session_key) else { return Ok(Answer::error(500, "URI malformed")) };
    if ports.is_global_orchestrator_session(&key) {
        return Ok(Answer::coded(403, "the global coordinator cannot be moved into a project", "orchestrator_topic_invariant"));
    }
    let body = req.json();
    let raw = body["projectPath"].as_str().unwrap_or_default();
    if raw.is_empty() { return Ok(Answer::error(400, "projectPath (string) is required")) }
    let Some(dir) = projects::resolve_project_ref(ports, db, raw, true)? else { return Ok(Answer::error(404, "project path does not exist")) };
    if ports.client_project_path_refused(req, &dir) { return Ok(Answer::error(400, ports.client_project_path_error())) }
    let Some(terminal) = ports.terminal_session(&key) else {
        return Ok(Answer::coded(
            400,
            "move-to-project supports terminal tabs only. For a chat topic use open_project (POST /api/sessions/:sessionKey/open-project with {ref}); a folder Topics does not know yet is registered first with POST /api/projects {name, path}.",
            "not_a_terminal_tab",
        ));
    };
    let (pane, membership) = ports.move_terminal_pane_to_project(&terminal, &dir);
    ports.broadcast(json!({ "type": "open-project", "projectPath": dir }));
    Ok(Answer::ok(json!({ "ok": true, "paneId": pane, "projectPath": dir, "membershipKey": membership })))
}

fn system_message(ports: &dyn TopicsPorts, req: &Request, id: &str) -> Answer {
    let body = req.json();
    let Some(content) = body["content"].as_str().filter(|c| !c.is_empty()) else { return Answer::error(400, "content (string) required") };
    let Some(topic) = ports.topic_by_id(id) else { return Answer::error(404, "Topic not found") };
    let session = js::text(&topic, "sessionKey").unwrap_or_default();
    let stored = ports.append_local_message(session, "assistant", content);
    ports.broadcast(json!({
        "type": "message", "sessionKey": session,
        "message": { "id": stored["id"], "role": "assistant", "content": content, "timestamp": stored["timestamp"] },
    }));
    ports.broadcast(json!({
        "type": "message:new", "topicId": id, "sessionKey": session, "role": "assistant",
        "messageId": stored["id"], "content": content, "preview": js::utf16_slice(content, 100),
    }));
    ports.update_unread_count(id);
    Answer::ok(json!({ "ok": true, "message": stored }))
}

/// `lib/topic-id-ref.ts`: the full ids a reference stands for. 8 hex characters
/// name the chats that start with them; anything else stands for itself.
fn topic_ids_for_ref(db: &Connection, reference: &str) -> rusqlite::Result<Vec<String>> {
    let itself = vec![reference.to_owned()];
    if reference.len() != 8 || !reference.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(itself);
    }
    let ids = db
        .prepare("SELECT id FROM topics WHERE id = ?1 OR id LIKE ?1 || '%' ORDER BY created_at DESC, id")?
        .query_map([reference], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(if ids.is_empty() || ids.iter().any(|id| id == reference) { itself } else { ids })
}

fn messages(ports: &dyn TopicsPorts, db: &Connection, req: &Request, reference: &str) -> rusqlite::Result<Answer> {
    // The 8-character short id works too, as for a card (`read_chat_messages`).
    let ids = topic_ids_for_ref(db, reference)?;
    let [id] = ids.as_slice() else {
        let error = format!("topic id prefix {reference} is ambiguous: {}", ids.join(", "));
        return Ok(Answer::coded(409, &error, "ambiguous_topic_id"));
    };
    let Some(topic) = ports.topic_by_id(id) else { return Ok(Answer::error(404, "Topic not found")) };
    let number = |name: &str, fallback: i64| match req.param(name).filter(|v| !v.is_empty()) {
        Some(v) => parse_int(v),
        None => Some(fallback),
    };
    let session_key = js::text(&topic, "sessionKey").unwrap_or_default();
    let (mut rows, total) = ports.thread_messages(session_key, number("limit", 200), number("offset", 0));
    let held = held_rows(db, session_key);
    rows.iter_mut().for_each(|row| mark_held_row(row, &held));
    // `?fit=1`: the newest rows that fit one page (FEEDCOST-06).
    let rows = json!(rows);
    let rows = match rows.as_array() {
        Some(all) if req.param("fit") == Some("1") => json!(topics_server_core::page::fit_newest(all)),
        _ => rows,
    };
    Ok(Answer::ok(json!({ "messages": rows, "total": total, "topicName": topic["name"] })))
}

/// The rows the project pause holds. Unread, the page goes out without the mark.
fn held_rows(db: &Connection, session_key: &str) -> Vec<String> {
    let read = db.prepare_cached(HELD_ROWS_SQL).and_then(|mut rows| rows.query_map([session_key], |r| r.get(0))?.collect());
    read.unwrap_or_default()
}

fn message_by_id(ports: &dyn TopicsPorts, id: &str, message_id: &str) -> Answer {
    let row = ports
        .topic_by_id(id)
        .filter(|t| ports.message_session_key(message_id).as_deref() == t["sessionKey"].as_str())
        .and_then(|_| ports.message_by_id(message_id));
    match row {
        Some(row) => Answer::ok(json!({ "message": ports.lean_message(row) })),
        None => Answer::error(404, "Message not found"),
    }
}

/// What both changes routes read a topic's changes from. `None`: no topic.
pub fn topic_change_inputs(ports: &dyn TopicsPorts, topic_id: &str) -> Option<TopicChangeInputs> {
    let topic = ports.topic_by_id(topic_id)?;
    let worktree = topic["worktreeId"].as_str().filter(|w| !w.is_empty()).and_then(|w| ports.worktree(w));
    // The worktree wins over the project folder.
    let project = topic["projectPath"].as_str().filter(|p| !p.is_empty()).map(str::to_string);
    let cwd = worktree.as_ref().and_then(|w| w["absPath"].as_str()).filter(|p| !p.is_empty()).map(str::to_string).or_else(|| project.clone());
    let messages = ports.local_messages(js::text(&topic, "sessionKey").unwrap_or_default());
    let task = ports.task_for_topic(&js::to_string(&topic["id"]));
    let anchors = task.map(|task| json!({ "task": task, "worktree": worktree, "repoPath": topic["projectPath"].as_str() }));
    Some(TopicChangeInputs { cwd, messages, anchors })
}

fn changes_diff(ports: &dyn TopicsPorts, req: &Request, id: &str) -> Answer {
    let Some(inputs) = topic_change_inputs(ports, id) else { return Answer::error(404, "Topic not found") };
    let target: Option<DiffTarget> = ports.resolve_change_target(&inputs);
    if let Some(only) = req.param("file") {
        let listed = target.as_ref().map(|t| ports.diff_stat(t)).unwrap_or_default();
        let member = |path: &str| listed.iter().any(|f| f["path"] == path || (js::truthy(&f["origPath"]) && f["origPath"] == path));
        let original = req.param("orig");
        let Some(target) = target.filter(|_| member(only) && original.is_none_or(member)) else {
            return Answer::coded(404, "file not in this topic's changeset", "not_in_changeset");
        };
        if let Some(blob) = req.param("blob") {
            let (status, headers, bytes) = ports.serve_diff_blob(&target, only, blob);
            return Answer { status, body: Body::Raw { headers, bytes } };
        }
        return match ports.diff_file_patch(&target, only, req.param("context") == Some("full"), original) {
            Some(patch) => Answer::ok(patch),
            None => Answer::coded(400, "invalid file path", "invalid_input"),
        };
    }
    let Some(target) = target else { return Answer::ok(json!({ "stat": [], "patch": "", "truncated": false, "revs": null })) };
    let (mut bundle, revs) = ports.diff_bundle(&target);
    js::set(&mut bundle, "revs", Some(revs));
    Answer::ok(bundle)
}

fn search(ports: &dyn TopicsPorts, req: &Request) -> Answer {
    let body = req.json();
    if !js::truthy(&body["query"]) {
        return Answer::error(400, "query required");
    }
    let limit = if js::truthy(&body["limit"]) { body["limit"].clone() } else { json!(50) };
    let results: Vec<Value> = ports
        .search_transcripts(&body["query"], &limit)
        .into_iter()
        .map(|mut row| {
            if let Some(content) = row["content"].as_str() {
                let readable = ports.readable_answers(content);
                js::set(&mut row, "content", Some(json!(js::utf16_slice(&readable, 200))));
            }
            row
        })
        .collect();
    Answer::ok(json!({ "results": results }))
}

fn preview(ports: &dyn TopicsPorts, id: &str) -> Answer {
    if ports.topic_by_id(id).is_none() {
        return Answer::error(404, "topic not found");
    }
    if !ports.can_start_chat_preview() {
        return Answer::error(501, "preview unavailable");
    }
    ports.start_chat_preview(id);
    Answer::status(202, json!({ "ok": true, "started": true }))
}

/// The routes of `topics.ts`, `topics-update.ts` and what they inline, in the
/// order of the Bun router. The sub-routers of other files (chat move, person
/// key, browser bridge, permissions, history and the rest) are not asked here:
/// `None` sends the caller to them. `GET /api/topics/:id/messages` and the
/// like never collide with them.
pub fn dispatch(ports: &dyn TopicsPorts, db: &Connection, req: &Request) -> rusqlite::Result<Option<Answer>> {
    let (method, path) = (req.method.as_str(), req.path.as_str());
    // `matchRoute` decodes the segments: a bad escape throws in Bun.
    macro_rules! route {
        ($verb:literal, $pattern:literal, |$($name:ident),+| $answer:expr) => {
            if method == $verb {
                match js::match_route(path, $pattern) {
                    Some(Ok(params)) => {
                        if let [$($name),+] = params.as_slice() {
                            return Ok(Some($answer));
                        }
                    }
                    Some(Err(())) => return Ok(Some(Answer::error(500, "URI malformed"))),
                    None => {}
                }
            }
        };
    }
    let found = |answer: Answer| Ok(Some(answer));
    match (method, path) {
        ("GET", "/api/topics") => return found(get_topics(ports, req)),
        ("GET", "/api/topics/streaming") => return found(get_streaming(ports, db)),
        ("GET", "/api/topics/previews") => return found(Answer::ok(json!({ "previews": ports.topic_previews(archived_wanted(req)) }))),
        ("GET", "/api/slash-commands") => return found(slash_commands(ports, req)),
        _ => {}
    }
    if method == "GET" {
        if let Some(name) = path.strip_prefix("/api/slash-commands/") {
            return found(slash_command_source(ports, req, name));
        }
        let resumable = path.strip_prefix("/api/topics/").and_then(|p| p.strip_suffix("/resumable-sessions"));
        if let Some(segment) = resumable.filter(|s| !s.is_empty() && !s.contains('/')) {
            return match js::decode_component(segment) {
                Some(id) => resumable_sessions(ports, db, req, &id).map(Some),
                None => found(Answer::error(500, "URI malformed")),
            };
        }
    }
    match (method, path) {
        ("POST", "/api/topics") => return found(create_topic(ports, req)),
        ("POST", "/api/topics/adopt-claude") => return found(adopt_claude(ports, db, req)),
        _ => {}
    }
    if method == "PATCH" {
        match js::match_route(path, "/api/topics/:id") {
            Some(Ok(params)) => return update::patch(ports, db, req, &params[0]).map(Some),
            Some(Err(())) => return found(Answer::error(500, "URI malformed")),
            None => {}
        }
    }
    route!("DELETE", "/api/topics/:id", |id| update::delete(ports, req, id));
    if method == "POST" && path == "/api/topics/bulk-archive" {
        return found(bulk_archive(ports, req));
    }
    route!("POST", "/api/topics/:id/link", |id| link(ports, req, id));
    route!("DELETE", "/api/topics/:id/link/:targetId", |id, target| unlink(ports, id, target));
    match (method, path) {
        ("POST", "/api/topics/reorder") => return found(reorder(ports, req)),
        ("GET", "/api/unread") => return found(Answer::ok(ports.load_unread())),
        _ => {}
    }
    if method == "POST" {
        match js::match_route(path, "/api/sessions/:sessionKey/move-to-project") {
            Some(Ok(params)) => return move_to_project(ports, db, req, &params[0]).map(Some),
            Some(Err(())) => return found(Answer::error(500, "URI malformed")),
            None => {}
        }
    }
    route!("POST", "/api/topics/:id/system-message", |id| system_message(ports, req, id));
    route!("GET", "/api/topics/:id", |id| match ports.topic_by_id(id) {
        Some(topic) => Answer::ok(json!({ "topic": ports.present_orchestrator_topic(topic) })),
        None => Answer::error(404, "Topic not found"),
    });
    route!("GET", "/api/topics/:id/messages", |id| messages(ports, db, req, id)?);
    route!("GET", "/api/topics/:id/messages/:messageId", |id, message| message_by_id(ports, id, message));
    route!("GET", "/api/topics/:id/changes", |id| match topic_change_inputs(ports, id) {
        Some(inputs) => Answer::ok(ports.topic_changes(&inputs)),
        None => Answer::error(404, "Topic not found"),
    });
    route!("GET", "/api/topics/:id/changes/diff", |id| changes_diff(ports, req, id));
    if method == "POST" && path == "/api/search" {
        return found(search(ports, req));
    }
    route!("POST", "/api/topics/:id/preview", |id| preview(ports, id));
    Ok(None)
}
