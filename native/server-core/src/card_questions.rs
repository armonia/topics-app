//! Questions a card asks while its agent goes on (`server/services/card-questions.ts`, `shared/person-turns.ts`).
//!
//! The question is a row of `open_questions` that names the card. The answer given on the card is written on the same row
//! BEFORE anybody tries to deliver it, and the row says it was delivered only when the message that carries it is stored in
//! the agent's chat. So the row is the queue: a restart, a turn that dies or a new session leave the answer owed.

use std::collections::{BTreeSet, HashMap};

use rusqlite::{params, Connection, OptionalExtension, Result, Row};
use serde_json::{json, Map, Value};

use crate::js::{iso_time, now_ms};

const PERSON_CLASSES: [&str; 6] = ["visual", "money", "public", "people", "irreversible", "decision"];
/// `MAX_QUESTION_IMAGES` of `shared/ask-images.ts`.
const MAX_IMAGES: usize = 4;
/// `CARD_QUESTION_MIN_OPTIONS`.
const MIN_OPTIONS: usize = 2;
const LEAD_ID_CHARS: usize = 8;

/// A question of a card that is closed or gone asks nobody anything: it is not listed, whatever its row says.
pub const CARD_STILL_OPEN: &str =
    "(task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = open_questions.task_id AND t.archived = 0 AND t.status != 'done'))";

/// What a card asks, and the answers its agent has not received yet.
#[derive(Debug, Clone, Default)]
pub struct CardQuestions {
    pub open: Vec<Value>,
    pub owed: Vec<Value>,
}

/// The answers owed to an agent, as the one message that hands them over.
#[derive(Debug, Clone, PartialEq)]
pub struct OwedMessage {
    pub text: String,
    pub comment_ids: Vec<String>,
    pub ids: Vec<String>,
}

/// How the message that answers a question begins (`openQuestionAnswerLead`).
pub fn answer_lead(id: &str, question: &str) -> String {
    format!("Answer to open question {} «{question}»:", id.chars().take(LEAD_ID_CHARS).collect::<String>())
}

/// Why a card cannot ask this, in words its agent acts on (`cardQuestionRefusal`).
pub fn card_question_refusal(options: &[Value]) -> Option<&'static str> {
    if options.len() < MIN_OPTIONS {
        return Some("a question on a card needs 2 to 6 options the person can pick with one click: a free answer is always there. Nothing was asked: ask again with options.");
    }
    if !options.iter().any(|o| o["recommended"] == true) {
        return Some("a question on a card needs one option with recommended: true, the one you go on with meanwhile. Nothing was asked: ask again with your pick.");
    }
    None
}

fn picture_refs(raw: &Value) -> Vec<Value> {
    let list = raw.as_array().map(Vec::as_slice).unwrap_or_default();
    list.iter().filter_map(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).take(MAX_IMAGES).map(Value::from).collect()
}

/// A row as the clients read it. A bad body shows no options.
fn question_of(row: &Row) -> Result<Value> {
    let text = |name: &str| row.get::<_, Option<String>>(name).map(Option::unwrap_or_default);
    let body: Value = serde_json::from_str(&text("options_json")?).unwrap_or(Value::Null);
    let (options, class, images) = match body {
        Value::Array(options) => (Value::Array(options), None, Vec::new()),
        body => {
            let class = body["class"].as_str().filter(|c| PERSON_CLASSES.contains(c)).map(str::to_string);
            let images = picture_refs(&body["images"]);
            (Some(body["options"].clone()).filter(Value::is_array).unwrap_or_else(|| json!([])), class, images)
        }
    };
    let mut out = Map::new();
    out.insert("id".into(), text("id")?.into());
    out.insert("topicId".into(), text("topic_id")?.into());
    if let Some(task) = row.get::<_, Option<String>>("task_id")?.filter(|t| !t.is_empty()) {
        out.insert("taskId".into(), task.into());
    }
    out.insert("question".into(), text("question")?.into());
    if let Some(class) = class {
        out.insert("class".into(), class.into());
    }
    if !images.is_empty() {
        out.insert("images".into(), images.into());
    }
    out.insert("options".into(), options);
    out.insert("createdAt".into(), text("created_at")?.into());
    Ok(Value::Object(out))
}

