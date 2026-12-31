//! `chat-prepare.ts`: persists the message of a turn before the turn starts.

use serde_json::{json, Value};

use super::own_words::is_repeat;
use super::{js, obj, sse_answer, Answer, ChatRequest, TurnScope};
use crate::ports::IntakePort;

/// `Some`: the route answers here (a resend, a `/` command, or a throw).
pub fn prepare_turn_messages(port: &impl IntakePort, req: &ChatRequest, turn: &mut TurnScope) -> Option<Answer> {
    let last = turn.last_user_msg.clone();
    if !(last["role"] == "user" && js::truthy(&last["content"])) {
        return None;
    }
    let content = last["content"].clone();
    let key = turn.session_key.clone();
    let body = turn.body.clone();
    // A chat the automatic archive closed comes back where it was when a person writes into it.
    // One a person closed keeps the rules it had.
    if turn.sent_by_person {
        if let Some(reopened) = turn.matched_topic.as_ref().filter(|t| js::truthy(&t["archived"])).and_then(|t| port.reopen_if_auto_archived(t)) {
            turn.matched_topic = Some(reopened);
        }
    }
    let topic = turn.matched_topic.clone();
    // A message the saving-phase hold already wrote is not written a second time.
    let held_row = body["savingStoredRow"].as_str().filter(|r| !r.is_empty() && port.held_user_row_exists(r, &key));
    let stored = match held_row {
        Some(row) => json!({ "id": row }),
        None => {
            let author = req.author(port);
            let field = |name: &str| body.get(name).cloned();
            let marks = port.user_row_marks(obj(vec![
                ("goalNudge", field("goalNudge")),
                ("hookNudge", field("hookNudge")),
                ("hookAsker", field("hookAsker")),
                ("toolBudgetResume", field("toolBudgetResume")),
                ("dispatched", Some(turn.dispatched.into())),
                ("commentIds", Some(json!(turn.dispatched_for))),
                ("processExit", field("processExit")),
                ("subagentResults", field("subagentResults")),
                ("subagentResultsShown", field("subagentResultsShown")),
                ("cardOutcome", field("cardOutcome")),
                ("scheduledJob", field("scheduledJob")),
                ("route", turn.sender.get("route").cloned()),
                ("byPerson", turn.sender.get("byPerson").cloned()),
                ("cards", turn.sender.get("cards").cloned()),
                ("repeats", is_repeat(&body, turn.resume_attempt).then(|| port.repeated_row_marks(&key, &content))),
                // A resend that spent no attempt (`ripresa: 0`) is still the machine's.
                ("resumed", Some((turn.resume_attempt > 0 || body["resendOf"].is_string()).into())),
            ]));
            match port.append_local_message(&key, "user", &content, author.as_ref(), marks.as_ref(), turn.idempotency_key.as_deref()) {
                Ok(stored) => stored,
                // Another request stored this key first.
                Err(error) => {
                    return Some(match port.key_taken_by(&error, &key, turn.idempotency_key.as_deref()) {
                        Some(taken) => Answer::json(409, json!({ "error": "message already accepted", "code": "duplicate_message", "messageId": taken })),
                        None => Answer::Thrown(error),
                    })
                }
            }
        }
    };
    let stored_id = js::display_opt(stored.get("id"));
    turn.lead_row = Some(stored_id.clone());
    if let Some(slot) = &turn.idempotency_slot {
        port.idempotency_remember(slot, &stored_id);
    }
    // The resume sweep's resend is linked to its count in the same tick as the row.
    if let Some(resend_of) = body["resendOf"].as_str() {
        port.note_resend_copy(&key, resend_of, &stored_id);
    }
    if let (Some(topic), None) = (&topic, held_row) {
        port.broadcast_all(obj(vec![
            ("type", Some("message:new".into())), ("topicId", topic.get("id").cloned()), ("sessionKey", Some(key.as_str().into())),
            ("role", Some("user".into())), ("messageId", stored.get("id").cloned()), ("content", Some(content.clone())),
            ("preview", Some(js::slice_value(&content, 100))),
            ("blocks", stored.get("blocks").filter(|b| b.as_array().is_some_and(|a| !a.is_empty())).cloned()),
            ("clientMessageId", turn.idempotency_key.as_ref().filter(|k| !k.is_empty()).map(|k| k.as_str().into())),
        ]));
        super::bump_topic_activity(port, topic);
    }
    if turn.sent_by_person && !js::truthy(&body["questionAnswer"]) && !js::truthy(&body["fromAgent"]) {
        super::supersede_open_questions(port, &key, topic.as_ref().and_then(|t| t.get("id")));
    }

    // Content that is not a string throws at `.trim()`, after the row is written.
    let Some(text) = content.as_str() else { return Some(Answer::Thrown("TypeError: content.trim is not a function".into())) };
    let command = js::trim(text);
    let project = topic.as_ref().and_then(|t| t["projectPath"].as_str()).filter(|p| !p.is_empty());
    if !command.starts_with('/') {
        if let Some(project) = project {
            if port.checkpoints_enabled() {
                let answers = port.readable_answers(text);
                turn.turn_checkpoint_mark = Some((project.to_string(), collapse_spaces(js::slice(js::trim(&answers), 72))));
            }
        }
    }
    if !command.starts_with('/') || turn.native_child_chat {
        return None;
    }
    let (cmd, rest) = js::word_and_rest(&command[1..])?;
    if cmd != "project" {
        return None;
    }
    let response = project_command(port, topic.as_ref(), rest).unwrap_or_else(|error| format!("Command error: {error}"));
    let stored = match port.append_local_message(&key, "assistant", &Value::from(response.as_str()), None, None, None) {
        Ok(stored) => stored,
        Err(error) => return Some(Answer::Thrown(error)),
    };
    if let Some(topic) = &topic {
        port.broadcast_all(obj(vec![
            ("type", Some("message:new".into())), ("topicId", topic.get("id").cloned()), ("sessionKey", Some(key.as_str().into())),
            ("role", Some("assistant".into())), ("messageId", stored.get("id").cloned()), ("content", Some(response.as_str().into())),
            ("preview", Some(js::slice(&response, 100).into())),
        ]));
    }
    Some(Answer::Sse { body: sse_answer(&response) })
}

