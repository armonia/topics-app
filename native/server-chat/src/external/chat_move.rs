//! `server/lib/chat-move.ts`: move a chat under another one, into a project, or
//! back on its own. Writes `chat_move_grants` only; the rest goes through the host.

use std::collections::HashSet;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::shared_chat_move::ChatDestination;
use super::util::truthy;
use crate::checks::permission_policy::{effective_policies, widened_chats, PolicyRow};
use crate::ports::{AdoptedChat, ChatMoveHost};

/// Who asks. An agent is named by its own session key.
#[derive(Debug, Clone)]
pub enum MoveActor {
    Person { label: String },
    Agent { session_key: String },
}

#[derive(Debug, Clone, PartialEq)]
pub struct MoveError {
    pub status: u16,
    pub code: &'static str,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Moved {
    pub topic: Value,
    pub undo: ChatDestination,
    pub changed: bool,
}

/// Did a person allow this session to move chats that are not its own? False on
/// any failure, a database without the table included.
pub fn has_move_grant(db: &Connection, session_key: &str) -> bool {
    db.query_row("SELECT 1 FROM chat_move_grants WHERE session_key = ? LIMIT 1", [session_key], |_| Ok(()))
        .optional()
        .is_ok_and(|row| row.is_some())
}

/// Give or take back that right. Only a person's request reaches this.
pub fn set_move_grant(db: &Connection, session_key: &str, granted: bool, by: &str, at: &str) -> rusqlite::Result<()> {
    if granted {
        db.execute("INSERT OR REPLACE INTO chat_move_grants (session_key, granted_by, granted_at) VALUES (?, ?, ?)", params![session_key, by, at])?;
    } else {
        db.execute("DELETE FROM chat_move_grants WHERE session_key = ?", [session_key])?;
    }
    Ok(())
}

/// Is `session_key` the session `root` or one somewhere below it?
pub fn is_within(host: &dyn ChatMoveHost, session_key: &str, root: &str) -> bool {
    let mut seen = HashSet::new();
    let mut key = Some(session_key.to_string());
    while let Some(current) = key.filter(|k| !k.is_empty() && !seen.contains(k)) {
        if current == root {
            return true;
        }
        key = host.parent_of(&current).filter(|p| !p.is_empty());
        seen.insert(current);
    }
    false
}

fn str_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn refuse(status: u16, code: &'static str, error: impl Into<String>) -> MoveError {
    MoveError { status, code, error: error.into() }
}

fn move_refusal(db: &Connection, host: &dyn ChatMoveHost, actor: &MoveActor, chat_key: &str, parent_key: Option<&str>) -> Option<MoveError> {
    let MoveActor::Agent { session_key: caller } = actor else { return None };
    if has_move_grant(db, caller) {
        return None;
    }
    if !is_within(host, chat_key, caller) {
        return Some(refuse(403, "chat_move_forbidden", "this chat is not yours to move: only a chat you spawned or adopted (or this chat itself) can be moved without a person's permission"));
    }
    if parent_key.is_some_and(|p| !p.is_empty() && !is_within(host, p, caller)) {
        return Some(refuse(403, "chat_move_forbidden", "you can place a chat only under yourself or a chat below you without a person's permission"));
    }
    None
}

/// Would moving `chat` from `before` to `after` hand it a looser policy than the one it has?
fn move_widens(db: &Connection, chat: &Value, before: Option<&str>, after: Option<&str>) -> bool {
    let row = |path: Option<&str>| {
        let policy = chat.get("permissionPolicy").and_then(Value::as_str).map(str::to_string);
        [PolicyRow { id: str_of(chat, "id").to_string(), permission_policy: policy, project_path: path.map(str::to_string) }]
    };
    !widened_chats(&effective_policies(db, &row(before)), &effective_policies(db, &row(after))).is_empty()
}

/// Is this folder a live row of `projects`?
fn is_live_project(db: &Connection, path: &str) -> topics_server_core::rusqlite::Result<bool> {
    db.query_row("SELECT EXISTS (SELECT 1 FROM projects WHERE path = ? AND archived = 0)", [path], |r| r.get(0))
}

