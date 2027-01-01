//! `server/services/open-questions.ts`: the questions pinned above a chat
//! without stopping its turn. Writes `open_questions`.

use serde_json::{json, Map, Value};
use topics_server_core::card_questions::{mark_answers_delivered, CARD_STILL_OPEN};
use topics_server_core::rusqlite::{params, types::Value as SqlValue, Connection, OptionalExtension, Result, Row};
use topics_server_shared::shared::ask_class::{parse_person_ask_class, AskClass};

use super::{js_prefix, js_trim, now_iso, parse_time, shared_open_questions::answers_open_question, text_of, uuid};
use crate::ports::AskImages;

const MAX_OPTIONS: usize = 6;
const MAX_QUESTION_UNITS: usize = 600;
const SHORT_ID_CHARS: usize = 8;
const COLUMNS: &str = "id, topic_id, question, options_json, created_at, task_id";

/// Why the question is the person's, its pictures and its options.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct QuestionBody {
    pub class: Option<AskClass>,
    pub images: Vec<String>,
    /// The option list, as stored.
    pub options: Value,
    /// The server pinned it from a report (OPENQ-14) and may withdraw it.
    pub declared: bool,
    /// The question in one sentence and what a yes does, when its asker said them.
    pub short: Option<String>,
    pub yes: Option<String>,
}

/// `options_json` holds `{ class, images, declared, options }`. Rows written before the class are a
/// plain option list, or `{ images, options }`, and still read.
fn encode_body(body: &QuestionBody) -> String {
    if body.class.is_none() && body.images.is_empty() && !body.declared && body.short.is_none() && body.yes.is_none() {
        return topics_server_core::js::stringify(&body.options);
    }
    let mut out = Map::new();
    if let Some(class) = body.class {
        out.insert("class".into(), class.into());
    }
    if !body.images.is_empty() {
        out.insert("images".into(), json!(body.images));
    }
    if body.declared {
        out.insert("declared".into(), true.into());
    }
    for (key, value) in [("short", &body.short), ("yes", &body.yes)] {
        if let Some(value) = value {
            out.insert(key.into(), value.as_str().into());
        }
    }
    out.insert("options".into(), body.options.clone());
    topics_server_core::js::stringify(&Value::Object(out))
}

fn decode_body(images: &dyn AskImages, text: &str) -> QuestionBody {
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Array(options)) => QuestionBody { options: Value::Array(options), ..Default::default() },
        Ok(Value::Null) | Err(_) => QuestionBody { options: json!([]), ..Default::default() },
        Ok(body) => QuestionBody {
            class: parse_person_ask_class(&body["class"]),
            images: images.clean_image_refs(body.get("images")),
            options: body.get("options").filter(|o| !o.is_null()).cloned().unwrap_or_else(|| json!([])),
            declared: body["declared"] == true,
            short: body["short"].as_str().map(String::from),
            yes: body["yes"].as_str().map(String::from),
        },
    }
}

fn map_row(images: &dyn AskImages, row: &Row) -> Result<Value> {
    // `String(value)`: a NULL reads as the word.
    let text = |i: usize| -> Result<String> { Ok(text_of(&row.get::<_, SqlValue>(i)?).unwrap_or_else(|| "null".into())) };
    let body = decode_body(images, &text(3)?);
    let mut out = Map::new();
    out.insert("id".into(), text(0)?.into());
    out.insert("topicId".into(), text(1)?.into());
    if let Some(task) = row.get::<_, Option<String>>(5)?.filter(|t| !t.is_empty()) {
        out.insert("taskId".into(), task.into());
    }
    out.insert("question".into(), text(2)?.into());
    if let Some(class) = body.class {
        out.insert("class".into(), class.into());
    }
    if !body.images.is_empty() {
        out.insert("images".into(), body.images.into());
    }
    for (key, value) in [("short", body.short), ("yes", body.yes)] {
        if let Some(value) = value {
            out.insert(key.into(), value.into());
        }
    }
    out.insert("options".into(), body.options);
    out.insert("createdAt".into(), text(4)?.into());
    Ok(Value::Object(out))
}