/// `.replace(/\s+/g, " ")`.
fn collapse_spaces(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut spacing = false;
    for c in text.chars() {
        if js::is_space(c) {
            if !spacing {
                out.push(' ');
            }
            spacing = true;
        } else {
            out.push(c);
            spacing = false;
        }
    }
    out
}

fn last_segment(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// `/project`, `/project create <name>`, `/project open <ref>`.
fn project_command(port: &impl IntakePort, topic: Option<&Value>, rest: &str) -> Result<String, String> {
    let topic_id = topic.map(|t| js::display_opt(t.get("id")));
    if topic_id.as_deref().is_some_and(|id| port.is_global_orchestrator_topic(id)) {
        return Ok("Project controls are unavailable in the global Kanban coordinator. It remains unbound and coordinates work through the global board tools.".into());
    }
    let (sub, arg) = js::word_and_rest(rest).map_or(("", ""), |(sub, arg)| (sub, js::trim(arg)));
    if sub == "create" && !arg.is_empty() {
        let safe: String = arg.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
        if safe.is_empty() {
            return Ok("Invalid project name. Use alphanumeric characters, hyphens, and underscores.".into());
        }
        let (dir, exists) = port.scaffold_project(&safe)?;
        if exists {
            return Ok(format!("Project **{safe}** already exists at `{dir}`. Use `/project open {safe}` to bind it."));
        }
        if let Some(id) = &topic_id {
            port.bind_topic_to_project(id, &dir);
        }
        return Ok(format!("Created project **{safe}** at `{dir}` and bound to this topic."));
    }
    if sub == "open" && !arg.is_empty() {
        let Some(dir) = port.resolve_project_ref(arg).filter(|d| !d.is_empty()) else { return Ok(format!("Project not found: `{arg}`")) };
        let name = Some(last_segment(&dir)).filter(|n| !n.is_empty()).unwrap_or(arg);
        if let Some(id) = &topic_id {
            port.bind_topic_to_project(id, &dir);
        }
        return Ok(format!("Opened project **{name}**. It is now bound to this topic."));
    }
    let mut lines = vec![match topic.and_then(|t| t["projectPath"].as_str()).filter(|p| !p.is_empty()) {
        Some(path) => format!("**Current project:** `{path}`"),
        None => "No project bound to this topic.".to_string(),
    }];
    let projects = port.workspace_projects();
    if !projects.is_empty() {
        lines.push(String::new());
        lines.push("**Workspace projects:**".into());
        lines.extend(projects.iter().map(|p| format!("- `{}` · {p}", last_segment(p))));
    }
    Ok(lines.join("\n"))
}

/// Takes the checkpoint `prepare_turn_messages` marked; a failure costs only the undo.
pub async fn take_turn_checkpoint(port: &impl IntakePort, turn: &TurnScope) {
    if let Some((project, label)) = &turn.turn_checkpoint_mark {
        if let Err(error) = port.capture_checkpoint(project, &turn.session_key, label).await {
            eprintln!("[chat] automatic checkpoint failed for {}: {error}", turn.session_key);
        }
    }
}
