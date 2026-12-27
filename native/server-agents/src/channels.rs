//! What the channel bridge recorded, read from its database
//! (`routes/agent-channels.ts`, `services/agent-activity.ts`,
//! `services/channel-place.ts`, `agents/stopped-log.ts`). Every function takes a
//! read-only connection and answers what Bun answers, errors included: a query
//! that fails is an empty result.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use rusqlite::types::{ToSql, ValueRef};
use rusqlite::Connection;
use serde_json::{json, Map, Value};

use crate::js;

const DAY_MS: i64 = 86_400_000;

/// `<channel>:<account>:<chat> <sender>`: what `log.detail` starts with.
static DETAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([^:]+):([^:]+):(\S+)\s+(\S+)").expect("a pattern of this file"));

pub(crate) type Row = Map<String, Value>;

/// The rows of a query, each column under its name, typed as `bun:sqlite` types it.
pub(crate) fn rows(db: &Connection, sql: &str, params: &[&dyn ToSql]) -> rusqlite::Result<Vec<Row>> {
    let mut statement = db.prepare(sql)?;
    let names: Vec<String> = statement.column_names().map(str::to_string).collect();
    let mut found = statement.query(params)?;
    let mut out = Vec::new();
    while let Some(row) = found.next()? {
        let mut object = Row::new();
        for (i, name) in names.iter().enumerate() {
            let value = match row.get_ref(i)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => Value::from(n),
                ValueRef::Real(f) => js::value(f),
                ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
                ValueRef::Blob(b) => Value::from(b.to_vec()),
            };
            object.insert(name.clone(), value);
        }
        out.push(object);
    }
    Ok(out)
}

pub(crate) fn get<'a>(row: &'a Row, key: &str) -> &'a Value {
    row.get(key).unwrap_or(&Value::Null)
}

pub(crate) fn text(row: &Row, key: &str) -> String {
    js::string(Some(get(row, key)))
}

pub(crate) fn truthy(row: &Row, key: &str) -> bool {
    js::truthy(Some(get(row, key)))
}

pub(crate) fn columns(db: &Connection, table: &str) -> rusqlite::Result<HashSet<String>> {
    Ok(rows(db, &format!("PRAGMA table_info({table})"), &[])?.iter().map(|r| text(r, "name")).collect())
}