/// Keeps what the panel can draw: non-empty labels, one recommended at most.
pub fn normalize_options(images: &dyn AskImages, raw: &Value) -> Vec<Value> {
    let Some(raw) = raw.as_array() else { return Vec::new() };
    let mut out = Vec::new();
    let mut recommended = false;
    for o in raw {
        // A bare string is its own label and carries nothing else.
        let field = |name: &str| o.get(name).filter(|v| !v.is_null());
        let as_text = |v: Option<&Value>| v.map(js_string).unwrap_or_default();
        let label = match o {
            Value::String(s) => js_trim(s).to_string(),
            _ => js_trim(&as_text(field("label"))).to_string(),
        };
        if label.is_empty() {
            continue;
        }
        let mut option = Map::new();
        option.insert("label".into(), label.into());
        let description = js_trim(&as_text(field("description"))).to_string();
        if !description.is_empty() {
            option.insert("description".into(), description.into());
        }
        if let Some(image) = images.clean_image_ref(o.get("image")).filter(|i| !i.is_empty()) {
            option.insert("image".into(), image.into());
        }
        if field("recommended") == Some(&Value::Bool(true)) && !recommended {
            option.insert("recommended".into(), true.into());
            recommended = true;
        }
        out.push(Value::Object(option));
        if out.len() >= MAX_OPTIONS {
            break;
        }
    }
    out
}

/// `String(value)`.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => topics_server_core::js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::Array(items) => items.iter().map(|i| if i.is_null() { String::new() } else { js_string(i) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn open_rows(db: &Connection, images: &dyn AskImages, topic_id: Option<&str>) -> Result<Vec<Value>> {
    let filter = if topic_id.is_some() { "topic_id = ?1 AND " } else { "" };
    let sql = format!("SELECT {COLUMNS} FROM open_questions WHERE {filter}status = 'open' AND {CARD_STILL_OPEN} ORDER BY created_at ASC, rowid ASC");
    let mut statement = db.prepare(&sql)?;
    let map = |row: &Row| map_row(images, row);
    let rows = match topic_id {
        Some(topic) => statement.query_map([topic], map)?.collect(),
        None => statement.query_map([], map)?.collect(),
    };
    rows
}

pub fn list_open_questions(db: &Connection, images: &dyn AskImages, topic_id: &str) -> Result<Vec<Value>> {
    open_rows(db, images, Some(topic_id))
}

/// Every open question of every chat, oldest first.
pub fn list_all_open_questions(db: &Connection, images: &dyn AskImages) -> Result<Vec<Value>> {
    open_rows(db, images, None)
}

/// The open questions the server pinned from a report, oldest first.
pub fn list_declared_questions(db: &Connection, images: &dyn AskImages, topic_id: &str) -> Result<Vec<Value>> {
    let mut statement = db.prepare(&format!("SELECT {COLUMNS} FROM open_questions WHERE topic_id = ?1 AND status = 'open' ORDER BY created_at ASC, rowid ASC"))?;
    let rows = statement.query_map([topic_id], |row| {
        let stored = text_of(&row.get::<_, SqlValue>(3)?).unwrap_or_default();
        Ok((decode_body(images, &stored).declared, map_row(images, row)?))
    })?;
    let rows: Vec<(bool, Value)> = rows.collect::<Result<_>>()?;
    Ok(rows.into_iter().filter_map(|(declared, question)| declared.then_some(question)).collect())
}

/// How long a question has been waiting, in the agent's words.
fn format_age(created_at: &str, now_ms: i64) -> String {
    let minutes = ((now_ms as f64 - parse_time(created_at)) / 60_000.0).floor();
    // NaN (an unreadable date) reads as just asked.
    if minutes.is_nan() || minutes < 1.0 {
        return "open for less than a minute".into();
    }
    let minutes = minutes as i64;
    if minutes < 60 {
        return format!("open for {minutes} min");
    }
    let hours = minutes / 60;
    if hours < 48 {
        format!("open for {hours} h")
    } else {
        format!("open for {} days", hours / 24)
    }
}

