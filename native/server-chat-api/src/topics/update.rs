//! `server/routes/topics-update.ts`: PATCH /api/topics/:id and the archive and
//! unarchive gestures that ride on it.

use rusqlite::Connection;
use serde_json::{json, Value};
use topics_server_chat::checks::permission_policy::{legacy_autonomy_for_policy, permission_policy, policy_looseness, PERMISSION_POLICY_VALUES};
use topics_server_core::js::iso_time;

use super::{js, Answer, Request};
use crate::ports::{ArchiveOutcome, TopicsPorts};

const LIMITED_CHAT_PROVIDER: &str = "topics";
const EFFORT_TIERS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
const ARCHIVED_WORKTREE_ERROR_CODE: &str = "archived_worktree_unavailable";
const AUTONOMY_LEVELS: [&str; 3] = ["ask", "auto-apply", "yolo"];

pub fn is_effort_tier(tier: &str) -> bool {
    EFFORT_TIERS.contains(&tier)
}

/// Is this topic the agent of a board task? No board: no topic is one.
pub fn is_board_agent_topic(db: &Connection, topic_id: &str) -> bool {
    db.prepare("SELECT 1 FROM tasks WHERE assigned_topic_id = ? LIMIT 1").and_then(|mut s| s.exists([topic_id])).unwrap_or(false)
}

/// The parent of a topic; `None` for a root or a missing row.
pub fn parent_id_of(db: &Connection, topic_id: &str) -> rusqlite::Result<Option<String>> {
    let mut statement = db.prepare("SELECT parent_id FROM topics WHERE id = ?")?;
    let mut rows = statement.query([topic_id])?;
    let parent: Option<String> = match rows.next()? {
        Some(row) => row.get(0)?,
        None => None,
    };
    Ok(parent.filter(|p| !p.is_empty()))
}

/// Control characters removed and trimmed, as for a chat's first message.
pub fn clean_initial_message(value: &Value) -> String {
    let text: String = js::to_string(value)
        .chars()
        .filter(|c| !matches!(c, '\0'..='\x08' | '\x0b' | '\x0c' | '\x0e'..='\x1f' | '\x7f'))
        .collect();
    js::trim(&text).to_string()
}

