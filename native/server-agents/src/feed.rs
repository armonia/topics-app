//! The channels of a project as the column and the reading take them from the
//! channel service's own file, read-only (`server/services/channel-feed.ts`).
//!
//! `turns` keeps every message received; `chat_log` keeps both sides, answers
//! included, for a couple of days. A service with neither gives nothing.

use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;

use regex::{NoExpand, Regex};
use rusqlite::types::ToSql;
use rusqlite::Connection;
use serde_json::{json, Value};
use topics_server_core::open_channels_db;

use crate::channels::{columns, get, rows, text, truthy, Row};
use crate::js;

const ARRIVALS_MAX: usize = 99;
const LINES_MAX: usize = 200;
/// Two agents that hear the same channel both log a message, a moment apart.
const SAME_MS: f64 = 5_000.0;
/// How far apart the log and the register can date the same message.
const LOGGED_MS: f64 = 5.0 * 60_000.0;
/// The name the service signs its own notices with.
const SERVICE_NAME: &str = "Sistema"; // allow-italian: the channel service's wire value
const SERVICES: [&str; 4] = ["discord", "whatsapp", "telegram", "slack"];

/// `Ada`, `Ada (999) bot`, `Ada (1) owner`.
static SIGNATURE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([^\n\r\x{2028}\x{2029}]*?) \([^()]*\)( [0-9A-Za-z_]+)?$").expect("a pattern of this file"));
static LAST_SEGMENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/[^/]+/?$").expect("a pattern of this file"));

#[derive(Clone, Debug, PartialEq)]
pub struct Facts {
    pub service: String,
    pub last: f64,
    pub state: Option<&'static str>,
    pub arrivals: Vec<f64>,
}

/// `Number(value) || 0`.
fn number(row: &Row, key: &str) -> f64 {
    let n = js::to_number(Some(get(row, key)));
    if n.is_nan() {
        0.0
    } else {
        n
    }
}

fn open(path: &Path) -> rusqlite::Result<Option<Connection>> {
    if path.exists() {
        open_channels_db(path).map(Some)
    } else {
        Ok(None)
    }
}

/// `None`: the file is not there or cannot be read, which is not the same as a quiet channel.
pub fn facts(path: &Path, chats: &[&str]) -> Option<HashMap<String, Facts>> {
    read_facts(path, chats).unwrap_or_else(|error| {
        eprintln!("[channel-feed] the channel service's file cannot be read: {error}");
        None
    })
}

fn read_facts(path: &Path, chats: &[&str]) -> rusqlite::Result<Option<HashMap<String, Facts>>> {
    let Some(db) = open(path)? else { return Ok(None) };
    let turns = columns(&db, "turns")?;
    if !turns.contains("chat") || !turns.contains("created") {
        return Ok(None);
    }
    let status = if turns.contains("status") { "status" } else { "'done'" };
    let kind = if turns.contains("chat_type") { "coalesce(chat_type, '')" } else { "''" };
    let some = vec!["?"; chats.len()].join(",");
    let bound: Vec<&dyn ToSql> = chats.iter().map(|chat| chat as &dyn ToSql).collect();
    // One pass for all of them: a query per channel reads the whole table each time.
    let sql = format!(
        "SELECT chat, channel, created, {status} AS status, {kind} AS kind, coalesce(json_extract(meta, '$.owner'), 0) AS own \
         FROM turns WHERE chat IN ({some}) ORDER BY id"
    );
    let found = rows(&db, &sql, &bound)?;
    let mut answered: HashMap<String, f64> = HashMap::new();
    if columns(&db, "chat_log")?.contains("t") {
        let sql = format!("SELECT chat, max(t) AS t FROM chat_log WHERE chat IN ({some}) GROUP BY chat");
        answered.extend(rows(&db, &sql, &bound)?.iter().map(|r| (text(r, "chat"), number(r, "t"))));
    }
    let mut out: HashMap<String, Facts> = HashMap::new();
    for r in &found {
        let (chat, created) = (text(r, "chat"), number(r, "created"));
        let said = answered.get(&chat).copied().unwrap_or(0.0);
        let fact = out.entry(chat).or_insert_with(|| Facts { service: String::new(), last: 0.0, state: None, arrivals: Vec::new() });
        if created > 0.0 && get(r, "kind") != "cron" && !truthy(r, "own") {
            fact.arrivals.push(created);
        }
        let channel = get(r, "channel").as_str().unwrap_or("");
        fact.service = channel.split(':').next().unwrap_or("").to_string();
        fact.last = created.max(said);
        fact.state = match get(r, "status").as_str() {
            Some("pending") => Some("working"),
            Some("failed") => Some("failed"),
            _ => None,
        };
    }
    for fact in out.values_mut() {
        let old = fact.arrivals.len().saturating_sub(ARRIVALS_MAX);
        fact.arrivals.drain(..old);
    }
    Ok(Some(out))
}

