//! Questions a card asks while its agent goes on (`server/services/card-questions.ts`, `shared/person-turns.ts`).
//!
//! The question is a row of `open_questions` that names the card. The answer given on the card is written on the same row
//! BEFORE anybody tries to deliver it, and the row says it was delivered only when the message that carries it is stored in
//! the agent's chat, or when the agent read it on the card during its turn (`answers_read_in`). So the row is the queue: a restart, a turn that dies or a new session leave the answer owed.

use std::collections::{BTreeSet, HashMap};

use rusqlite::{params, Connection, OptionalExtension, Result, Row};
use serde_json::{json, Map, Value};

use crate::js::{iso_time, now_ms, stringify};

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
    /// `OwedAnswer`: `{ id, question, answer, commentId }`.
    pub answers: Vec<Value>,
}

/// An answer as a person gives it. `change`: it takes the place of the one already given.
#[derive(Debug, Clone, PartialEq)]
pub struct GivenAnswer {
    pub id: String,
    pub answer: String,
    pub change: bool,
}

/// How the message that answers a question begins (`openQuestionAnswerLead`).
pub fn answer_lead(id: &str, question: &str) -> String {
    format!("Answer to open question {} «{question}»:", id.chars().take(LEAD_ID_CHARS).collect::<String>())
}

const CARD_ANSWERS_HEADING: &str =
    "answers the person gave to this card's questions (act on them now: once its agent has read them here they are not sent again):";
/// The start of a tool's result that reaches the model whatever its length: the runtimes cut a long one, and the chat keeps it whole.
const ALWAYS_READ_UNITS: usize = 20_000;

fn said<'a>(answer: &'a Value, key: &str) -> &'a str {
    answer[key].as_str().unwrap_or_default()
}

/// One answer as its agent reads it (`cardAnswerLine`): the whole line is the receipt.
pub(crate) fn card_answer_line(owed: &Value) -> String {
    let answering: String = said(owed, "commentId").chars().take(LEAD_ID_CHARS).collect();
    format!("  ({answering}) «{}»: {}", said(owed, "question"), stringify(&said(owed, "answer").into()))
}

/// The answers its agent has not received, as lines for it to read on the card (`cardAnswerLines`): in `get_task`, before a
/// thread whose length can cut what follows, and in the refusal of a delivery that does not reply to them.
pub fn card_answer_lines(owed: &[Value]) -> Vec<String> {
    let heading = (!owed.is_empty()).then(|| CARD_ANSWERS_HEADING.to_string());
    heading.into_iter().chain(owed.iter().map(card_answer_line)).collect()
}

/// The owed answers these results handed to the agent whole (`answersReadIn`). In doubt one is not among them, and is sent.
pub fn answers_read_in(owed: &[Value], reads: &[String]) -> Vec<Value> {
    let start = |text: &str| -> String {
        let mut units = 0;
        text.chars().take_while(|c| { units += c.len_utf16(); units <= ALWAYS_READ_UNITS }).collect()
    };
    let starts: Vec<String> = reads.iter().map(|text| start(text)).collect();
    let was_read = |a: &&Value| !said(a, "commentId").is_empty() && starts.iter().any(|text| text.contains(&card_answer_line(a)));
    owed.iter().filter(was_read).cloned().collect()
}

/// The results of these messages that show the card's answers to its agent (`taskReadsOf`): `get_task` that went well,
/// `update_task` refused.
pub fn task_reads_of(messages: &[Value]) -> Vec<String> {
    let blocks = messages.iter().filter(|m| m["role"] == "assistant").flat_map(|m| m["blocks"].as_array().into_iter().flatten());
    blocks
        .filter(|b| b["kind"] == "tool")
        .map(|b| &b["toolCall"])
        .filter(|call| {
            let tool = match call["status"].as_str() {
                Some("success") => "get_task",
                Some("error") => "update_task",
                _ => return false,
            };
            call["name"].as_str().and_then(|n| n.strip_suffix(tool)).is_some_and(|before| before.is_empty() || before.ends_with('_'))
        })
        .filter_map(|call| [&call["detail"]["result"], &call["result"], &call["error"]].into_iter().find_map(|r| r.as_str().filter(|t| !t.is_empty())))
        .map(str::to_string)
        .collect()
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
    // The asker's own words: the question in one sentence and what a yes does. A card shows them as the chat does.
    let words: Vec<(&str, String)> = ["short", "yes"].into_iter().filter_map(|key| Some((key, body[key].as_str()?.to_string()))).collect();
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
    for (key, value) in words {
        out.insert(key.into(), value.into());
    }
    out.insert("options".into(), options);
    out.insert("createdAt".into(), text("created_at")?.into());
    Ok(Value::Object(out))
}

