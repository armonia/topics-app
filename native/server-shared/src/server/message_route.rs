//! `server/lib/message-route.ts`: who wrote a message between sessions, and to
//! whom (CHAT-AGENTMSG-02).
//!
//! The sender comes from the request's session token or from a declaration the
//! server itself pins on a request it builds. Never from the body or the text:
//! a session that could name its own sender could sign as any other one. What
//! cannot be proven is written as `unknown`.
//!
//! A declared sender is the JSON of Bun's `DeclaredSender`: `sessionKey` (a
//! `null` one is a claim that was not proven), `party`, `sourceMessageId`,
//! `route`, `cards`.

use std::collections::HashMap;

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension, Row};

use crate::shared::comment_author::AGENT_AUTHOR_PREFIX;
use crate::shared::views_util::utf16_head;

const NAME_CAP: usize = 200;
const TOPIC_COLUMNS: &str = "SELECT id, name, session_key, project_path, machine_id FROM topics";

fn unknown_party() -> Value {
    json!({ "kind": "unknown", "id": null, "name": null })
}

struct TopicRow {
    id: String,
    name: String,
    session_key: String,
    project_path: Option<String>,
    machine_id: Option<String>,
}

fn topic_row(r: &Row<'_>) -> rusqlite::Result<TopicRow> {
    Ok(TopicRow { id: r.get(0)?, name: r.get(1)?, session_key: r.get(2)?, project_path: r.get(3)?, machine_id: r.get(4)? })
}

/// A chat as one end of a message: the sub-agent it is, the card it works on, or itself.
fn party_of_row(db: &Connection, topic: &TopicRow) -> rusqlite::Result<Value> {
    let named = |kind: &str, id: &str, name: &str| {
        let mut party = json!({ "kind": kind, "id": id, "name": utf16_head(name, NAME_CAP), "topicId": topic.id });
        for (key, value) in [("projectPath", &topic.project_path), ("machineId", &topic.machine_id)] {
            if let Some(value) = value.as_deref().filter(|v| !v.is_empty()) {
                party[key] = value.into();
            }
        }
        party
    };
    let pair = |r: &Row<'_>| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?));
    // An adopted chat is still the chat the person knows, not a child of another.
    let child = db.query_row("SELECT id, name FROM subagents WHERE session_key = ? AND adopted_at IS NULL", [&topic.session_key], pair).optional()?;
    if let Some((id, name)) = child {
        return Ok(named("subagent", &id, &name));
    }
    let card = db.query_row("SELECT id, text FROM tasks WHERE assigned_topic_id = ? ORDER BY updated_at DESC LIMIT 1", [&topic.id], pair).optional()?;
    Ok(match card {
        Some((id, text)) => named("card", &id, &text),
        None => named("chat", &topic.id, &topic.name),
    })
}

fn party_of_session(db: &Connection, session_key: &str) -> rusqlite::Result<Value> {
    let topic = db.query_row(&format!("{TOPIC_COLUMNS} WHERE session_key = ?"), [session_key], topic_row).optional()?;
    topic.map_or_else(|| Ok(unknown_party()), |t| party_of_row(db, &t))
}

/// A chat by its id, with the name it has today; `None` when no chat has that id.
pub fn party_of_topic(db: &Connection, topic_id: &str) -> rusqlite::Result<Option<Value>> {
    let topic = db.query_row(&format!("{TOPIC_COLUMNS} WHERE id = ?"), [topic_id], topic_row).optional()?;
    topic.map(|t| party_of_row(db, &t)).transpose()
}

/// The session that signed each card comment, as it is called today, by author.
/// The signature (`agent:<topicId>`) comes from the credential the comment was
/// posted with; one that names no chat stays without a sender.
#[derive(Default)]
pub struct CommentSenders(HashMap<String, Option<Value>>);

impl CommentSenders {
    pub fn of(&mut self, db: &Connection, author: Option<&str>) -> Option<Value> {
        let topic_id = author?.strip_prefix(AGENT_AUTHOR_PREFIX)?;
        // A database with the task tables alone has no chats to name.
        self.0.entry(topic_id.to_string()).or_insert_with(|| party_of_topic(db, topic_id).ok().flatten()).clone()
    }
}

/// Is this card (`task`) or chat (`topic`) shared with the guest who reads?
pub type SharedWith<'a> = &'a dyn Fn(&str, &str) -> bool;

/// One end of a message as a guest gets it: its name only when that chat or card
/// is shared with them, its folder and machine never.
pub fn party_for_guest(party: &Value, shared: SharedWith<'_>) -> Value {
    let filled = |key: &str| party[key].as_str().filter(|v| !v.is_empty());
    let chat = filled("topicId").filter(|id| shared("topic", id));
    let card = party["kind"] == "card" && filled("id").is_some_and(|id| shared("task", id));
    if chat.is_none() && !card {
        return json!({ "kind": party["kind"], "id": null, "name": null });
    }
    let mut out = json!({ "kind": party["kind"], "id": party["id"], "name": party["name"] });
    if let Some(id) = chat {
        out["topicId"] = id.into();
    }
    out
}

/// The marks of a row as a guest gets them.
pub fn blocks_for_guest(blocks: &[Value], shared: SharedWith<'_>) -> Vec<Value> {
    let bare = |block: &Value| {
        let mut block = block.clone();
        if let Some(cards) = block.get_mut("cards").and_then(Value::as_array_mut) {
            cards.iter_mut().for_each(|c| *c = party_for_guest(c, shared));
        }
        if let Some(route) = block.get_mut("route").filter(|r| r.is_object()) {
            let (from, to) = (party_for_guest(&route["from"], shared), party_for_guest(&route["to"], shared));
            // The ids of the rows at the other end go with its chat.
            if from.get("topicId").is_none() {
                *route = json!({});
            }
            route["from"] = from;
            route["to"] = to;
        }
        block
    };
    blocks.iter().map(bare).collect()
}

