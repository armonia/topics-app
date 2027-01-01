//! A reply to a question nothing in memory knows about: the server restarted
//! between the press and the asker coming back. The thread still holds both.
//!
//! Only a reply recorded as owed when the person gave it is ever read back: a
//! thread alone does not say whether its asker already had it, so without that
//! record the question is asked anew.

//!
//! A reply has one delivery, whichever road takes it: the `deliveries` row named
//! after the person's comment says it is owed, then who took it, the asker that
//! read the thread or the message the board sends.

use topics_server_core::rusqlite::{params, Connection, Result};

use crate::ports::ReplyTaken;
use crate::pure::board_parking::is_board_action_label;
use crate::pure::board_questions::{is_person_speech, is_thread_speech, pending_question_comment, ThreadRow, CONFIRM_OPTION};
use crate::pure::comment_author::is_agent_author;
use crate::pure::js_text::trim;
use crate::service::core::has_column;

/// The `deliveries` rows of the replies to a card's question.
const KIND: &str = "card-ask";
/// A question whose asker holds its answer, in the key.
const READ: &str = "card-ask-read";
/// Where the reply is, in `detail`: nobody has it yet, or who took it.
const OWED: &str = "owed";
const BY_ASKER: &str = "asker";
const BY_MESSAGE: &str = "message";
/// The line a question carries when it comes back because its reply could not be handed over.
const NOTE_IT: &str = "La tua risposta non è partita: confermi?"; // allow-italian: line on the card
const NOTE_EN: &str = "Your answer did not go through: confirm?";

/// That line, naming what the person had chosen, in the language of the install.
pub(super) fn unsent_note(db: &Connection, words: &str) -> String {
    let sql = "SELECT output_language FROM app_settings WHERE id = 1";
    let english = db.query_row(sql, [], |r| r.get::<_, Option<String>>(0)).ok().flatten().as_deref() == Some("en");
    let chosen: String = words.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(120).collect();
    if english {
        format!("{NOTE_EN} (you had chosen: {chosen})")
    } else {
        format!("{NOTE_IT} (avevi scelto: {chosen})") // allow-italian: line on the card
    }
}

/// The row as the question was first written: the same question, with or without the line.
pub(super) fn without_note(said: &str) -> String {
    let Some(at) = [NOTE_IT, NOTE_EN].iter().find_map(|lead| said.find(lead)) else { return said.to_string() };
    let rest = said[at..].find('\n').map_or("", |n| &said[at + n..]);
    format!("{}{rest}", said[..at].trim_end())
}

pub(super) struct Reply {
    pub id: String,
    pub words: String,
    /// Nothing said since, and nothing the board runs itself: the words can still be handed over.
    pub clean: bool,
}

pub(super) struct Replied {
    pub ask_id: String,
    /// The person's reply to this very question, if what they said was one.
    pub reply: Option<Reply>,
}

fn thread(db: &Connection, task_id: &str) -> Result<Vec<ThreadRow>> {
    let quiet = if has_column(db, "task_comments", "quiet") { "COALESCE(quiet, 0)" } else { "0" };
    let sql = format!("SELECT id, author, content, kind, message_id, {quiet} FROM task_comments WHERE task_id = ? ORDER BY created_at, rowid");
    let mut statement = db.prepare(&sql)?;
    let rows = statement.query_map([task_id], |r| {
        Ok(ThreadRow { id: r.get(0)?, author: r.get(1)?, content: r.get(2)?, kind: r.get(3)?, message_id: r.get(4)?, quiet: Some(r.get::<_, i64>(5)? != 0) })
    })?;
    rows.collect()
}

/// The first thing a person said after the row at `at`.
fn first_reply(rows: &[ThreadRow], at: usize) -> Option<usize> {
    let after = rows.get(at + 1..)?;
    after.iter().position(|r| is_person_speech(r.kind.as_deref(), r.author.as_deref(), r.quiet)).map(|i| at + 1 + i)
}

fn is_spoken(r: &ThreadRow) -> bool {
    is_thread_speech(r.kind.as_deref()) && r.quiet != Some(true)
}

fn last_asking(rows: &[ThreadRow], written: &str) -> Option<usize> {
    rows.iter().rposition(|r| is_spoken(r) && is_agent_author(r.author.as_deref()) && without_note(&r.content) == written)
}

/// The last row asking exactly `written`, and whether the card is still waiting on it.
pub(super) fn asking_row(db: &Connection, task_id: &str, written: &str) -> Option<(String, bool)> {
    let rows = thread(db, task_id).map_err(|e| eprintln!("[tasks] question on the card: {e}")).ok()?;
    let at = last_asking(&rows, written)?;
    Some((rows[at].id.clone()?, pending_question_comment(&rows) == Some(at)))
}

/// Its asker was already answered: such a row is never opened again.
pub(super) fn was_read(db: &Connection, ask_id: &str) -> bool {
    let sql = "SELECT COUNT(*) FROM deliveries WHERE key = ?1";
    db.query_row(sql, [format!("{READ}:{ask_id}")], |r| r.get::<_, i64>(0)).is_ok_and(|n| n > 0)
}