/// The open questions and the owed answers of these cards. A schema without the columns has none.
pub fn card_questions_for(db: &Connection, ids: &[String]) -> HashMap<String, CardQuestions> {
    let mut out: HashMap<String, CardQuestions> = HashMap::new();
    if ids.is_empty() {
        return out;
    }
    let sql = "SELECT * FROM open_questions WHERE task_id IN (SELECT value FROM json_each(?)) \
               AND (status = 'open' OR (answer IS NOT NULL AND delivered_at IS NULL)) ORDER BY created_at ASC, rowid ASC";
    let read = || -> Result<Vec<(String, bool, Value)>> {
        let mut statement = db.prepare_cached(sql)?;
        let rows = statement.query_map([json!(ids).to_string()], |row| {
            let open = row.get::<_, String>("status")? == "open";
            let said = if open {
                question_of(row)?
            } else {
                json!({ "id": row.get::<_, String>("id")?, "question": row.get::<_, String>("question")?, "answer": row.get::<_, String>("answer")? })
            };
            Ok((row.get("task_id")?, open, said))
        })?;
        rows.collect()
    };
    for (task, open, said) in read().unwrap_or_default() {
        let known = out.entry(task).or_default();
        if open { known.open.push(said) } else { known.owed.push(said) }
    }
    out
}

/// The card a chat works for, when it is still open.
pub fn open_card_of_topic(db: &Connection, topic_id: &str) -> Result<Option<String>> {
    let sql = "SELECT id FROM tasks WHERE assigned_topic_id = ? AND archived = 0 AND status != 'done' ORDER BY updated_at DESC LIMIT 1";
    db.query_row(sql, [topic_id], |r| r.get(0)).optional()
}

/// The questions of a card follow it to its new chat. A reduced schema has none.
pub fn move_questions_to_topic(db: &Connection, task_id: &str, topic_id: &str) {
    let sql = "UPDATE open_questions SET topic_id = ? WHERE task_id = ? AND (status = 'open' OR (answer IS NOT NULL AND delivered_at IS NULL))";
    let _ = db.execute(sql, [topic_id, task_id]);
}

/// The questions these answers are for, or `None` when one of them is no longer open on this card.
pub fn questions_answered(db: &Connection, task_id: &str, given: &[(String, String)]) -> Option<Vec<Value>> {
    let open = card_questions_for(db, &[task_id.to_string()]).remove(task_id).unwrap_or_default().open;
    given.iter().map(|(id, _)| open.iter().find(|q| q["id"] == id.as_str()).cloned()).collect()
}

/// `readGivenAnswers`: the answers of the body, or `None` when it is not a list of them.
pub fn read_given_answers(raw: &Value) -> Option<Vec<(String, String)>> {
    let list = raw.as_array().filter(|l| !l.is_empty())?;
    let given: Vec<(String, String)> = list
        .iter()
        .map(|a| (a["id"].as_str().unwrap_or_default().to_string(), a["answer"].as_str().unwrap_or_default().trim().to_string()))
        .collect();
    let ids: BTreeSet<&str> = given.iter().map(|(id, _)| id.as_str()).collect();
    (ids.len() == given.len() && given.iter().all(|(id, answer)| !id.is_empty() && !answer.is_empty())).then_some(given)
}

/// Writes the answers down: from here on they are owed to the agent.
pub fn record_answers(db: &Connection, given: &[(String, String)], comment_id: &str) -> Result<()> {
    let at = iso_time(now_ms());
    let write = db.unchecked_transaction()?;
    for (id, answer) in given {
        let sql = "UPDATE open_questions SET status = 'answered', answer = ?, answer_comment_id = ?, closed_at = ? WHERE id = ? AND status = 'open'";
        write.execute(sql, params![answer, comment_id, at, id])?;
    }
    write.commit()
}