/// What moves when a message arrives, an answer goes out or a turn ends. Empty: nothing to read.
pub fn signature(path: &Path) -> String {
    read_signature(path).unwrap_or_default()
}

fn read_signature(path: &Path) -> rusqlite::Result<String> {
    let Some(db) = open(path)? else { return Ok(String::new()) };
    let turns = columns(&db, "turns")?;
    if !turns.contains("id") {
        return Ok(String::new());
    }
    let last: i64 = db.query_row("SELECT coalesce(max(id), 0) FROM turns", [], |r| r.get(0))?;
    let open: String = if turns.contains("status") {
        let sql = "SELECT coalesce(group_concat(id), '') FROM turns WHERE id > ? AND status = 'pending'";
        db.query_row(sql, [last - 500], |r| r.get(0))?
    } else {
        String::new()
    };
    let said: i64 = if columns(&db, "chat_log")?.contains("t") {
        db.query_row("SELECT coalesce(max(rowid), 0) FROM chat_log", [], |r| r.get(0))?
    } else {
        0
    };
    Ok(format!("{last}|{open}|{said}"))
}

/// The service says in words what is wrong: it is about the services it names,
/// or about all of them. `trouble` is `None` when it is well or not installed.
pub fn is_down(service: &str, trouble: Option<&str>) -> bool {
    let Some(words) = trouble.map(str::to_lowercase) else { return false };
    let mut named = SERVICES.iter().filter(|name| words.contains(**name)).peekable();
    named.peek().is_none() || named.any(|name| *name == service)
}

/// The name a person reads, and what the rest of the signature says of it.
fn signed(who: &str) -> (&str, &'static str) {
    match SIGNATURE.captures(who) {
        None => (who, if who == SERVICE_NAME { "service" } else { "agent" }),
        Some(m) => {
            let bot = m.get(2).is_some_and(|rest| rest.as_str() == " bot");
            (m.get(1).map_or("", |name| name.as_str()), if bot { "agent" } else { "person" })
        }
    }
}

fn thread(row: &Row) -> Value {
    if truthy(row, "thread") {
        get(row, "thread").clone()
    } else {
        Value::Null
    }
}