/// `now` is `new Date().toISOString()`. `may_widen`: a verified person asked.
pub fn move_chat(db: &Connection, host: &dyn ChatMoveHost, actor: &MoveActor, topic_id: &str, to: &ChatDestination, may_widen: bool, now: &str) -> Result<Moved, MoveError> {
    let Some(chat) = host.topic_by_id(topic_id).or_else(|| host.topic_by_session_key(topic_id)) else {
        return Err(refuse(404, "chat_not_found", format!("chat {topic_id} not found")));
    };
    if to.parent.is_none() && to.project_path.is_none() {
        return Err(refuse(400, "no_destination", "say where: a parent chat, a project, or neither (stand alone)"));
    }
    let chat_id = str_of(&chat, "id").to_string();
    let chat_key = str_of(&chat, "sessionKey").to_string();
    let chat_name = str_of(&chat, "name").to_string();
    let archived = truthy(chat.get("archived"));
    if host.is_global_coordinator(&chat_key) {
        return Err(refuse(403, "orchestrator_topic_invariant", "the global coordinator stays a top-level chat: it cannot be moved"));
    }

    // A project move takes the chat out from under its parent unless told otherwise.
    let want: Option<Option<&str>> = match (&to.parent, &to.project_path) {
        (Some(parent), _) => Some(parent.as_deref()),
        (None, Some(_)) => Some(None),
        (None, None) => None,
    };
    let mut parent = None;
    if let Some(reference) = want.flatten().filter(|r| !r.is_empty()) {
        let Some(found) = host.topic_by_session_key(reference).or_else(|| host.topic_by_id(reference)) else {
            return Err(refuse(404, "parent_not_found", format!("parent chat {reference} not found")));
        };
        if str_of(&found, "id") == chat_id {
            return Err(refuse(400, "own_parent", "a chat cannot be placed under itself"));
        }
        if is_within(host, str_of(&found, "sessionKey"), &chat_key) {
            return Err(refuse(400, "circular", "a chat cannot be placed under a chat that is below it"));
        }
        // Staying under the parent it has asks nothing of that parent, closed or not.
        let stays = host.subagent_row(&chat_key).is_some_and(|r| r.parent_session_key == str_of(&found, "sessionKey"));
        if truthy(found.get("archived")) && !stays {
            return Err(refuse(409, "parent_archived", format!("the chat \"{}\" is archived: restore it before placing chats under it", str_of(&found, "name"))));
        }
        parent = Some(found);
    }

    let asked_parent = parent.as_ref().map(|p| str_of(p, "sessionKey")).or(want.flatten());
    if let Some(refusal) = move_refusal(db, host, actor, &chat_key, asked_parent) {
        return Err(refusal);
    }

    let row = host.subagent_row(&chat_key);
    let before_parent = row.as_ref().map(|r| r.parent_session_key.clone());
    let before_path = chat.get("projectPath").and_then(Value::as_str).map(str::to_string);
    let parent_key: Option<Option<String>> = want.map(|_| parent.as_ref().map(|p| str_of(p, "sessionKey").to_string()));
    let parent_changes = parent_key.as_ref().is_some_and(|k| *k != before_parent);

    let new_path = to.project_path.clone();
    let project_changes = new_path.as_ref().is_some_and(|p| *p != before_path);
    // A new project can hand the chat a looser policy than the one it had: only a verified person may do that.
    if project_changes && !may_widen && move_widens(db, &chat, before_path.as_deref(), new_path.clone().flatten().as_deref()) {
        return Err(refuse(403, "person_only", "moving this chat would loosen its permissions: only a verified person can do that"));
    }

    // Standing alone, the row goes: a turn at work or a result on its way would be lost with it.
    if let (true, Some(None), Some(row)) = (parent_changes, &parent_key, &row) {
        if row.state == "running" {
            return Err(refuse(409, "chat_at_work", format!("\"{chat_name}\" is working on a turn for its parent: detach it when the turn ends")));
        }
        if host.pending_results(&row.id) > 0 {
            return Err(refuse(409, "results_pending", format!("\"{chat_name}\" has a result its parent has not read yet: detach it once it is delivered")));
        }
    }

    let by = match actor {
        MoveActor::Person { label } => label.clone(),
        MoveActor::Agent { session_key } => session_key.clone(),
    };
    let failed = |error: String| refuse(409, "move_failed", error);
    if parent_changes {
        match (parent_key.clone().flatten(), &row) {
            (None, Some(row)) => host.release_subagent(&row.id).map_err(failed)?,
            (None, None) => {}
            (Some(key), Some(row)) => host.reparent_subagent(&row.id, &key).map_err(failed)?,
            (Some(key), None) => {
                let adopted = AdoptedChat { id: chat_id.clone(), session_key: chat_key.clone(), parent_session_key: key, name: chat_name.clone(), cwd: host.cwd_of(&chat), adopted_by: by };
                if !host.adopt_chat(&adopted) {
                    let under = parent.as_ref().map(|p| str_of(p, "name")).unwrap_or("");
                    return Err(refuse(409, "adopt_failed", format!("\"{chat_name}\" could not be placed under \"{under}\"")));
                }
            }
        }
    }

    let leaves_parent = parent_changes && matches!(parent_key, Some(None));
    // Only a child's chat: one that was nobody's child was archived on purpose.
    if leaves_parent && archived {
        host.reopen(&chat_id);
    }
    // A child placed in a registered project by name is that project's row, its parent kept or not.
    let asked = match new_path.as_ref().and_then(|p| p.as_deref()) {
        Some(path) if row.is_some() && !archived && !truthy(chat.get("listed")) && !truthy(chat.get("standalone")) => is_live_project(db, path).map_err(|e| failed(e.to_string()))?,
        _ => false,
    };
    if project_changes || leaves_parent || asked {
        let mut next = host.topic_by_id(&chat_id).unwrap_or_else(|| chat.clone());
        if let Some(topic) = next.as_object_mut() {
            if project_changes {
                match new_path.clone().flatten() {
                    Some(path) => {
                        topic.insert("projectPath".into(), path.into());
                    }
                    None => {
                        topic.shift_remove("projectPath");
                    }
                }
            }
            if leaves_parent || asked {
                topic.insert("listed".into(), true.into());
            }
            topic.insert("updatedAt".into(), json!(now));
        }
        if project_changes {
            host.list_if_only_project_chat(&mut next);
        }
        host.save_topic(&next).map_err(failed)?;
    }

    let changed = parent_changes || project_changes || asked;
    if changed {
        host.announce(&chat_id);
    }
    let undo = ChatDestination {
        parent: parent_changes.then_some(before_parent),
        project_path: project_changes.then_some(before_path),
    };
    Ok(Moved { topic: host.topic_by_id(&chat_id).unwrap_or(chat), undo, changed })
}