/// Somebody writing from a channel, as its adapter declared them. `id` is the
/// normalized one. The server alone calls this, once it trusts the request.
pub fn channel_party(channel: &str, id: &str, name: &str) -> Value {
    json!({ "kind": "channel", "id": format!("{channel}:{id}"), "name": utf16_head(name, NAME_CAP) })
}

/// The row in the sender's chat that this message answers: one the running turn
/// was opened with, or had steered in, that came from the chat now written to.
/// Only the first message back answers it: the next ones are requests of their own.
fn reply_target(db: &Connection, from_session: &str, turn_row: &str, to_topic: &str, to_session: &str) -> rusqlite::Result<Option<String>> {
    // A row with a route is never compressed (`encode_col`): only plain ones are read.
    let mut rows = db.prepare(
        "SELECT id, blocks FROM messages WHERE session_key = ?1 AND role = 'user' AND sort_order >= (
           SELECT p.sort_order FROM messages t JOIN messages p ON p.id = t.parent_id WHERE t.id = ?2
         ) ORDER BY sort_order DESC",
    )?;
    let rows = rows.query_map([from_session, turn_row], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Sql>(1)?)))?.collect::<Result<Vec<_>, _>>()?;
    let target = rows.into_iter().find(|(_, blocks)| {
        let Sql::Text(text) = blocks else { return false };
        let blocks: Value = serde_json::from_str(text).unwrap_or(Value::Null);
        let from_there = |b: &Value| (b["kind"] == "agent-message" || b["kind"] == "steered") && b["route"]["from"]["topicId"] == to_topic;
        blocks.as_array().is_some_and(|list| list.iter().any(from_there))
    });
    let Some((target, _)) = target else { return Ok(None) };
    let answered = db
        .query_row(
            "SELECT 1 FROM messages WHERE session_key = ?1 AND role = 'user' AND typeof(blocks) = 'text' AND instr(blocks, ?2) > 0 LIMIT 1",
            [to_session, &format!("\"replyTo\":{}", Value::from(target.as_str()))],
            |_| Ok(()),
        )
        .optional()?;
    Ok(answered.is_none().then_some(target))
}

/// The assistant row a session's turn in flight is writing.
pub type LiveTurn<'a> = &'a dyn Fn(&str) -> Option<String>;

fn message_route(db: &Connection, turn_of: LiveTurn<'_>, sender: &Value, to_session: &str) -> rusqlite::Result<Value> {
    if sender["route"].is_object() {
        return Ok(sender["route"].clone());
    }
    let to = party_of_session(db, to_session)?;
    let from_key = sender["sessionKey"].as_str().filter(|k| !k.is_empty());
    let from = match (sender["party"].is_object(), from_key) {
        (true, _) => sender["party"].clone(),
        (false, Some(key)) => party_of_session(db, key)?,
        (false, None) => unknown_party(),
    };
    let source = sender["sourceMessageId"].as_str().map(str::to_string).or_else(|| turn_of(from_key?)).filter(|s| !s.is_empty());
    let reply_to = match (from_key, &source, to["topicId"].as_str()) {
        (Some(key), Some(row), Some(topic)) => reply_target(db, key, row, topic, to_session)?,
        _ => None,
    };
    let mut route = json!({ "from": from, "to": to });
    if let Some(source) = source {
        route["sourceMessageId"] = source.into();
    }
    if let Some(row) = reply_to {
        route["replyTo"] = row.into();
    }
    Ok(route)
}

/// What a chat request says of who sent it, before anything is read.
pub struct Asked<'a> {
    /// What the server pinned on the request, when it built it.
    pub declared: Option<&'a Value>,
    /// The session whose token the request carries (`provenSessionKey`).
    pub proven: Option<&'a str>,
    pub sent_by_agent: bool,
    /// The trusted sender of a channel turn who is not the owner ([`channel_party`]).
    pub channel: Option<Value>,
}

/// What the chat route knows about who sent this message, with the route worked
/// out now, while the sender's turn is still running. No route = a person wrote
/// it (or a wake with nothing to add). A request that carries a session's
/// credential is that session's, whatever channel it declares.
pub fn sender_of_request(db: &Connection, turn_of: LiveTurn<'_>, asked: Asked<'_>, to_session: &str) -> rusqlite::Result<Value> {
    let said = asked.declared.cloned().or_else(|| asked.channel.filter(|_| !asked.sent_by_agent).map(|party| json!({ "party": party })));
    let names = |s: &Value| s.get("sessionKey").is_some() || s["party"].is_object() || s["route"].is_object();
    let routed = asked.sent_by_agent || said.as_ref().is_some_and(names);
    let mut out = said.clone().unwrap_or_else(|| Value::Object(Map::new()));
    if routed {
        let sender = said.unwrap_or_else(|| json!({ "sessionKey": asked.proven }));
        out["route"] = message_route(db, turn_of, &sender, to_session)?;
    }
    Ok(out)
}

/// The sending end of a request a route received, when `claimed` is the session
/// its URL names and `proven` the one its token proves.
pub fn sender_of_session(proven: Option<&str>, claimed: &str, turn_of: LiveTurn<'_>) -> Value {
    let Some(key) = proven.filter(|key| *key == claimed) else { return json!({ "sessionKey": null }) };
    let mut sender = json!({ "sessionKey": key });
    if let Some(row) = turn_of(key) {
        sender["sourceMessageId"] = row.into();
    }
    sender
}

#[cfg(test)]
#[path = "message_route_tests.rs"]
mod tests;