/// `encodeURIComponent`.
fn encoded(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

struct Line {
    t: f64,
    text: String,
    value: Value,
}

/// One channel, oldest first: both sides as far back as the answers are kept,
/// before that what was received. `None`: it cannot be read, which is not an
/// empty channel. `answering` is the agent's id.
pub fn conversation(path: &Path, chat: &str) -> Option<Value> {
    read_conversation(path, chat).unwrap_or_else(|error| {
        eprintln!("[channel-feed] this channel cannot be read: {error}");
        None
    })
}

fn read_conversation(path: &Path, chat: &str) -> rusqlite::Result<Option<Value>> {
    let Some(db) = open(path)? else { return Ok(None) };
    let turns = columns(&db, "turns")?;
    let logged = log_lines(&db, chat)?;
    let answers_from = logged.first().map(|line| line.t);
    let mut all = received_lines(&db, chat, turns.contains("chat_type"), &logged)?;
    all.extend(logged);
    all.sort_by(|a, b| a.t.total_cmp(&b.t));
    let old = all.len().saturating_sub(LINES_MAX);
    let lines: Vec<Value> = all.into_iter().skip(old).map(|line| line.value).collect();

    let mut answering = Value::Null;
    if turns.contains("status") {
        let sql = "SELECT status, json_extract(meta, '$.agent') AS agent FROM turns WHERE chat = ? ORDER BY id DESC LIMIT 1";
        if let Some(last) = rows(&db, sql, &[&chat])?.first().filter(|last| get(last, "status") == "pending") {
            answering = Value::from(if get(last, "agent").is_null() { String::new() } else { text(last, "agent") });
        }
    }
    let mut link = Value::Null;
    if columns(&db, "threads")?.contains("link") {
        let sql = "SELECT link FROM threads WHERE chat = ? AND link LIKE 'https://%' ORDER BY rowid DESC LIMIT 1";
        if let Some(known) = rows(&db, sql, &[&chat])?.first() {
            // A thread's address is its channel's with the last part changed.
            let here = format!("/{}", encoded(chat));
            link = Value::from(LAST_SEGMENT.replace(&text(known, "link"), NoExpand(&here)).into_owned());
        }
    }
    Ok(Some(json!({ "lines": lines, "answersFrom": answers_from.map_or(Value::Null, js::value), "answering": answering, "link": link })))
}

/// Both sides, as the service logged them.
fn log_lines(db: &Connection, chat: &str) -> rusqlite::Result<Vec<Line>> {
    let mut lines: Vec<Line> = Vec::new();
    if !columns(db, "chat_log")?.contains("t") {
        return Ok(lines);
    }
    let sql = format!(
        "SELECT rowid AS id, channel, thread, t, who, text FROM chat_log WHERE chat = ? ORDER BY t DESC, rowid DESC LIMIT {}",
        LINES_MAX * 2
    );
    let mut heard: HashMap<String, (f64, Value)> = HashMap::new();
    for r in rows(db, &sql, &[&chat])?.iter().rev() {
        let (t, words, channel) = (number(r, "t"), text(r, "text"), get(r, "channel"));
        if heard.get(&words).is_some_and(|(at, other)| other != channel && (t - at).abs() < SAME_MS) {
            continue;
        }
        heard.insert(words.clone(), (t, channel.clone()));
        let signature = text(r, "who");
        let (who, by) = signed(&signature);
        let value = json!({ "id": format!("l{}", text(r, "id")), "who": who, "by": by, "text": words, "t": js::value(t), "thread": thread(r) });
        lines.push(Line { t, text: words, value });
    }
    Ok(lines)
}

/// What was received and the log does not have: before it began, or a turn that
/// failed at once. A message joined to the next one is inside that one's words.
fn received_lines(db: &Connection, chat: &str, has_kind: bool, logged: &[Line]) -> rusqlite::Result<Vec<Line>> {
    let from = logged.first().map(|line| line.t);
    let received = if has_kind { "AND coalesce(chat_type, '') <> 'cron'" } else { "" };
    let sql = format!(
        "SELECT id, thread, text, created, json_extract(meta, '$.sender_name') AS sender \
         FROM turns WHERE chat = ? {received} ORDER BY id DESC LIMIT {LINES_MAX}"
    );
    let is_logged = |words: &str, created: f64| {
        let start = js::head(js::trim(words), 120);
        logged.iter().any(|line| (line.t - created).abs() < LOGGED_MS && line.text.contains(start))
    };
    let mut lines = Vec::new();
    for r in rows(db, &sql, &[&chat])?.iter().rev() {
        let (words, created) = (text(r, "text"), number(r, "created"));
        if from.is_some_and(|from| created >= from) && is_logged(&words, created) {
            continue;
        }
        let who = if truthy(r, "sender") { text(r, "sender") } else { String::new() };
        let value = json!({
            "id": format!("t{}", text(r, "id")), "who": who, "by": "person",
            "text": js::head(&words, 2000), "t": js::value(created), "thread": thread(r),
        });
        lines.push(Line { t: created, text: words, value });
    }
    Ok(lines)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: i64 = 60_000;

    /// A file of the channel service, gone with the test.
    struct Service(std::path::PathBuf);

    impl Service {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("channel-feed-{name}-{}.sqlite", std::process::id()));
            let _ = std::fs::remove_file(&path);
            let service = Self(path);
            service.run(
                "CREATE TABLE turns (id INTEGER PRIMARY KEY, channel TEXT, chat TEXT, thread TEXT, chat_type TEXT, text TEXT, status TEXT, created INTEGER, meta TEXT);
                 CREATE TABLE chat_log (channel TEXT, chat TEXT, thread TEXT, t INTEGER, who TEXT, text TEXT);
                 CREATE TABLE threads (chat TEXT, thread TEXT, title TEXT, link TEXT, card TEXT)",
            );
            service
        }

        fn run(&self, sql: &str) {
            Connection::open(&self.0).unwrap().execute_batch(sql).unwrap();
        }

        fn turn(&self, id: i64, created: i64, kind: &str, text: &str, status: &str, meta: Value) {
            let db = Connection::open(&self.0).unwrap();
            db.execute("INSERT INTO turns VALUES (?, 'discord', '7', '', ?, ?, ?, ?, ?)", (id, kind, text, status, created, meta.to_string())).unwrap();
        }

        fn said(&self, channel: &str, t: i64, who: &str, text: &str) {
            let db = Connection::open(&self.0).unwrap();
            db.execute("INSERT INTO chat_log VALUES (?, '7', '', ?, ?, ?)", (channel, t, who, text)).unwrap();
        }

        fn lines(&self) -> Vec<String> {
            let talk = conversation(&self.0, "7").unwrap();
            let line = |l: &Value| format!("{}/{}/{}", l["who"].as_str().unwrap(), l["by"].as_str().unwrap(), l["text"].as_str().unwrap());
            talk["lines"].as_array().unwrap().iter().map(line).collect()
        }
    }

    impl Drop for Service {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    #[test]
    fn what_other_people_wrote_arrives_and_the_owners_words_and_a_scheduled_prompt_do_not() {
        let service = Service::new("facts");
        service.turn(1, MIN, "group", "a", "done", json!({ "owner": false }));
        service.turn(2, 2 * MIN, "group", "b", "done", json!({ "owner": true }));
        service.turn(3, 3 * MIN, "cron", "c", "done", json!({}));
        service.turn(4, 4 * MIN, "group", "d", "pending", json!({ "owner": false }));
        service.said("discord", 6 * MIN, "Ada", "done");
        let facts = facts(&service.0, &["7", "9"]).unwrap();
        let (last, arrivals) = ((6 * MIN) as f64, vec![MIN as f64, (4 * MIN) as f64]);
        assert_eq!(facts["7"], Facts { service: "discord".into(), last, state: Some("working"), arrivals });
        assert!(!facts.contains_key("9"), "nobody wrote there");
        assert_eq!(super::facts(Path::new("/nowhere/c.sqlite"), &["7"]), None);
    }

    #[test]
    fn the_signature_moves_with_a_message_an_answer_and_the_end_of_a_turn() {
        let service = Service::new("signature");
        service.turn(1, MIN, "group", "a", "pending", json!({}));
        assert_eq!(signature(&service.0), "1|1|0");
        service.run("UPDATE turns SET status = 'done'");
        assert_eq!(signature(&service.0), "1||0");
        service.said("discord", 2 * MIN, "Ada", "done");
        assert_eq!(signature(&service.0), "1||1");
        assert_eq!(signature(Path::new("/nowhere/c.sqlite")), "");
    }

    #[test]
    fn down_is_the_service_it_names_or_every_one() {
        assert!(is_down("whatsapp", Some("WhatsApp has been offline for 2 hours")));
        assert!(!is_down("discord", Some("WhatsApp has been offline for 2 hours")));
        assert!(is_down("discord", Some("no answer")));
        assert!(!is_down("discord", None));
    }

    #[test]
    fn both_sides_in_order_each_once_even_when_two_agents_heard_it() {
        let service = Service::new("talk");
        service.turn(1, MIN, "group", "before the log", "done", json!({ "sender_name": "Marta" }));
        service.turn(2, 10 * MIN, "group", "all right?", "pending", json!({ "sender_name": "Marta", "agent": "ada" }));
        service.said("discord", 10 * MIN, "Marta (12345)", "all right?");
        service.said("discord:scout", 10 * MIN + 400, "Marta (12345)", "all right?");
        service.said("discord", 11 * MIN, "Ada (999) bot", "one line less");
        service.said("discord", 12 * MIN, "Leo (1) owner", "ok");
        service.said("discord", 13 * MIN, SERVICE_NAME, "restart");
        service.run("INSERT INTO threads VALUES ('7', '71', 'Prices', 'https://chat.example/g/71', NULL)");
        let notice = format!("{SERVICE_NAME}/service/restart");
        assert_eq!(service.lines(), ["Marta/person/before the log", "Marta/person/all right?", "Ada/agent/one line less", "Leo/person/ok", &notice]);
        let talk = conversation(&service.0, "7").unwrap();
        assert_eq!(talk["answersFrom"].as_f64(), Some((10 * MIN) as f64));
        assert_eq!((&talk["answering"], &talk["link"]), (&json!("ada"), &json!("https://chat.example/g/7")));
    }

    #[test]
    fn a_message_the_log_lacks_is_there_and_one_joined_to_the_next_is_not_said_twice() {
        let service = Service::new("joined");
        service.said("discord", 10 * MIN, "Marta (12345)", "first line and second line");
        service.turn(1, 10 * MIN, "group", "first line", "joined", json!({ "sender_name": "Marta" }));
        service.turn(2, 12 * MIN, "group", "hello?", "failed", json!({ "sender_name": "Leo" }));
        service.said("discord", 13 * MIN, "Ada", "here");
        assert_eq!(service.lines(), ["Marta/person/first line and second line", "Leo/person/hello?", "Ada/agent/here"]);
    }

    #[test]
    fn a_service_that_keeps_no_answers_still_gives_what_was_received() {
        let service = Service::new("bare");
        service.run("DROP TABLE chat_log; DROP TABLE threads");
        service.turn(1, MIN, "group", "a", "done", json!({ "sender_name": "Marta" }));
        assert_eq!(service.lines(), ["Marta/person/a"]);
        let talk = conversation(&service.0, "7").unwrap();
        assert_eq!((&talk["answersFrom"], &talk["answering"], &talk["link"]), (&Value::Null, &Value::Null, &Value::Null));
        assert_eq!(conversation(Path::new("/nowhere/c.sqlite"), "7"), None);
    }
}