/// The answers owed to a card's agent, or `None` when it has them all.
pub fn owed_answers_message(db: &Connection, task_id: &str) -> Option<OwedMessage> {
    let sql = "SELECT id, question, answer, answer_comment_id FROM open_questions \
               WHERE task_id = ? AND answer IS NOT NULL AND delivered_at IS NULL ORDER BY closed_at ASC, rowid ASC";
    let read = || -> Result<Vec<(String, String, String, Option<String>)>> {
        let mut statement = db.prepare_cached(sql)?;
        let rows = statement.query_map([task_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
        rows.collect()
    };
    let rows = read().ok().filter(|r| !r.is_empty())?;
    let mut comment_ids: Vec<String> = Vec::new();
    for id in rows.iter().filter_map(|r| r.3.clone()).filter(|id| !id.is_empty()) {
        if !comment_ids.contains(&id) {
            comment_ids.push(id);
        }
    }
    Some(OwedMessage {
        text: rows.iter().map(|(id, question, answer, _)| format!("{} {answer}", answer_lead(id, question))).collect::<Vec<_>>().join("\n\n"),
        comment_ids,
        ids: rows.into_iter().map(|r| r.0).collect(),
    })
}

/// Somebody else hands these over: the node that runs the card, or the brief of a new run.
pub fn set_delivered(db: &Connection, ids: &[String]) -> Result<()> {
    let at = iso_time(now_ms());
    for id in ids {
        db.execute("UPDATE open_questions SET delivered_at = ? WHERE id = ?", [&at, id])?;
    }
    Ok(())
}

/// Marks as delivered the owed answers of this chat that `content`, a message just stored in it, carries.
pub fn mark_answers_delivered(db: &Connection, topic_id: &str, content: &str) -> Result<bool> {
    let mut statement = db.prepare_cached("SELECT id, question FROM open_questions WHERE topic_id = ? AND answer IS NOT NULL AND delivered_at IS NULL")?;
    let owed: Vec<(String, String)> = statement.query_map([topic_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_>>()?;
    let carried: Vec<String> = owed.into_iter().filter(|(id, question)| content.contains(&answer_lead(id, question))).map(|(id, _)| id).collect();
    set_delivered(db, &carried)?;
    Ok(!carried.is_empty())
}

/// The questions of a card that runs on a node, as the node lists them now: new ones appear here under the same id, the
/// ones it no longer lists were withdrawn there. `topic_id` holds the card itself: its chat is on the other machine.
pub fn mirror_node_questions(db: &Connection, task_id: &str, listed: &[Value]) -> Result<bool> {
    let here = format!("task:{task_id}");
    let mut changed = false;
    let known: Vec<String> = db.prepare_cached("SELECT id FROM open_questions WHERE task_id = ?")?.query_map([task_id], |r| r.get(0))?.collect::<Result<_>>()?;
    for q in listed {
        let Some(id) = q["id"].as_str().filter(|id| !known.iter().any(|k| k == id)) else { continue };
        let mut body = Map::new();
        for key in ["class", "images", "options"] {
            if let Some(v) = q.get(key).filter(|v| !v.is_null()) {
                body.insert(key.into(), v.clone());
            }
        }
        let sql = "INSERT OR IGNORE INTO open_questions (id, topic_id, task_id, question, options_json, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)";
        db.execute(sql, params![id, here, task_id, q["question"].as_str(), Value::Object(body).to_string(), q["createdAt"].as_str()])?;
        changed = true;
    }
    let mine: Vec<String> = db
        .prepare_cached("SELECT id FROM open_questions WHERE task_id = ? AND topic_id = ? AND status = 'open'")?
        .query_map([task_id, &here], |r| r.get(0))?
        .collect::<Result<_>>()?;
    for id in mine.iter().filter(|id| !listed.iter().any(|q| q["id"] == id.as_str())) {
        db.execute("UPDATE open_questions SET status = 'withdrawn', closed_at = ? WHERE id = ?", [&iso_time(now_ms()), id])?;
        changed = true;
    }
    Ok(changed)
}

/// `waitsBesideQuestions`: does the card wait beside what its agent asked while it goes on?
pub fn waits_beside_questions(waits: bool, wait_on_person: &Value, open_questions: &Value) -> bool {
    let open = open_questions.as_array().map(Vec::as_slice).unwrap_or_default();
    waits && (open.is_empty() || (wait_on_person["reason"] == "question" && !open.iter().any(|q| q["question"] == wait_on_person["detail"])))
}
