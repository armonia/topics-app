//! Discord and Punto replies share a durable queue and one Topics comment.
use crate::card::Topics;
use crate::channel::{Inbound, discord_snowflake_ms};
use crate::store::{Db, now_ms};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;

#[derive(Serialize, Deserialize)]
enum Source {
    Discord { chat: String, thread: Option<String>, link: String },
    Punto { card: String, receipt: String },
}

#[derive(Serialize, Deserialize)]
struct Reply {
    source: Source,
    text: String,
    sent_at: i64,
}

pub(crate) fn init(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS card_replies (
           key TEXT PRIMARY KEY, payload TEXT, project TEXT, task TEXT, next_at INTEGER NOT NULL);
         CREATE INDEX IF NOT EXISTS card_replies_pending ON card_replies(next_at) WHERE payload IS NOT NULL;",
    )
}

fn enqueue(db: &Db, key: &str, reply: Reply) -> Result<(), String> {
    let payload = serde_json::to_string(&reply).map_err(|error| error.to_string())?;
    db.lock().unwrap().execute(
        "INSERT OR IGNORE INTO card_replies (key, payload, next_at) VALUES (?1, ?2, ?3)",
        (key, payload, now_ms()),
    ).map_err(|error| error.to_string())?;
    Ok(())
}

pub(crate) fn receive(db: &Db, message: &Inbound) -> Result<(), String> {
    if message.channel != "discord" || message.own || message.from_bot || message.text.trim().is_empty() {
        return Ok(());
    }
    let Some((id, guild)) = message.msg_id.as_deref().zip(message.space.as_deref()) else { return Ok(()) };
    let room = message.thread.as_deref().unwrap_or(&message.chat);
    let Some(snowflake) = id.parse::<u64>().ok().filter(|_| numeric(guild) && numeric(room)) else { return Ok(()) };
    let link = format!("https://discord.com/channels/{guild}/{room}/{id}");
    enqueue(db, &format!("discord:{id}"), Reply {
        source: Source::Discord { chat: message.chat.clone(), thread: message.thread.clone(), link },
        text: message.text.clone(),
        sent_at: discord_snowflake_ms(snowflake),
    })
}

