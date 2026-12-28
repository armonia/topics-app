//! `server/routes/session-peers.ts`: the other end of a message between sessions
//! (CHAT-AGENTMSG-04).
//!
//! `GET /api/session-peers?topics=…&agents=…`: what each end is today, so a row
//! never offers a link to a chat that is gone. An id nothing answers for is `null`.
//!
//! `GET /api/session-peers/received?from=…&to=…&text=…`: the rows chat `from` wrote
//! in chat `to`, newest first, so a message opens on the exact row it became.

use rusqlite::{params, params_from_iter, Connection};
use serde_json::{json, Map, Value};

use crate::topics::js;

const MAX_IDS: usize = 200;
const MAX_ROWS: usize = 200;
/// How much of the text tells two messages of the same turn apart.
const TEXT_PREFIX: usize = 200;

fn ids_of(list: &str) -> Vec<&str> {
    let mut ids: Vec<&str> = Vec::new();
    for id in list.split(',').filter(|id| !id.is_empty()) {
        if ids.len() < MAX_IDS && !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids
}

/// Every id with what `sql` finds for it, `null` for the ones it does not.
fn found(db: &Connection, ids: &[&str], sql: &str, peer: impl Fn(&rusqlite::Row<'_>) -> rusqlite::Result<Value>) -> rusqlite::Result<Value> {
    let mut out: Map<String, Value> = ids.iter().map(|id| (id.to_string(), Value::Null)).collect();
    if !ids.is_empty() {
        let mut query = db.prepare(&format!("{sql} IN ({})", vec!["?"; ids.len()].join(",")))?;
        let rows = query.query_map(params_from_iter(ids), |r| Ok((r.get::<_, String>(0)?, peer(r)?)))?;
        for row in rows {
            let (id, peer) = row?;
            out.insert(id, peer);
        }
    }
    Ok(Value::Object(out))
}

/// `name`, `archived`, and the chat and the project when there is one.
fn peer(name: String, archived: Option<i64>, topic: Option<String>, project: Option<String>) -> Value {
    let mut out = json!({ "name": name, "archived": archived == Some(1) });
    for (key, value) in [("topicId", topic), ("projectPath", project)] {
        if let Some(value) = value.filter(|v| !v.is_empty()) {
            out[key] = value.into();
        }
    }
    out
}

/// `{topics, agents}`, each by id. A sub-agent has the name its parent gave it.
pub fn session_peers(db: &Connection, topics: &str, agents: &str) -> rusqlite::Result<Value> {
    let chats = found(db, &ids_of(topics), "SELECT id, name, project_path, archived FROM topics WHERE id", |r| {
        Ok(peer(r.get(1)?, r.get(3)?, r.get(0)?, r.get(2)?))
    })?;
    let children = "SELECT s.id, s.name, t.id, t.project_path, t.archived FROM subagents s LEFT JOIN topics t ON t.session_key = s.session_key WHERE s.id";
    let agents = found(db, &ids_of(agents), children, |r| Ok(peer(r.get(1)?, r.get(4)?, r.get(2)?, r.get(3)?)))?;
    Ok(json!({ "topics": chats, "agents": agents }))
}

/// `{rows}`, read from the route the server stored on each row, never from its words.
pub fn received_rows(db: &Connection, from: &str, to: &str, text: &str) -> rusqlite::Result<Value> {
    let prefix = js::utf16_slice(js::trim(text), TEXT_PREFIX);
    let mut query = db.prepare(&format!(
        "SELECT m.id, m.blocks, m.timestamp, trim(m.content) FROM messages m JOIN topics t ON t.session_key = m.session_key
          WHERE t.id = ?1 AND m.role = 'user' AND typeof(m.blocks) = 'text' AND instr(m.blocks, ?2) > 0
          ORDER BY m.sort_order DESC LIMIT {MAX_ROWS}"
    ))?;
    let rows = query.query_map(params![to, Value::from(from).to_string()], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<String>>(3)?.unwrap_or_default()))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, blocks, at, content) = row?;
        let blocks: Value = serde_json::from_str(&blocks).unwrap_or(Value::Null);
        let Some(route) = blocks.as_array().into_iter().flatten().map(|b| &b["route"]).find(|r| r["from"]["topicId"] == from) else { continue };
        let mut row = json!({ "id": id, "at": at, "sameText": !prefix.is_empty() && content.starts_with(&*prefix) });
        for key in ["sourceMessageId", "replyTo"] {
            if let Some(value) = route[key].as_str().filter(|v| !v.is_empty()) {
                row[key] = value.into();
            }
        }
        out.push(row);
    }
    Ok(json!({ "rows": out }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bench() -> Connection {
        let db = Connection::open_in_memory().expect("memory database");
        db.execute_batch(
            "CREATE TABLE topics (id TEXT, name TEXT, session_key TEXT, project_path TEXT, archived INTEGER);
             CREATE TABLE subagents (id TEXT, name TEXT, session_key TEXT);
             CREATE TABLE messages (id TEXT, session_key TEXT, role TEXT, content TEXT, timestamp TEXT, sort_order INTEGER, blocks TEXT);
             INSERT INTO topics VALUES ('peer-from', 'Design', 'topic:peer-from', NULL, 0), ('peer-to', 'Closed', 'topic:peer-to', '/p', 1);
             INSERT INTO subagents VALUES ('s1', 'Reviewer', 'topic:peer-from'), ('s2', 'Scout', NULL);",
        )
        .expect("fixture");
        db
    }

    #[test]
    fn the_other_end_is_known_today_archived_or_gone() {
        assert_eq!(
            session_peers(&bench(), "peer-to,never-was,peer-to,", "nobody,s1,s2").expect("peers"),
            json!({
                "topics": { "peer-to": { "topicId": "peer-to", "name": "Closed", "archived": true, "projectPath": "/p" }, "never-was": null },
                "agents": { "nobody": null, "s1": { "topicId": "peer-from", "name": "Reviewer", "archived": false }, "s2": { "name": "Scout", "archived": false } },
            })
        );
    }

    #[test]
    fn a_message_opens_on_the_exact_row_it_became() {
        let db = bench();
        let add = |id: &str, order: i64, from: &str, text: &str| {
            let route = json!({ "from": { "kind": "chat", "topicId": from }, "to": { "topicId": "peer-to" }, "sourceMessageId": "turn-1" });
            let blocks = json!([{ "kind": "agent-message", "route": route }]).to_string();
            db.execute("INSERT INTO messages VALUES (?1, 'topic:peer-to', 'user', ?2, 't', ?3, ?4)", params![id, text, order, blocks]).expect("row");
        };
        add("first", 1, "peer-from", "first of two");
        add("second", 2, "peer-from", " second of two");
        // It names the chat in its words only.
        add("other", 3, "elsewhere", "second");
        db.execute("INSERT INTO messages VALUES ('typed', 'topic:peer-to', 'user', '\"peer-from\"', 't', 4, NULL)", []).expect("row");
        let row = |id: &str, same: bool| json!({ "id": id, "at": "t", "sameText": same, "sourceMessageId": "turn-1" });
        assert_eq!(received_rows(&db, "peer-from", "peer-to", " second").expect("rows"), json!({ "rows": [row("second", true), row("first", false)] }));
        assert_eq!(received_rows(&db, "peer-from", "peer-to", "").expect("rows")["rows"][0]["sameText"], false);
    }
}