/// What the agent reads on every turn about its unanswered questions (OPENQ-15).
pub fn open_questions_context_content(questions: &[Value], now_ms: i64) -> Option<String> {
    if questions.is_empty() {
        return None;
    }
    let mut lines = vec!["Questions you pinned above the chat that the person has not answered yet:".to_string(), String::new()];
    for q in questions {
        let text = |name: &str| q[name].as_str().unwrap_or_default();
        lines.push(format!("- id {} ({}): {}", text("id"), format_age(text("createdAt"), now_ms), text("question")));
        let pick = q["options"].as_array().and_then(|o| o.iter().find(|o| o["recommended"] == true));
        if let Some(label) = pick.and_then(|p| p["label"].as_str()) {
            lines.push(format!("  Your recommended option: {label}"));
        }
    }
    lines.push(String::new());
    lines.push("If a question is overtaken, or you are already doing its recommended option, withdraw it now with withdraw_open_question(id): a question left open asks the person to decide something already decided.".into());
    lines.push("If the answer is still needed, leave it pinned and do not ask it again.".into());
    Some(lines.join("\n"))
}

/// The same sentence asked twice while open is one question; asked again with
/// pictures, the pictures are added.
///
/// `task_id`: the card whose agent asks.
pub fn ask_card_question(db: &Connection, images: &dyn AskImages, topic_id: &str, task_id: Option<&str>, question: &str, body: &QuestionBody) -> Result<Value> {
    let question = js_prefix(js_trim(question), MAX_QUESTION_UNITS);
    let read = |id: &str| db.query_row(&format!("SELECT {COLUMNS} FROM open_questions WHERE id = ?"), [id], |row| map_row(images, row));
    let same = list_open_questions(db, images, topic_id)?.into_iter().find(|q| q["question"] == question.as_str());
    if let Some(same) = same {
        let id = same["id"].as_str().unwrap_or_default();
        // Without pictures only the class moves: options and pictures already there stay.
        // A question the server had pinned from a report becomes the agent's, options and all.
        let stored: String = db.query_row("SELECT options_json FROM open_questions WHERE id = ?", [id], |row| row.get(0))?;
        let stored = decode_body(images, &stored);
        let body = if stored.declared || images.question_image_count(&body.images, &body.options) > 0 {
            body.clone()
        } else {
            QuestionBody { class: body.class, short: body.short.clone().or(stored.short.clone()), yes: body.yes.clone().or(stored.yes.clone()), ..stored }
        };
        db.execute("UPDATE open_questions SET options_json = ?, task_id = COALESCE(?, task_id) WHERE id = ?", params![encode_body(&body), task_id, id])?;
        return read(id);
    }
    let id = uuid();
    db.execute(
        "INSERT INTO open_questions (id, topic_id, task_id, question, options_json, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)",
        params![id, topic_id, task_id, question, encode_body(body), now_iso()],
    )?;
    read(&id)
}

/// A question of a chat that works for no card.
pub fn ask_open_question(db: &Connection, images: &dyn AskImages, topic_id: &str, question: &str, body: &QuestionBody) -> Result<Value> {
    ask_card_question(db, images, topic_id, None, question, body)
}

/// Closes an open question of this topic, by whole or short id (when only one matches).
pub fn close_open_question(db: &Connection, images: &dyn AskImages, topic_id: &str, id: &str, status: &str) -> Result<Option<Value>> {
    let mut matches: Vec<Value> = list_open_questions(db, images, topic_id)?
        .into_iter()
        .filter(|q| q["id"].as_str().is_some_and(|q| q == id || (id.len() >= SHORT_ID_CHARS && q.starts_with(id))))
        .collect();
    if matches.len() != 1 {
        return Ok(None);
    }
    let Some(open) = matches.pop() else { return Ok(None) };
    db.execute("UPDATE open_questions SET status = ?, closed_at = ? WHERE id = ?", params![status, now_iso(), open["id"].as_str()])?;
    Ok(Some(open))
}

/// Closes the questions a stored user message answers, and marks the answers given on a card that it carries; the topic
/// when any changed.
pub fn close_questions_answered_by(db: &Connection, images: &dyn AskImages, session_key: &str, content: &str) -> Result<Option<String>> {
    let topic: Option<String> = db.query_row("SELECT id FROM topics WHERE session_key = ?", [session_key], |r| r.get(0)).optional()?;
    let Some(topic) = topic else { return Ok(None) };
    let mut closed = false;
    for q in list_open_questions(db, images, &topic)? {
        let (Some(id), Some(question)) = (q["id"].as_str(), q["question"].as_str()) else { continue };
        if answers_open_question(content, id, question) {
            close_open_question(db, images, &topic, id, "answered")?;
            closed = true;
        }
    }
    let received = mark_answers_delivered(db, &topic, content)?;
    Ok((closed || received).then_some(topic))
}