fn owed_of(row: &Row) -> Result<Value> {
    let text = |name: &str| row.get::<_, Option<String>>(name).map(Option::unwrap_or_default);
    Ok(json!({ "id": text("id")?, "question": text("question")?, "answer": text("answer")?, "commentId": text("answer_comment_id")? }))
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
                owed_of(row)?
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

/// The questions these answers are for (`{ question, before? }`, `before` = the answer this one replaces), or `None` when
/// one of them can no longer be answered on this card.
pub fn questions_answered(db: &Connection, task_id: &str, given: &[GivenAnswer]) -> Option<Vec<Value>> {
    let open = card_questions_for(db, &[task_id.to_string()]).remove(task_id).unwrap_or_default().open;
    let answered = |id: &str| {
        let sql = format!("SELECT question, answer FROM open_questions WHERE id = ? AND task_id = ? AND status = 'answered' AND answer IS NOT NULL AND {CARD_STILL_OPEN}");
        let row = db.query_row(&sql, [id, task_id], |r| Ok(json!({ "question": r.get::<_, String>(0)?, "before": r.get::<_, String>(1)? })));
        row.optional().ok().flatten()
    };
    let of = |g: &GivenAnswer| match open.iter().find(|q| q["id"] == g.id.as_str()) {
        Some(q) => Some(json!({ "question": q["question"] })),
        None => g.change.then(|| answered(&g.id)).flatten(),
    };
    given.iter().map(of).collect()
}

/// `readGivenAnswers`: the answers of the body, or `None` when it is not a list of them.
pub fn read_given_answers(raw: &Value) -> Option<Vec<GivenAnswer>> {
    let list = raw.as_array().filter(|l| !l.is_empty())?;
    let given: Vec<GivenAnswer> = list
        .iter()
        .map(|a| GivenAnswer { id: said(a, "id").to_string(), answer: said(a, "answer").trim().to_string(), change: a["change"] == true })
        .collect();
    let ids: BTreeSet<&str> = given.iter().map(|g| g.id.as_str()).collect();
    (ids.len() == given.len() && given.iter().all(|g| !g.id.is_empty() && !g.answer.is_empty())).then_some(given)
}

/// Writes the answers down, all of them or none: from here on they are owed to the agent. False when one of them found its
/// question closed: somebody answered first, from another device, and nothing is written.
pub fn record_answers(db: &Connection, given: &[GivenAnswer], comment_id: &str) -> Result<bool> {
    let at = iso_time(now_ms());
    let write = db.unchecked_transaction()?;
    for GivenAnswer { id, answer, change } in given {
        let sql = "UPDATE open_questions SET status = 'answered', answer = ?, answer_comment_id = ?, closed_at = ?, delivered_at = NULL \
                   WHERE id = ? AND (status = 'open' OR (? AND status = 'answered'))";
        if write.execute(sql, params![answer, comment_id, at, id, change])? == 0 {
            return Ok(false); // the transaction dropped here takes back what it wrote
        }
    }
    write.commit()?;
    Ok(true)
}

/// The answers owed to a card's agent, or `None` when it has them all.
pub fn owed_answers_message(db: &Connection, task_id: &str) -> Option<OwedMessage> {
    let sql = "SELECT id, question, answer, answer_comment_id FROM open_questions \
               WHERE task_id = ? AND answer IS NOT NULL AND delivered_at IS NULL ORDER BY closed_at ASC, rowid ASC";
    let read = || -> Result<Vec<Value>> { db.prepare_cached(sql)?.query_map([task_id], owed_of)?.collect() };
    let answers = read().ok().filter(|r| !r.is_empty())?;
    let mut comment_ids: Vec<String> = Vec::new();
    for id in answers.iter().map(|a| said(a, "commentId")).filter(|id| !id.is_empty()) {
        if !comment_ids.iter().any(|known| known == id) {
            comment_ids.push(id.to_string());
        }
    }
    Some(OwedMessage { text: answers.iter().map(answer_words).collect::<Vec<_>>().join("\n\n"), comment_ids, answers })
}

/// One owed answer in the message that hands it over.
fn answer_words(owed: &Value) -> String {
    format!("{} {}", answer_lead(said(owed, "id"), said(owed, "question")), said(owed, "answer"))
}

/// These very answers are with the agent. One changed meanwhile is another answering of the same row, and stays owed.
pub fn set_delivered(db: &Connection, answers: &[Value]) -> Result<()> {
    let at = iso_time(now_ms());
    for a in answers {
        let sql = "UPDATE open_questions SET delivered_at = ? WHERE id = ? AND COALESCE(answer_comment_id, '') = ?";
        db.execute(sql, [at.as_str(), said(a, "id"), said(a, "commentId")])?;
    }
    Ok(())
}

/// Marks as delivered the owed answers of this chat that `content`, a message just stored in it, carries: this very
/// answer (`carriesThisAnswer`), not an earlier one to the same question.
pub fn mark_answers_delivered(db: &Connection, topic_id: &str, content: &str) -> Result<bool> {
    let sql = "SELECT id, question, answer, answer_comment_id FROM open_questions WHERE topic_id = ? AND answer IS NOT NULL AND delivered_at IS NULL";
    let owed: Vec<Value> = db.prepare_cached(sql)?.query_map([topic_id], owed_of)?.collect::<Result<_>>()?;
    let content = format!("{content}\n\n");
    let carried: Vec<Value> = owed.into_iter().filter(|a| content.contains(&format!("{}\n\n", answer_words(a)))).collect();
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
