//! Unread counts, the media line of an answer, the transcript search, and the
//! lookups the attention store asks to the context.

use std::collections::HashMap;

use serde_json::{Map, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::topics::{self, json_of, sql_of};
use super::{truthy, Roots};
use crate::ports::{SilencePorts, TopicPorts, TranscriptPorts};

/// `loadUnread`: `{topicId: {lastReadAt, unreadCount}}`.
pub fn load_unread(db: &Connection) -> rusqlite::Result<Map<String, Value>> {
    let mut statement = db.prepare("SELECT topic_id, last_read_at, unread_count FROM unread")?;
    let found = statement
        .query_map([], |row| {
            let mut entry = Map::new();
            entry.insert("lastReadAt".into(), json_of(row.get_ref(1)?));
            entry.insert("unreadCount".into(), json_of(row.get_ref(2)?));
            Ok((row.get::<_, String>(0)?, Value::Object(entry)))
        })?
        .collect();
    found
}

/// `saveUnread`: the table becomes exactly `data`.
pub fn save_unread(db: &Connection, data: &Map<String, Value>) -> rusqlite::Result<()> {
    let transaction = db.unchecked_transaction()?;
    for id in load_unread(&transaction)?.keys().filter(|id| !data.contains_key(*id)) {
        transaction.execute("DELETE FROM unread WHERE topic_id = ?", [id])?;
    }
    for (id, entry) in data {
        transaction.execute(
            "INSERT OR REPLACE INTO unread (topic_id, last_read_at, unread_count) VALUES (?, ?, ?)",
            params![id, sql_of(&entry["lastReadAt"]), sql_of(&entry["unreadCount"])],
        )?;
    }
    transaction.commit()
}

/// `bumpUnread`: one more on one row; the new count.
pub fn bump_unread(db: &Connection, topic_id: &str, now_ms: i64) -> rusqlite::Result<i64> {
    db.query_row(
        "INSERT INTO unread (topic_id, last_read_at, unread_count) VALUES (?, ?, 1) ON CONFLICT(topic_id) DO UPDATE SET unread_count = unread_count + 1 RETURNING unread_count",
        params![topic_id, js::iso_time(now_ms)],
        |r| r.get(0),
    )
}

/// `saveUnreadEntries`: only these rows.
pub fn save_unread_entries(db: &Connection, entries: &Map<String, Value>) -> rusqlite::Result<()> {
    let transaction = db.unchecked_transaction()?;
    for (id, entry) in entries {
        transaction.execute(
            "INSERT INTO unread (topic_id, last_read_at, unread_count) VALUES (?, ?, ?) ON CONFLICT(topic_id) DO UPDATE SET last_read_at = excluded.last_read_at, unread_count = excluded.unread_count",
            params![id, sql_of(&entry["lastReadAt"]), sql_of(&entry["unreadCount"])],
        )?;
    }
    transaction.commit()
}

/// `unreadOf`.
pub fn unread_of(db: &Connection, topic_id: &str) -> rusqlite::Result<i64> {
    let count: Option<Option<i64>> = db.query_row("SELECT unread_count FROM unread WHERE topic_id = ?", [topic_id], |r| r.get(0)).optional()?;
    Ok(count.flatten().unwrap_or(0))
}

/// `unreadTopics`.
pub fn unread_topics(db: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut statement = db.prepare("SELECT topic_id FROM unread WHERE unread_count > 0")?;
    let found = statement.query_map([], |r| r.get(0))?.collect();
    found
}

/// `resetUnread`: zero, only where there was something.
pub fn reset_unread(db: &Connection, topic_id: &str, now_ms: i64) -> rusqlite::Result<()> {
    if unread_of(db, topic_id)? > 0 {
        let mut entry = Map::new();
        entry.insert(topic_id.into(), serde_json::json!({ "lastReadAt": js::iso_time(now_ms), "unreadCount": 0 }));
        save_unread_entries(db, &entry)?;
    }
    Ok(())
}

/// `describe` of a chat subject: `{name, silenced}`.
pub fn describe_topic(db: &Connection, ports: &dyn TopicPorts, silence: &dyn SilencePorts, topic_id: &str) -> rusqlite::Result<Value> {
    let topic = topics::topic_by_id(db, ports, topic_id)?;
    let name = topic.as_ref().map_or(Value::Null, |t| t["name"].clone());
    Ok(serde_json::json!({ "name": name, "silenced": silence.is_topic_silenced(db, topic.as_ref()) }))
}

/// `updateLastMessageWithMedia`: one `MEDIA:` line per file on the last answer.
pub fn update_last_message_with_media(db: &Connection, session_key: &str, media: &[String], row_id: Option<&str>) -> rusqlite::Result<()> {
    let read = |r: &topics_server_core::rusqlite::Row<'_>| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?));
    let found = match row_id.filter(|id| !id.is_empty()) {
        Some(id) => db.query_row("SELECT id, content FROM messages WHERE id = ? AND session_key = ? AND role = 'assistant'", [id, session_key], read),
        None => db.query_row("SELECT id, content FROM messages WHERE session_key = ? AND role = 'assistant' ORDER BY sort_order DESC LIMIT 1", [session_key], read),
    }
    .optional()?;
    if let Some((id, content)) = found {
        let lines: String = media.iter().map(|path| format!("\nMEDIA:{path}")).collect();
        db.execute("UPDATE messages SET content = ? WHERE id = ?", [content.unwrap_or_default() + &lines, id])?;
    }
    Ok(())
}

fn or(value: &Value, otherwise: Value) -> Value {
    if truthy(value) { value.clone() } else { otherwise }
}

fn hit(message_id: Value, session_key: &str, topic: &Value, fallback_name: Value, role: Value, content: Value, timestamp: Value) -> Value {
    let mut out = Map::new();
    out.insert("messageId".into(), message_id);
    out.insert("sessionKey".into(), Value::from(session_key));
    out.insert("topicId".into(), topic["id"].clone());
    out.insert("topicName".into(), or(&topic["name"], fallback_name));
    out.insert("topicIcon".into(), or(&topic["icon"], Value::from("MessageSquare")));
    out.insert("role".into(), role);
    out.insert("content".into(), content);
    out.insert("timestamp".into(), timestamp);
    Value::Object(out)
}

/// How `Array.join` writes one element.
fn joined(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => js::number(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Array(items)) => items.iter().map(|i| joined(Some(i))).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// `searchTranscripts`: the `messages` table, then the transcripts of before SQLite.
pub fn search_transcripts(db: &Connection, ports: &dyn TopicPorts, files: &dyn TranscriptPorts, roots: &Roots, query: &str, limit: f64) -> rusqlite::Result<Vec<Value>> {
    let mut results = Vec::new();
    let needle = query.to_lowercase();
    let data = topics::load_topics(db, ports, topics::Filter::default())?;
    let by_session: HashMap<&str, &Value> = data["topics"].as_object().into_iter().flatten().filter_map(|(_, t)| Some((t["sessionKey"].as_str()?, t))).collect();
    let full = |results: &Vec<Value>| results.len() as f64 >= limit;

    let escaped: String = query.chars().flat_map(|c| matches!(c, '\\' | '%' | '_').then_some('\\').into_iter().chain([c])).collect();
    // As Bun binds it: an integer when it is one.
    let bound = if limit.fract() == 0.0 { Value::from(limit as i64) } else { Value::from(limit) };
    let messages = || -> rusqlite::Result<Vec<[Value; 5]>> {
        let mut statement = db.prepare("SELECT id, session_key, role, content, timestamp FROM messages WHERE content LIKE ? ESCAPE '\\' ORDER BY timestamp DESC LIMIT ?")?;
        let found = statement
            .query_map(params![format!("%{escaped}%"), sql_of(&bound)], |r| {
                Ok([json_of(r.get_ref(0)?), json_of(r.get_ref(1)?), json_of(r.get_ref(2)?), json_of(r.get_ref(3)?), json_of(r.get_ref(4)?)])
            })?
            .collect();
        found
    };
    match messages() {
        Ok(rows) => {
            for [id, session, role, content, timestamp] in rows {
                let session = session.as_str().unwrap_or_default();
                let Some(topic) = by_session.get(session) else { continue };
                results.push(hit(id, session, topic, topic["name"].clone(), role, content, timestamp));
                if full(&results) {
                    return Ok(results);
                }
            }
        }
        Err(error) => eprintln!("[Search] messages table query failed: {error}"),
    }

    let store = match std::fs::read(roots.sessions.join("sessions.json")) {
        Ok(store) => store,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(results),
        Err(error) => {
            eprintln!("[Search] legacy sessions.json scan failed: {error}");
            return Ok(results);
        }
    };
    let store: Value = match serde_json::from_str(&String::from_utf8_lossy(&store)) {
        Ok(store) => store,
        Err(error) => {
            eprintln!("[Search] legacy sessions.json scan failed: {error}");
            return Ok(results);
        }
    };
    for (session, entry) in store.as_object().into_iter().flatten() {
        // The id becomes a file name: nothing that could leave the folder.
        let Some(id) = entry["sessionId"].as_str().filter(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')) else { continue };
        let Some(topic) = by_session.get(session.as_str()).filter(|_| session.starts_with("topic:")) else { continue };
        let Some(text) = files.read_transcript_jsonl(&roots.sessions.join(format!("{id}.jsonl"))) else { continue };
        for line in text.split('\n').filter(|l| !l.is_empty()) {
            let Ok(record) = serde_json::from_str::<Value>(line) else { continue };
            let message = &record["message"];
            if record["type"] != "message" || !(message.is_object() || message.is_array()) {
                continue;
            }
            if message["role"] != "user" && message["role"] != "assistant" {
                continue;
            }
            let content = match &message["content"] {
                Value::String(s) => s.clone(),
                Value::Array(parts) => parts.iter().filter(|c| c["type"] == "text").map(|c| joined(c.get("text"))).collect::<Vec<_>>().join("\n"),
                _ => String::new(),
            };
            if content.to_lowercase().contains(&needle) {
                let mut found = hit(Value::Null, session, topic, Value::from(session.as_str()), message["role"].clone(), Value::from(content), or(&record["timestamp"], Value::Null));
                found["topicId"] = or(&topic["id"], Value::Null);
                results.push(found);
                if full(&results) {
                    return Ok(results);
                }
            }
        }
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_the_attention_store_asks() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE unread (topic_id TEXT PRIMARY KEY, last_read_at TEXT, unread_count INTEGER)").unwrap();
        assert_eq!(bump_unread(&db, "a", 0).unwrap(), 1);
        assert_eq!((unread_of(&db, "a").unwrap(), unread_of(&db, "b").unwrap()), (1, 0));
        assert_eq!(unread_topics(&db).unwrap(), ["a"]);
        reset_unread(&db, "a", 1_000).unwrap();
        reset_unread(&db, "b", 1_000).unwrap();
        let all = load_unread(&db).unwrap();
        assert_eq!(all["a"], serde_json::json!({ "lastReadAt": "1970-01-01T00:00:01.000Z", "unreadCount": 0 }));
        assert!(!all.contains_key("b"));
    }
}