pub fn enqueue_punto(db: &Db, card: &str, receipt: &str, sent_at: i64, text: String) -> Result<(), String> {
    if ![card, receipt].iter().all(|value| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'))
        || text.trim().is_empty() || sent_at <= 0 {
        return Err("Risposta Punto incompleta.".into());
    }
    enqueue(db, &format!("punto:{receipt}:{card}"), Reply {
        source: Source::Punto { card: card.into(), receipt: receipt.into() }, text, sent_at,
    })
}

fn numeric(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn timestamp(value: &Value) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(value.as_str()?).ok().map(|time| time.timestamp_millis())
}

fn question_time(task: &Value) -> Option<i64> {
    timestamp(&task["reviewAt"]).or_else(|| timestamp(&task["updatedAt"]))
}

fn open_review(task: &Value, sent_at: i64) -> bool {
    task["status"] == "review" && task["archived"] != true
        && question_time(task).is_some_and(|asked_at| sent_at > asked_at)
}

fn discord_matches(db: &Db, home: &Path, chat: &str, thread: Option<&str>) -> Result<(Vec<String>, HashSet<String>), String> {
    let cards = {
        let conn = db.lock().unwrap();
        let mut query = conn.prepare(
            "SELECT DISTINCT card FROM threads WHERE (channel = 'discord' OR channel LIKE 'discord:%')
             AND chat = ?1 AND thread = ?2 AND card <> ''",
        ).map_err(|error| error.to_string())?;
        query.query_map((chat, thread.unwrap_or("")), |row| row.get(0))
            .map_err(|error| error.to_string())?
            .collect::<rusqlite::Result<Vec<String>>>().map_err(|error| error.to_string())?
    };
    let conv = format!("{chat}:{}", thread.unwrap_or(""));
    let topics = match std::fs::read_to_string(home.join("topics.json")) {
        Ok(value) => serde_json::from_str::<HashMap<String, Value>>(&value).map_err(|error| error.to_string())?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
        Err(error) => return Err(error.to_string()),
    };
    let topics = topics.into_iter().filter_map(|(key, topic)| {
        let rest = key.strip_prefix("discord:")?;
        let same = rest == conv || rest.split_once(':').is_some_and(|(account, dest)| !numeric(account) && dest == conv);
        if same { topic["id"].as_str().map(str::to_string) } else { None }
    }).collect();
    Ok((cards, topics))
}

fn board_tasks(topics: &Topics, query: &str) -> Result<Vec<Value>, String> {
    let feed = topics.call("GET", &format!("/api/all-boards/tasks{query}"), None)?;
    feed["tasks"].as_array().cloned().ok_or_else(|| "Elenco card illeggibile.".into())
}

fn target_of(task: &Value) -> Option<(String, String)> {
    Some((task["projectId"].as_str()?.into(), task["id"].as_str()?.into()))
}

fn discord_question(task: &Value, sent_at: i64) -> bool {
    open_review(task, sent_at) && task["humanAsk"].as_str().is_some_and(|ask| !ask.trim().is_empty())
}

fn find_target(db: &Db, home: &Path, topics: &Topics, reply: &Reply) -> Result<Option<(String, String)>, String> {
    match &reply.source {
        Source::Discord { chat, thread, .. } => {
            let (mapped_cards, mapped_topics) = discord_matches(db, home, chat, thread.as_deref())?;
            if mapped_cards.is_empty() && mapped_topics.is_empty() {
                return Ok(None);
            }
            let mut matching = board_tasks(topics, "?status=review")?.into_iter().filter(|task| {
                discord_question(task, reply.sent_at) && (
                    task["id"].as_str().is_some_and(|id| mapped_cards.iter().any(|prefix| id.starts_with(prefix)))
                    || task["channel"]["topicId"].as_str().is_some_and(|topic| mapped_topics.contains(topic))
                    || task["createdSource"].as_str().and_then(|source| source.strip_prefix("session:topic:"))
                        .is_some_and(|prefix| prefix.len() == 8 && mapped_topics.iter().any(|topic| topic.starts_with(prefix)))
                )
            }).filter_map(|task| target_of(&task));
            let found = matching.next();
            Ok(if matching.next().is_none() { found } else { None })
        }
        Source::Punto { card, .. } => {
            let detail = topics.call("GET", &format!("/api/all-boards/tasks/{card}"), None)?;
            Ok(target_of(detail.get("task").unwrap_or(&detail)))
        }
    }
}

fn deliver(topics: &Topics, project: &str, task_id: &str, reply: &Reply) -> Result<(), String> {
    let path = format!("/api/boards/{project}/tasks/{task_id}");
    let detail = topics.call("GET", &path, None)?;
    let task = &detail["task"];
    let comments = detail["comments"].as_array().ok_or("Discussione card illeggibile.")?;
    let active_question = if task["status"] == "review" { question_time(task) } else { timestamp(&task["reviewAt"]) };
    let (heading, marker, eligible) = match &reply.source {
        Source::Discord { link, .. } => ("Risposta da Discord", link.clone(), discord_question(task, reply.sent_at)),
        Source::Punto { receipt, .. } => (
            "Risposta dal Punto",
            format!("Riferimento Punto: {receipt}"),
            open_review(task, reply.sent_at) || (
                matches!(task["status"].as_str(), Some("backlog" | "todo" | "in_progress"))
                    && active_question.is_none_or(|asked_at| reply.sent_at > asked_at)
            ),
        ),
    };
    if !eligible || task["archived"] == true {
        return Ok(());
    }
    if comments.iter().any(|comment| {
        if comment["origin"] != "api" {
            return false;
        }
        let content = comment["content"].as_str().unwrap_or("");
        let from_bridge = content.starts_with("Risposta da Discord:\n") || content.starts_with("Risposta dal Punto:\n");
        from_bridge && (content.lines().last() == Some(marker.as_str())
            || active_question.zip(timestamp(&comment["createdAt"]))
                .is_some_and(|(asked_at, answered_at)| answered_at > asked_at))
    }) {
        return Ok(());
    }
    // A real delivery may be unbound now. Topics knows whether its review can be requeued.
    let can_wake = task["landingState"] != "landed"
        && (["assignedTopicId", "machineId", "parentTaskId"].iter().any(|key| {
            task[key].as_str().is_some_and(|value| !value.is_empty())
        }) || comments.iter().any(|comment| comment["kind"] == "delivery"));
    let content = format!("{heading}:\n{}\n\n{marker}", reply.text.trim());
    topics.call("POST", &format!("{path}/comments"), Some(&json!({"content": content, "quiet": !can_wake})))?;
    Ok(())
}

pub fn flush(db: &Db, home: &Path) -> Result<(), String> {
    let pending = db.lock().unwrap().query_row(
        "SELECT EXISTS(SELECT 1 FROM card_replies WHERE payload IS NOT NULL AND next_at <= ?1)",
        [now_ms()], |row| row.get::<_, bool>(0),
    ).map_err(|error| error.to_string())?;
    if pending {
        let topics = Topics::new(crate::engine::topics_base(home), crate::launch::topics_token(), "");
        flush_with(db, home, &topics)?;
    }
    Ok(())
}

/// Only the channel service drains this queue. CLI producers never post to Topics themselves.
pub fn flush_with(db: &Db, home: &Path, topics: &Topics) -> Result<(), String> {
    let rows = {
        let conn = db.lock().unwrap();
        let mut query = conn.prepare(
            "SELECT key, payload, project, task FROM card_replies WHERE payload IS NOT NULL AND next_at <= ?1 ORDER BY next_at, rowid LIMIT 20",
        ).map_err(|error| error.to_string())?;
        query.query_map([now_ms()], |row| Ok((
            row.get::<_, String>(0)?, row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?.zip(row.get::<_, Option<String>>(3)?),
        ))).map_err(|error| error.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>().map_err(|error| error.to_string())?
    };

    for (key, payload, target) in rows {
        let reply: Reply = serde_json::from_str(&payload).map_err(|error| error.to_string())?;
        let result = (|| {
            let target = match target {
                Some(target) => Some(target),
                None => find_target(db, home, topics, &reply)?,
            };
            let Some((project, task)) = target else { return Ok(()) };
            db.lock().unwrap().execute(
                "UPDATE card_replies SET project = ?2, task = ?3 WHERE key = ?1",
                (&key, &project, &task),
            ).map_err(|error| error.to_string())?;
            deliver(topics, &project, &task, &reply)
        })();
        let conn = db.lock().unwrap();
        match result {
            Ok(()) => conn.execute(
                "UPDATE card_replies SET payload = NULL, project = NULL, task = NULL WHERE key = ?1", [&key],
            ),
            Err(error) => {
                eprintln!("Risposta alla card rinviata: {error}");
                conn.execute("UPDATE card_replies SET next_at = ?2 WHERE key = ?1", (&key, now_ms() + 30_000))
            }
        }.map_err(|error| error.to_string())?;
    }
    Ok(())
}