fn has_table(db: &Connection, table: &str) -> rusqlite::Result<bool> {
    Ok(!rows(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", &[&table])?.is_empty())
}

fn opened_threads(db: &Connection) -> rusqlite::Result<Vec<Row>> {
    if !has_table(db, "threads")? {
        return Ok(Vec::new());
    }
    rows(db, "SELECT chat, thread, title, link, card FROM threads ORDER BY rowid", &[])
}

/// The last title of every chat and of every thread inside it.
pub fn titles(db: &Connection) -> Value {
    Value::Object(titles_map(db).unwrap_or_default())
}

const TITLED: &str = "json_extract(meta, '$.chat_title') <> ''";

fn titles_map(db: &Connection) -> Option<Row> {
    let mut out = Row::new();
    let has_thread = columns(db, "turns").ok()?.contains("thread");
    let chats = rows(db, &format!("SELECT chat, json_extract(meta, '$.chat_title') AS title FROM turns WHERE id IN (SELECT max(id) FROM turns WHERE {TITLED} GROUP BY chat)"), &[]).ok()?;
    for r in &chats {
        if truthy(r, "title") {
            out.insert(text(r, "chat"), get(r, "title").clone());
        }
    }
    if !has_thread {
        return Some(out);
    }
    // The bare chat prefers its own un-threaded turns over a thread's title.
    let bare = rows(db, &format!("SELECT chat, json_extract(meta, '$.chat_title') AS title FROM turns WHERE (thread IS NULL OR thread = '') AND id IN (SELECT max(id) FROM turns WHERE {TITLED} AND (thread IS NULL OR thread = '') GROUP BY chat)"), &[]).ok()?;
    for r in &bare {
        if truthy(r, "title") {
            out.insert(text(r, "chat"), get(r, "title").clone());
        }
    }
    let threads = rows(db, &format!("SELECT chat, thread, json_extract(meta, '$.chat_title') AS title FROM turns WHERE thread IS NOT NULL AND thread <> '' AND id IN (SELECT max(id) FROM turns WHERE {TITLED} AND thread IS NOT NULL AND thread <> '' GROUP BY chat, thread)"), &[]).ok()?;
    for r in &threads {
        if truthy(r, "title") {
            out.insert(format!("{}:{}", text(r, "chat"), text(r, "thread")), get(r, "title").clone());
        }
    }
    // Threads the bridge opened itself have a title before anyone answers in them.
    for r in &opened_threads(db).ok()? {
        let slot = out.entry(format!("{}:{}", text(r, "chat"), text(r, "thread"))).or_insert(Value::Null);
        if slot.is_null() {
            *slot = get(r, "title").clone();
        }
    }
    // A thread says the channel it lives in.
    let keys: Vec<String> = js::entries(&out).into_iter().map(|(k, _)| k.clone()).collect();
    for key in keys {
        let mut parts = key.split(':');
        let (chat, thread) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        if thread.is_empty() {
            continue;
        }
        let Some(parent) = out.get(chat).filter(|p| js::truthy(Some(p))).cloned() else { continue };
        let Some(own) = out.get(&key) else { continue };
        if *own == parent {
            continue;
        }
        // Bun throws on a title that is not text, and answers no titles at all.
        let own = own.as_str()?;
        let parent = js::string(Some(&parent));
        if !own.starts_with(&format!("{parent} \u{203a} ")) {
            let joined = format!("{parent} \u{203a} {}", own.strip_prefix('#').unwrap_or(own));
            out.insert(key, Value::from(joined));
        }
    }
    Some(out)
}

/// The threads tied to a card, by full id or 8-character prefix.
pub fn card_threads(db: &Connection, card: &str) -> Value {
    let all = opened_threads(db).unwrap_or_default();
    let mut out = Vec::new();
    for t in all {
        if !truthy(&t, "card") {
            continue;
        }
        let tied = text(&t, "card");
        if !card.starts_with(&tied) {
            // Bun calls `startsWith` on the column: not text, not an answer.
            let Some(own) = get(&t, "card").as_str() else { return json!([]) };
            if !own.starts_with(card) {
                continue;
            }
        }
        out.push(Value::Object(t));
    }
    Value::Array(out)
}

/// `server > channel > thread` of every chat, keyed by raw id.
pub fn places(db: &Connection) -> Value {
    let mut out = Row::new();
    let _ = fill_places(db, &mut out);
    Value::Object(out)
}

fn fill_places(db: &Connection, out: &mut Row) -> Option<()> {
    let mut all = rows(db, "SELECT chat, thread, json_extract(meta, '$.chat_title') AS title, json_extract(meta, '$.guild_title') AS guild FROM turns WHERE id IN (SELECT max(id) FROM turns WHERE json_extract(meta, '$.chat_title') <> '' GROUP BY chat, coalesce(thread, ''))", &[]).ok()?;
    let mut parents: HashMap<String, (Value, Value)> = HashMap::new();
    for r in &all {
        if !truthy(r, "thread") && truthy(r, "title") {
            parents.insert(get(r, "chat").to_string(), (get(r, "title").clone(), get(r, "guild").clone()));
        }
    }
    if has_table(db, "threads").ok()? {
        all.extend(rows(db, "SELECT chat, thread, title FROM threads", &[]).ok()?);
    }
    for r in &all {
        let parent = parents.get(&get(r, "chat").to_string());
        let server = [Some(get(r, "guild")), parent.map(|p| &p.1)].into_iter().flatten().find(|v| js::truthy(Some(v)));
        let threaded = truthy(r, "thread");
        let mut place = Row::new();
        if let Some(server) = server {
            place.insert("server".into(), server.clone());
        }
        if let (Some(parent), true) = (parent, threaded) {
            let title = parent.0.as_str()?;
            place.insert("channel".into(), Value::from(title.strip_prefix('#').unwrap_or(title)));
        }
        if threaded && truthy(r, "title") {
            let title = get(r, "title").as_str()?;
            place.insert("thread".into(), Value::from(title.strip_prefix('#').unwrap_or(title)));
        }
        if !place.is_empty() {
            let key = if threaded { format!("{}:{}", text(r, "chat"), text(r, "thread")) } else { text(r, "chat") };
            out.insert(key, Value::Object(place));
        }
    }
    Some(())
}

/// A turn's field: the real column when the table has one, else the key inside `meta`.
fn field(columns: &HashSet<String>, name: &str) -> String {
    if columns.contains(name) {
        name.to_string()
    } else {
        format!("json_extract(meta, '$.{name}')")
    }
}

/// One count per agent and channel over the last `days`.
pub fn activity(db: &Connection, days: i64, now_ms: i64) -> Value {
    Value::Array(activity_rows(db, days, now_ms).unwrap_or_default())
}

fn activity_rows(db: &Connection, days: i64, now_ms: i64) -> Option<Vec<Value>> {
    let columns = columns(db, "turns").ok()?;
    if !columns.contains("meta") {
        return Some(Vec::new());
    }
    let [channel, status, created, error] = ["channel", "status", "created", "error"].map(|n| field(&columns, n));
    let sql = format!("SELECT coalesce(json_extract(meta, '$.agent'), 'main') AS agent, coalesce({channel}, '-') AS channel, {status} AS status, {error} AS error, {created} AS created FROM turns WHERE {created} >= ? ORDER BY {created}");
    let since = now_ms - days * DAY_MS;
    struct Count {
        agent: Value,
        channel: Value,
        handled: u64,
        failed: u64,
        quota: u64,
        merged: u64,
        last_error: Value,
    }
    let mut order: Vec<Count> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for r in rows(db, &sql, &[&since]).ok()? {
        let key = format!("{}\u{0}{}", text(&r, "agent"), text(&r, "channel"));
        let index = *at.entry(key).or_insert_with(|| {
            order.push(Count { agent: get(&r, "agent").clone(), channel: get(&r, "channel").clone(), handled: 0, failed: 0, quota: 0, merged: 0, last_error: Value::Null });
            order.len() - 1
        });
        let count = &mut order[index];
        count.handled += 1;
        match get(&r, "status").as_str() {
            Some("failed") => count.failed += 1,
            Some("quota") => count.quota += 1,
            Some("unito") => count.merged += 1,
            _ => {}
        }
        if truthy(&r, "error") {
            count.last_error = Value::from(js::head(&text(&r, "error"), 300));
        }
    }
    order.sort_by_key(|count| std::cmp::Reverse(count.handled));
    Some(order.into_iter().map(|c| json!({ "agent": c.agent, "channel": c.channel, "handled": c.handled, "failed": c.failed, "quota": c.quota, "merged": c.merged, "lastError": c.last_error })).collect())
}

/// The newest turns of the last `days`, newest first.
pub fn turns(db: &Connection, days: i64, now_ms: i64) -> Value {
    Value::Array(turn_rows(db, days, now_ms).unwrap_or_default())
}

fn state(status: &Value) -> &'static str {
    match status.as_str() {
        Some("pending") => "working",
        Some("failed") => "failed",
        _ => "done",
    }
}

fn turn_rows(db: &Connection, days: i64, now_ms: i64) -> Option<Vec<Value>> {
    let columns = columns(db, "turns").ok()?;
    if !columns.contains("meta") {
        return Some(Vec::new());
    }
    let [channel, status, created, chat] = ["channel", "status", "created", "chat"].map(|n| field(&columns, n));
    let words = if columns.contains("text") { "substr(text, 1, 160)" } else { "NULL" };
    let sql = format!("SELECT coalesce(json_extract(meta, '$.agent'), 'main') AS agent, coalesce({channel}, '-') AS channel, {chat} AS chat, json_extract(meta, '$.chat_title') AS title, {status} AS status, json_extract(meta, '$.error') AS error, {created} AS created, {words} AS text, json_extract(meta, '$.sender_name') AS sender FROM turns WHERE {created} >= ? ORDER BY {created} DESC LIMIT 200");
    let since = now_ms - days * DAY_MS;
    let found = rows(db, &sql, &[&since]).ok()?;
    let string_or_null = |r: &Row, key: &str, keep: bool| if keep { Value::from(text(r, key)) } else { Value::Null };
    Some(found.iter().map(|r| {
        let error = if truthy(r, "error") { Value::from(js::head(&text(r, "error"), 300)) } else { Value::Null };
        json!({
            "agent": get(r, "agent"),
            "channel": get(r, "channel"),
            "chat": string_or_null(r, "chat", !get(r, "chat").is_null()),
            "title": string_or_null(r, "title", truthy(r, "title")),
            "state": state(get(r, "status")),
            "created": js::value(js::to_number(Some(get(r, "created")))),
            "error": error,
            "text": string_or_null(r, "text", truthy(r, "text")),
            "sender": string_or_null(r, "sender", truthy(r, "sender")),
        })
    }).collect())
}

/// The latest inbound messages of one chat, oldest first.
pub fn messages(db: &Connection, chat: &str, limit: f64) -> Value {
    Value::Array(message_rows(db, chat, limit).unwrap_or_default())
}

fn message_rows(db: &Connection, chat: &str, limit: f64) -> Option<Vec<Value>> {
    if chat.is_empty() {
        return Some(Vec::new());
    }
    let limit = limit.clamp(1.0, 200.0);
    // A fractional limit is a type mismatch for SQLite, in Bun too.
    let whole = limit as i64;
    let bound: &dyn ToSql = if limit.fract() == 0.0 { &whole } else { &limit };
    let found = rows(db, "SELECT id, thread, text, status, created, json_extract(meta, '$.sender_name') AS sender FROM turns WHERE chat = ? ORDER BY id DESC LIMIT ?", &[&chat, bound]).ok()?;
    Some(found.iter().rev().map(|r| json!({
        "id": get(r, "id"),
        "thread": if truthy(r, "thread") { get(r, "thread").clone() } else { Value::Null },
        "text": js::head(&text(r, "text"), 2000),
        "state": state(get(r, "status")),
        "created": js::value(js::to_number(Some(get(r, "created")))),
        "sender": if truthy(r, "sender") { Value::from(text(r, "sender")) } else { Value::Null },
    })).collect())
}

pub struct StoppedQuery {
    pub agent: Option<String>,
    pub reason: Option<String>,
    pub page: f64,
    pub page_size: f64,
}

/// The turns the engine stopped before replying, one page. `db` is `None` when
/// there is no database; `owner` names the agent of an account.
pub fn stopped(db: Option<&Connection>, owner: Option<&dyn Fn(&str) -> String>, query: &StoppedQuery) -> Value {
    let page = query.page.max(1.0);
    let size = query.page_size.clamp(1.0, 100.0);
    let (found, total) = db.zip(owner).and_then(|(db, owner)| stopped_rows(db, owner, query)).map_or((Vec::new(), 0), |all| {
        let total = all.len();
        let start = ((page - 1.0) * size).min(total as f64) as usize;
        let end = ((page - 1.0) * size + size).min(total as f64) as usize;
        (all.into_iter().skip(start).take(end.saturating_sub(start)).collect(), total)
    });
    json!({ "rows": found, "total": total, "page": js::value(page), "pageSize": js::value(size) })
}

fn stopped_rows(db: &Connection, owner: &dyn Fn(&str) -> String, query: &StoppedQuery) -> Option<Vec<Value>> {
    if !has_table(db, "log").ok()? {
        return None;
    }
    let columns = columns(db, "log").ok()?;
    if !columns.contains("what") || !columns.contains("t") {
        return None;
    }
    let mut sql = String::from("SELECT t, what, detail FROM log WHERE what LIKE 'fermato:%'"); // allow-italian: literal engine values
    let wanted = query.reason.as_ref().map(|r| format!("fermato:{r}")); // allow-italian: literal engine values
    let mut params: Vec<&dyn ToSql> = Vec::new();
    if let Some(wanted) = &wanted {
        sql.push_str(" AND what = ?");
        params.push(wanted);
    }
    sql.push_str(" ORDER BY t DESC");
    let mut out = Vec::new();
    for r in rows(db, &sql, &params).ok()? {
        let written = get(&r, "detail").as_str().map(str::to_string).unwrap_or_else(|| if get(&r, "detail").is_null() { String::new() } else { text(&r, "detail") });
        let parsed = DETAIL.captures(&written);
        let agent = parsed.as_ref().map(|m| owner(&m[2])).unwrap_or_default();
        if query.agent.as_ref().is_some_and(|a| *a != agent) {
            continue;
        }
        let what = text(&r, "what");
        out.push(json!({
            "created": js::value(js::to_number(Some(get(&r, "t")))),
            "chat": parsed.as_ref().map(|m| m[3].to_string()).unwrap_or_default(),
            "channel": parsed.as_ref().map(|m| m[1].to_string()),
            "agent": agent,
            "reason": what.strip_prefix("fermato:").unwrap_or(&what), // allow-italian: literal engine values
        }));
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE threads (chat TEXT, thread TEXT, title TEXT, link TEXT, card TEXT);
             CREATE TABLE turns (id INTEGER PRIMARY KEY, chat TEXT, thread TEXT, meta TEXT, text TEXT, status TEXT, created INTEGER);
             INSERT INTO threads VALUES ('1001','2002','#Thread','l','c0c0c0c0');
             INSERT INTO turns (chat, meta, text, status, created) VALUES ('1001','{\"chat_title\":\"#room\",\"guild_title\":\"Guild\"}','hi','pending',10);",
        )
        .unwrap();
        db
    }

    #[test]
    fn a_thread_names_its_channel_and_index_keys_come_first() {
        let db = db();
        assert_eq!(js::stringify(&titles(&db)), "{\"1001\":\"#room\",\"1001:2002\":\"#room \u{203a} Thread\"}");
        assert_eq!(js::stringify(&places(&db)), r#"{"1001":{"server":"Guild"},"1001:2002":{"server":"Guild","channel":"room","thread":"Thread"}}"#);
    }

    #[test]
    fn a_card_is_matched_by_prefix_either_way() {
        let db = db();
        assert_eq!(card_threads(&db, "c0c0c0c0-1111").as_array().map(Vec::len), Some(1));
        assert_eq!(card_threads(&db, "c0c0").as_array().map(Vec::len), Some(1));
        assert_eq!(card_threads(&db, "other"), json!([]));
    }

    #[test]
    fn a_missing_column_is_an_empty_answer() {
        let db = db();
        assert_eq!(messages(&db, "1001", 50.0).as_array().map(Vec::len), Some(1));
        assert_eq!(messages(&db, "1001", 1.5), json!([]));
        let bare = Connection::open_in_memory().unwrap();
        assert_eq!(activity(&bare, 7, 0), json!([]));
        assert_eq!(turns(&bare, 7, 0), json!([]));
    }
}