/// A NEW pin is a message of this chat. The ones already stored pass, even if their row has since gone.
fn pins_of_this_chat(db: &Connection, topic: &Value, pins: &Value) -> rusqlite::Result<bool> {
    let Some(pins) = pins.as_array() else { return Ok(false) };
    let kept = topic["pinnedMessages"].as_array();
    let mut of_this_chat = db.prepare("SELECT 1 FROM messages WHERE id = ?1 AND session_key = ?2")?;
    for pin in pins {
        let Some(id) = pin.as_str() else { return Ok(false) };
        if kept.is_some_and(|kept| kept.contains(pin)) {
            continue;
        }
        if !of_this_chat.exists([id, js::text(topic, "sessionKey").unwrap_or_default()])? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn coerce_null(value: &Value) -> Value {
    if js::truthy(value) {
        value.clone()
    } else {
        Value::Null
    }
}

pub fn patch(ports: &dyn TopicsPorts, db: &Connection, req: &Request, id: &str) -> rusqlite::Result<Answer> {
    let body = req.json();
    if !js::truthy(&body) {
        return Ok(Answer::error(400, "body required"));
    }
    let Some(mut topic) = ports.topic_by_id(id) else { return Ok(Answer::error(404, "not found")) };
    let topic_id = js::to_string(&topic["id"]);
    let session_key = js::text(&topic, "sessionKey").unwrap_or_default().to_string();
    let field = |key: &str| body.get(key);

    // Only the native engine holds a chat to its list of tools.
    let pinned = field("provider").unwrap_or(&topic["provider"]);
    if js::truthy(&topic["tools"]) && (field("provider").is_some() || field("topicsRouting").is_some()) && pinned != LIMITED_CHAT_PROVIDER {
        return Ok(Answer::coded(409, "a chat with a limited list of tools runs only on the engine of Topics", "limited_chat"));
    }
    if field("model").is_some() && !ports.is_interface_request(req) && is_board_agent_topic(db, &topic_id) {
        return Ok(Answer::coded(403, "the model of a board agent's topic is set by its card, not through the API", "agent_topic_model_locked"));
    }
    let orchestrator = ports.is_global_orchestrator_topic(&topic_id);
    if orchestrator && !ports.is_eligible_orchestrator_session(&session_key) {
        let benign = ["name", "color", "icon", "muted"];
        let operational = match &body {
            Value::Object(map) => map.keys().any(|k| !benign.contains(&k.as_str())),
            Value::Array(items) => !items.is_empty(),
            Value::String(s) => !s.is_empty(),
            _ => false,
        };
        if operational {
            return Ok(Answer::coded(
                409,
                "global coordinator integrity is invalid; reopen it from the Kanban before changing its operational settings",
                "orchestrator_topic_invariant",
            ));
        }
    }
    if orchestrator
        && (["systemPrompt", "projectPath", "worktreeId", "parentId", "contextFiles"].iter().any(|k| field(k).is_some())
            || field("provider").is_some_and(|p| p != "codex")
            || field("disabledContextSources").and_then(Value::as_array).is_some_and(|a| a.iter().any(|s| s == "prompt:system")))
    {
        return Ok(Answer::coded(
            403,
            "the global coordinator keeps a server-owned enabled prompt, takes no attached context files, stays Codex-only, and must remain an unbound top-level Topic",
            "orchestrator_topic_invariant",
        ));
    }

    // A name is the person's unless the window says it is the provisional one,
    // and a provisional name never lands on one the person wrote.
    let provisional = field("nameSource").is_some_and(|source| source == "auto");
    let written = field("name").and_then(Value::as_str).filter(|n| !n.is_empty());
    if let Some(name) = written.filter(|_| !provisional || topic["nameSource"] == "auto") {
        js::set(&mut topic, "name", Some(json!(name)));
        js::set(&mut topic, "slug", Some(json!(ports.slugify(name))));
        if !provisional {
            js::set(&mut topic, "nameSource", None);
            js::set(&mut topic, "nameRounds", None);
        }
    }
    for key in ["color", "icon"] {
        if let Some(value) = field(key) {
            js::set(&mut topic, key, Some(value.clone()));
        }
    }
    if let Some(value) = field("parentId") {
        let parent = coerce_null(value);
        if !parent.is_null() {
            if parent == id {
                return Ok(Answer::error(400, "topic cannot be its own parent"));
            }
            let mut ancestor = Some(js::to_string(&parent));
            let mut visited = Vec::new();
            while let Some(current) = ancestor {
                if visited.contains(&current) {
                    break;
                }
                if current == id {
                    return Ok(Answer::error(400, "circular reference: topic cannot be nested under its own descendant"));
                }
                ancestor = parent_id_of(db, &current)?;
                visited.push(current);
            }
        }
        js::set(&mut topic, "parentId", Some(parent));
    }
    for key in ["systemPrompt", "contextFiles"] {
        if let Some(value) = field(key) {
            js::set(&mut topic, key, Some(value.clone()));
        }
    }
    if let Some(value) = field("pinnedMessages") {
        if !pins_of_this_chat(db, &topic, value)? {
            return Ok(Answer::coded(400, "a pinned message is not of this chat", "unknown_message"));
        }
        js::set(&mut topic, "pinnedMessages", Some(value.clone()));
    }
    if field("archived").is_some() {
        return Ok(Answer::coded(400, "usa DELETE /api/topics/:id con {archived:true|false}", "wrong_route"));
    }
    // The policy in force BEFORE any assignment of this request: loosening is judged
    // on the effective policy before and after, never on the raw fields.
    let policy_before = ports.effective_policy(&topic);
    if let Some(path) = field("projectPath") {
        if js::truthy(path) {
            let path = js::to_string(path);
            if ports.client_project_path_refused(req, &path) {
                return Ok(Answer::error(400, ports.client_project_path_error()));
            }
            js::set(&mut topic, "projectPath", Some(json!(ports.canonical_project_path(&path))));
        } else {
            js::set(&mut topic, "projectPath", None);
        }
    }

    let mut spawn_changed = false;
    let before = (topic["autonomyLevel"].clone(), topic["model"].clone());
    if let Some(level) = field("autonomyLevel") {
        let Some(next) = level.as_str().filter(|l| AUTONOMY_LEVELS.contains(l)) else {
            return Ok(Answer::coded(400, &format!("autonomyLevel must be one of {}", AUTONOMY_LEVELS.join(", ")), "invalid_autonomy_level"));
        };
        let rank = |l: Option<&str>| AUTONOMY_LEVELS.iter().position(|v| Some(*v) == l).map_or(-1, |i| i as i64);
        let current = match &topic["autonomyLevel"] {
            Value::Null => Some("auto-apply"),
            v => v.as_str(),
        };
        // With policies the loosening is judged once, below.
        if policy_before.is_none() && rank(Some(next)) > rank(current) && !ports.is_verified_person(req) {
            return Ok(Answer::status(403, ports.person_only_body("loosening the autonomy of a chat")));
        }
        spawn_changed |= topic["autonomyLevel"] != next;
        // The explicit level wins over the default only when it differs from the level the
        // effective policy already maps to: a client echoing it back pins nothing.
        if policy_before.is_some_and(|before| next != legacy_autonomy_for_policy(before)) {
            js::set(&mut topic, "permissionPolicy", Some(json!(next)));
            spawn_changed = true;
        }
        js::set(&mut topic, "autonomyLevel", Some(json!(next)));
    }
    if let Some(policy_before) = policy_before {
        // `null` puts the chat back on the project or app default.
        if let Some(value) = field("permissionPolicy") {
            let next = value.as_str().and_then(permission_policy);
            if next.is_none() && !value.is_null() {
                let all = PERMISSION_POLICY_VALUES.join(", ");
                return Ok(Answer::coded(400, &format!("permissionPolicy must be null or one of {all}"), "invalid_permission_policy"));
            }
            if next != topic["permissionPolicy"].as_str() {
                spawn_changed = true;
                js::set(&mut topic, "permissionPolicy", Some(value.clone()));
                if let Some(next) = next {
                    js::set(&mut topic, "autonomyLevel", Some(json!(legacy_autonomy_for_policy(next))));
                }
            }
        }
        if ["autonomyLevel", "permissionPolicy", "projectPath"].iter().any(|key| field(key).is_some()) {
            // The level never drifts from the policy: a chat on the default carries the level it maps to.
            if !js::truthy(&topic["permissionPolicy"]) {
                if let Some(default) = ports.effective_policy(&topic) {
                    js::set(&mut topic, "autonomyLevel", Some(json!(legacy_autonomy_for_policy(default))));
                }
            }
            if let Some(after) = ports.effective_policy(&topic) {
                if policy_looseness(after) > policy_looseness(policy_before) && !ports.is_verified_person(req) {
                    return Ok(Answer::status(403, ports.person_only_body("loosening the permissions of a chat")));
                }
                spawn_changed |= after != policy_before;
            }
        }
    }
    for key in ["provider", "model"] {
        if let Some(value) = field(key) {
            let previous = topic[key].clone();
            js::set(&mut topic, key, Some(coerce_null(value)));
            spawn_changed |= topic[key] != previous;
        }
    }
    if let Some(value) = field("topicsRouting") {
        let previous = topic["topicsRouting"].clone();
        let next = if value.is_null() { Value::Null } else { Value::Bool(js::truthy(value)) };
        js::set(&mut topic, "topicsRouting", Some(next));
        spawn_changed |= topic["topicsRouting"] != previous;
    }
    let mut effort_changed = false;
    if let Some(value) = field("effort") {
        let previous = topic["effort"].clone();
        let next = if value.is_null() || value == "" || value == "default" {
            Value::Null
        } else {
            let tier = js::trim(&js::to_string(value)).to_lowercase();
            if !is_effort_tier(&tier) {
                return Ok(Answer::error(400, "invalid effort tier"));
            }
            json!(tier)
        };
        js::set(&mut topic, "effort", Some(next));
        effort_changed = topic["effort"] != previous;
    }
    for key in ["fastMode", "muted"] {
        if let Some(value) = field(key).filter(|v| !v.is_null()) {
            js::set(&mut topic, key, Some(Value::Bool(value == &Value::Bool(true))));
        }
    }
    match field("listed").filter(|v| !v.is_null()) {
        Some(value) => js::set(&mut topic, "listed", Some(Value::Bool(value == &Value::Bool(true)))),
        None => {
            if field("projectPath").is_some_and(js::truthy) {
                ports.list_topic_in_project(&mut topic, false);
            }
        }
    }
    if let Some(value) = field("disabledContextSources") {
        js::set(&mut topic, "disabledContextSources", Some(value.clone()));
    }
    if let Some(value) = field("worktreeId") {
        if !value.is_null() && ports.worktree(&js::to_string(value)).is_none() {
            return Ok(Answer::error(400, "worktreeId not found"));
        }
        js::set(&mut topic, "worktreeId", Some(value.clone()));
    }
    if let Some(value) = field("initialMessage") {
        let next = if value.is_null() || value == "" {
            Value::Null
        } else {
            let cleaned = clean_initial_message(value);
            if js::utf16_len(&cleaned) > 8000 {
                return Ok(Answer::error(400, "initialMessage too long (max 8000)"));
            }
            json!(cleaned)
        };
        js::set(&mut topic, "initialMessage", Some(next));
    }
    // `activity: false`: upkeep by a program (the channels moving a chat to a
    // model family), which must not lift the chat to the top of the list.
    if field("activity") != Some(&Value::Bool(false)) {
        js::set(&mut topic, "updatedAt", Some(json!(iso_time(ports.now_ms()))));
    }
    ports.save_topic(&topic);
    let presented = ports.present_orchestrator_topic(topic.clone());
    ports.broadcast(json!({ "type": "topic:updated", "topic": presented }));
    if effort_changed || spawn_changed {
        ports.respawn_after_config_change(&topic, &before.0, &before.1, effort_changed);
    }
    Ok(Answer::ok(presented))
}

pub fn delete(ports: &dyn TopicsPorts, req: &Request, id: &str) -> Answer {
    let Some(topic) = ports.topic_by_id(id) else { return Answer::error(404, "not found") };
    let topic_id = js::to_string(&topic["id"]);
    if ports.is_global_orchestrator_topic(&topic_id) {
        return Answer::coded(403, "the global coordinator is a durable Topic and cannot be archived from this route", "orchestrator_topic_invariant");
    }
    // No body means "archive"; a body must carry a boolean `archived`.
    let mut archive = true;
    if !js::trim(&req.body).is_empty() {
        match serde_json::from_str::<Value>(&req.body).ok().and_then(|v| v.get("archived").and_then(Value::as_bool)) {
            Some(requested) => archive = requested,
            None => return Answer::error(400, "archived must be boolean"),
        }
    }
    if archive {
        let outcome = archive_with_checkpoints(ports, &topic);
        if let Some(details) = outcome.purge_error.filter(|e| !e.is_empty()) {
            return Answer::status(500, json!({ "error": "topic archived but ui_state purge failed", "details": details, "topic": outcome.topic }));
        }
        return Answer::ok(outcome.topic);
    }
    if js::truthy(&topic["worktreeId"]) {
        let worktree = js::to_string(&topic["worktreeId"]);
        if ports.worktree(&worktree).is_some_and(|w| js::truthy(&w["archivedCheckoutRef"])) {
            if let Err(details) = ports.restore_archived_worktree(&worktree) {
                return Answer::status(409, json!({ "error": "Could not restore the chat worktree.", "details": details, "code": ARCHIVED_WORKTREE_ERROR_CODE }));
            }
        }
    }
    let reopened = ports.reopen_topic_fully(id).unwrap_or(topic);
    Answer::ok(ports.present_orchestrator_topic(reopened))
}

/// One archive, the same for every route of this crate: the whole list of steps
/// of `archive_topic_fully`, then the turn checkpoints (no last turn is left to
/// undo). Kept after a purge that failed, as in Bun.
pub(super) fn archive_with_checkpoints(ports: &dyn TopicsPorts, topic: &Value) -> ArchiveOutcome {
    let outcome = ports.archive_topic_fully(&js::to_string(&topic["id"]));
    if let Some(project) = topic["projectPath"].as_str().filter(|p| !p.is_empty()) {
        ports.drop_turn_checkpoints(project, js::text(topic, "sessionKey").unwrap_or_default());
    }
    outcome
}