/// The last row asking exactly `written`, when a person has spoken after it.
pub(super) fn replied_row(db: &Connection, task_id: &str, written: &str) -> Option<Replied> {
    let rows = thread(db, task_id).map_err(|e| eprintln!("[tasks] reply left in the thread: {e}")).ok()?;
    let at = last_asking(&rows, written)?;
    let said = first_reply(&rows, at)?;
    let words = trim(&rows[said].content);
    // What the server or an agent said since means the reply went somewhere, or nowhere.
    let clean = !rows[said + 1..].iter().any(|r| is_spoken(r) && (is_agent_author(r.author.as_deref()) || r.author.as_deref() == Some("system")))
        && !is_board_action_label(Some(words))
        && words.to_lowercase() != CONFIRM_OPTION;
    let reply = rows[said].id.clone().filter(|id| pending_question_comment(&rows[..said]) == Some(at) && recorded(db, id));
    Some(Replied { ask_id: rows[at].id.clone()?, reply: reply.map(|id| Reply { id, words: words.to_string(), clean }) })
}

fn key(comment_id: &str) -> String {
    format!("{KIND}:{comment_id}")
}

fn recorded(db: &Connection, comment_id: &str) -> bool {
    db.query_row("SELECT COUNT(*) FROM deliveries WHERE key = ?1", [key(comment_id)], |r| r.get::<_, i64>(0)).is_ok_and(|n| n > 0)
}

/// A person's reply saved through the board, on the question the card was waiting on: owed to its asker.
pub fn owe_reply(db: &Connection, comment_id: &str, now: &str) -> Result<()> {
    let task: String = db.query_row("SELECT task_id FROM task_comments WHERE id = ?1", [comment_id], |r| r.get(0))?;
    let rows = thread(db, &task)?;
    let Some(at) = rows.iter().position(|r| r.id.as_deref() == Some(comment_id)) else { return Ok(()) };
    let said = &rows[at];
    if !is_person_speech(said.kind.as_deref(), said.author.as_deref(), said.quiet) {
        return Ok(());
    }
    let Some(asked) = pending_question_comment(&rows[..at]).and_then(|i| rows[i].id.as_deref()) else { return Ok(()) };
    // The asker was faster than the row: a button saves the words after handing them over.
    let read = "SELECT COUNT(*) FROM deliveries WHERE key = ?1";
    if db.query_row(read, [format!("{READ}:{asked}")], |r| r.get::<_, i64>(0))? > 0 {
        return Ok(());
    }
    let sql = "INSERT INTO deliveries (key, kind, state, detail, created_at, updated_at) VALUES (?1, ?2, 'pending', ?3, ?4, ?4) ON CONFLICT(key) DO NOTHING";
    db.execute(sql, params![key(comment_id), KIND, OWED, now])?;
    Ok(())
}

/// Moves the reply from `from` to `to`. False when it was not there.
fn pass(db: &Connection, comment_id: &str, from: &str, to: &str, now: &str) -> Result<bool> {
    let sql = "UPDATE deliveries SET state = 'delivered', detail = ?3, updated_at = ?4 WHERE key = ?1 AND detail = ?2";
    Ok(db.execute(sql, params![key(comment_id), from, to, now])? == 1)
}

/// The asker takes the reply `comment_id` from the thread. Told once that a message got there first.
pub fn take_for_asker(db: &Connection, comment_id: &str, now: &str) -> Result<ReplyTaken> {
    if pass(db, comment_id, OWED, BY_ASKER, now)? {
        return Ok(ReplyTaken::Fresh);
    }
    let told = pass(db, comment_id, BY_MESSAGE, BY_ASKER, now)?;
    Ok(if told { ReplyTaken::SentAsMessage } else { ReplyTaken::Before })
}

/// The board sends the comment as a message: false when its asker already holds it.
pub fn mark_sent(db: &Connection, comment_id: &str, now: &str) -> Result<bool> {
    pass(db, comment_id, OWED, BY_MESSAGE, now)?;
    Ok(!held_by_asker(db, comment_id))
}

pub fn held_by_asker(db: &Connection, comment_id: &str) -> bool {
    taken_by(db, comment_id, BY_ASKER)
}

pub(super) fn sent_as_message(db: &Connection, comment_id: &str) -> bool {
    taken_by(db, comment_id, BY_MESSAGE)
}

fn taken_by(db: &Connection, comment_id: &str, by: &str) -> bool {
    let sql = "SELECT COUNT(*) FROM deliveries WHERE key = ?1 AND detail = ?2";
    db.query_row(sql, params![key(comment_id), by], |r| r.get::<_, i64>(0)).is_ok_and(|n| n > 0)
}

/// Whoever asked `ask_id` got the reply given on the card while the server stood:
/// saved, or after a restart the thread would hand it out again.
pub fn mark_reply_read(db: &Connection, ask_id: &str, now: &str) -> Result<()> {
    let sql = "INSERT INTO deliveries (key, kind, state, created_at, updated_at) VALUES (?1, ?2, 'delivered', ?3, ?3) ON CONFLICT(key) DO NOTHING";
    db.execute(sql, params![format!("{READ}:{ask_id}"), KIND, now])?;
    let task: String = db.query_row("SELECT task_id FROM task_comments WHERE id = ?1", [ask_id], |r| r.get(0))?;
    let rows = thread(db, &task)?;
    let reply = rows.iter().position(|r| r.id.as_deref() == Some(ask_id)).and_then(|at| first_reply(&rows, at));
    if let Some(id) = reply.and_then(|said| rows[said].id.clone()) {
        pass(db, &id, OWED, BY_ASKER, now)?;
    }
    Ok(())
}
