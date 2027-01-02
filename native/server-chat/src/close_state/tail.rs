//! The end of a conversation, as far as a close verdict needs it
//! (`server/close-state/reader.ts`).

use serde_json::Value;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension, Row};
use topics_server_shared::shared::prompt_number::{has_machine_mark, is_agent_block, machine_row_sql, opens_like_machine, AUDIT_NOTICE_SQL, CARD_NOTICE_SQL};

use super::phrase::{read_close_phrase, Reading, Said};
use crate::external::util::js_trim;

/// Most chats end with their answer: three rows find it, and a longer walk doubles its page.
const TAIL_PAGE: usize = 3;
/// Past this many rows with nobody writing, the ending is not one to reason about.
const TAIL_ROWS: usize = 60;
/// A turn that ended any of these ways did not finish its work.
const CUT_SHORT: [&str; 4] = ["error", "stopped", "cut-by-restart", "closed-outside"];
/// A channel turn carries the words of whoever wrote there inside this tag.
pub(super) const CHANNEL_AUTHOR: &str = "<messaggio da="; // allow-italian: the tag the channels write

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ChatTail {
    pub empty: bool,
    /// A row is still being written: this reading is good for one pass only.
    pub unsettled: bool,
    /// The newest words with a verdict; the end-of-work turn is part of the same ending.
    pub phrase: Reading,
    /// The last row is the message `phrase` was read from.
    pub phrase_is_last: bool,
    /// Where the agent's last words stand in the chat.
    pub said_at: Option<f64>,
    /// Nothing but the end-of-work turn came after those words.
    pub stands: bool,
    pub asks: bool,
    pub questions: bool,
    /// When something else last reached the chat: a declaration from before it is over.
    pub broken_at: Option<String>,
    pub unanswered: bool,
    pub cut_short: bool,
    pub last_at: String,
    pub last_order: Option<f64>,
}

/// Who opened a `user` row.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Opener {
    Person,
    EndOfWork,
    /// A row the turn before it took in: a resume, a steered message.
    Continued,
    /// A wake, a goal's or another hook's turn, an agent's message.
    News,
}

/// Unreadable marks claim nothing: the row is the person's.
fn marks_of(marks: Option<&str>) -> Value {
    marks.and_then(|m| serde_json::from_str(m).ok()).filter(Value::is_array).unwrap_or(Value::Null)
}

fn opener_of(content: Option<&str>, marks: Option<&str>) -> Opener {
    let marks = marks_of(marks);
    // Read by the turn it joined (CHAT-QUEUE-08), though written after that turn's row.
    if marks.as_array().is_some_and(|list| list.iter().any(|b| b["kind"] == "steered")) {
        return Opener::Continued;
    }
    writer_of(content, &marks)
}

fn writer_of(content: Option<&str>, marks: &Value) -> Opener {
    let list = marks.as_array().map(Vec::as_slice).unwrap_or_default();
    let has = |kind: &str| list.iter().any(|b| b["kind"] == kind);
    if let Some(nudge) = list.iter().find(|b| b["kind"] == "hook-nudge") {
        return match (crate::external::util::truthy(nudge.get("byPerson")), nudge["endOfWork"] == true) {
            (true, _) => Opener::Person,
            (_, true) => Opener::EndOfWork,
            _ => Opener::News,
        };
    }
    if has("dispatched-envelope") && content.is_some_and(|c| c.contains(CHANNEL_AUTHOR)) {
        return Opener::Person;
    }
    if has_machine_mark(Some(marks)) || list.iter().any(is_agent_block) {
        return Opener::News;
    }
    if has("tool-budget-resume") {
        Opener::Continued
    } else {
        Opener::Person
    }
}

/// How far back the last one who wrote to a chat is looked for.
const SPEAKER_ROWS: usize = 200;

/// Was it an agent, and not the person, who last wrote to this chat? The wakes, the nudges
/// and the hooks in between go on with what was asked. Nobody found: no.
pub fn agent_spoke_last(db: &Connection, session_key: &str) -> rusqlite::Result<bool> {
    let mut query = db.prepare_cached(
        "SELECT content, CASE WHEN typeof(blocks) = 'text' THEN blocks END FROM messages INDEXED BY idx_messages_session_order
    WHERE session_key = ? AND role = 'user' ORDER BY sort_order DESC LIMIT ?",
    )?;
    let mut rows = query.query(params![session_key, SPEAKER_ROWS as i64])?;
    while let Some(row) = rows.next()? {
        let (content, marks) = (text(row, 0)?, text(row, 1)?);
        let blocks: Value = marks.as_deref().and_then(|m| serde_json::from_str(m).ok()).unwrap_or(Value::Null);
        let list = blocks.as_array().map(Vec::as_slice).unwrap_or_default();
        if list.iter().any(is_agent_block) {
            return Ok(true);
        }
        let steered = list.iter().any(|b| b["kind"] == "steered");
        if steered || opener_of(content.as_deref(), marks.as_deref()) == Opener::Person {
            return Ok(false);
        }
    }
    Ok(false)
}

/// Did a person write this `user` row? Wakes, nudges and agents' messages are not theirs. A steered
/// message opens no turn, yet its words are still the person's: whoever collects requests asks this.
pub(crate) fn is_person_row(content: &str, marks: Option<&str>) -> bool {
    writer_of(Some(content), &marks_of(marks)) == Opener::Person
}

struct TailRow {
    rowid: i64,
    role: String,
    content: Option<String>,
    at: Option<String>,
    position: Option<f64>,
    partial: bool,
    ended: Option<String>,
    marks: Option<String>,
    /// The card's service line: no words of the agent's and nothing that reached the chat.
    card_notice: bool,
    /// The line of the request check: a machine row, though it is stored as a finished answer.
    audit_notice: bool,
}

/// A text column; anything else in it reads as nothing.
fn text(row: &Row, at: usize) -> rusqlite::Result<Option<String>> {
    Ok(row.get_ref(at)?.as_str().ok().map(str::to_string))
}

/// `INDEXED BY`: by `session_key` alone SQLite reads and sorts the whole chat for its last
/// three rows. The index is as old as the table (001-initial.sql).
fn rows_back_sql() -> String {
    format!(
        "SELECT rowid, role, content, timestamp, sort_order, COALESCE(partial, 0), end_reason,
         CASE WHEN role = 'user' AND typeof(blocks) = 'text' THEN blocks END,
         CASE WHEN role = 'assistant' THEN {CARD_NOTICE_SQL} END,
         CASE WHEN role = 'assistant' THEN {AUDIT_NOTICE_SQL} END
    FROM messages INDEXED BY idx_messages_session_order WHERE session_key = ? ORDER BY sort_order DESC, timestamp IS NULL DESC, timestamp DESC, rowid DESC LIMIT ? OFFSET ?"
    )
}

fn rows_back(db: &Connection, session_key: &str, limit: usize, offset: usize) -> rusqlite::Result<Vec<TailRow>> {
    let mut query = db.prepare_cached(&rows_back_sql())?;
    let rows = query
        .query_map(params![session_key, limit as i64, offset as i64], |r| {
            Ok(TailRow {
                rowid: r.get(0)?,
                role: text(r, 1)?.unwrap_or_default(),
                content: text(r, 2)?,
                at: text(r, 3)?,
                position: r.get(4)?,
                partial: r.get::<_, i64>(5)? != 0,
                ended: text(r, 6)?,
                marks: text(r, 7)?,
                card_notice: r.get::<_, Option<bool>>(8)?.unwrap_or(false),
                audit_notice: r.get::<_, Option<bool>>(9)?.unwrap_or(false),
            })
        })?
        .collect();
    rows
}

#[derive(PartialEq, Eq)]
enum Notice {
    StopLine,
    Machine,
    Failure,
}

/// What an assistant row is when no turn closed it.
fn notice_kind(db: &Connection, rowid: i64) -> rusqlite::Result<Option<Notice>> {
    let sql = format!(
        "SELECT blocks LIKE '%\"kind\":\"goal-stop\"%', {}, blocks LIKE '%\"kind\":\"error\"%' FROM messages WHERE rowid = ? AND typeof(blocks) = 'text'",
        machine_row_sql()
    );
    let found = db.prepare_cached(&sql)?.query_row([rowid], |r| Ok((r.get::<_, bool>(0)?, r.get::<_, bool>(1)?, r.get::<_, bool>(2)?))).optional()?;
    Ok(found.and_then(|(stop, machine, failure)| match (stop, machine, failure) {
        (true, ..) => Some(Notice::StopLine),
        (_, true, _) => Some(Notice::Machine),
        (.., true) => Some(Notice::Failure),
        _ => None,
    }))
}

/// Walks a chat back from its end: its last words, and whether anything reached it after them.
pub fn read_tail(db: &Connection, session_key: &str, phrases: &[String]) -> rusqlite::Result<ChatTail> {
    let mut tail = ChatTail { empty: true, ..ChatTail::default() };
    let (mut turn_end, mut words) = (false, false);
    let (mut row, mut size) = (0, TAIL_PAGE);
    let mut card_notices = 0;
    while row < TAIL_ROWS {
        let page = rows_back(db, session_key, size, row)?;
        let read = page.len();
        for m in page {
            // The newest row dates the chat and places it, a card's line included.
            if row == 0 {
                tail.empty = false;
                tail.last_at = m.at.clone().unwrap_or_default();
                tail.last_order = m.position;
            }
            let is_last = row == card_notices;
            row += 1;
            if m.card_notice {
                card_notices += 1;
                continue;
            }
            // An undated row sorts after every declaration.
            let when = || m.at.clone().unwrap_or_else(|| "9".into());
            if m.role == "user" {
                let opener = opener_of(m.content.as_deref(), m.marks.as_deref());
                if opener == Opener::Person && !turn_end && !words {
                    tail.unanswered = true;
                }
                if matches!(opener, Opener::Person | Opener::News) {
                    tail.broken_at.get_or_insert_with(when);
                    if words {
                        return Ok(tail);
                    }
                }
                continue;
            }
            if m.role != "assistant" {
                continue;
            }
            if m.partial {
                tail.unsettled = true;
                if !turn_end {
                    (tail.cut_short, turn_end) = (true, true);
                }
                continue;
            }
            let notice = if m.audit_notice {
                Some(Notice::Machine)
            } else if m.ended.is_none() {
                notice_kind(db, m.rowid)?
            } else {
                None
            };
            match notice {
                Some(Notice::StopLine) => continue,
                Some(Notice::Machine) => {
                    tail.broken_at.get_or_insert_with(when);
                    if words {
                        return Ok(tail);
                    }
                    continue;
                }
                _ => {}
            }
            let failed = notice == Some(Notice::Failure);
            if !turn_end && (m.ended.is_some() || failed) {
                turn_end = true;
                tail.cut_short = failed || m.ended.as_deref().is_some_and(|e| CUT_SHORT.contains(&e));
            }
            let content = m.content.as_deref().unwrap_or("");
            if js_trim(content).is_empty() {
                continue;
            }
            let said = read_close_phrase(content, phrases);
            tail.asks |= said.asks;
            tail.questions |= said.questions;
            if !words || (tail.phrase.verdict.is_none() && said.verdict.is_some()) {
                tail.phrase = said;
                tail.phrase_is_last = is_last;
            }
            tail.said_at = tail.said_at.or(m.position);
            words = true;
            // Something newer reached the chat: these words only tell what it still waited for.
            if tail.broken_at.is_some() {
                return Ok(tail);
            }
            tail.stands = true;
        }
        if read < size {
            return Ok(tail);
        }
        size *= 2;
    }
    tail.broken_at.get_or_insert_with(|| "9".into());
    Ok(tail)
}

/// Is the end-of-work turn on record as finished, once the chat said it can be
/// closed? The last answer decides, so a turn cut by a restart and resumed
/// counts as its resumption.
pub fn follow_up_done(db: &Connection, session_key: &str, declared_at: Option<&str>, phrases: &[String]) -> rusqlite::Result<bool> {
    let mut rows: Vec<(TailRow, Option<Opener>)> = Vec::new();
    for row in rows_back(db, session_key, TAIL_ROWS, 0)? {
        if row.card_notice {
            continue;
        }
        let opener = (row.role == "user").then(|| opener_of(row.content.as_deref(), row.marks.as_deref()));
        if opener == Some(Opener::Person) {
            break;
        }
        rows.push((row, opener));
    }
    let (mut said, mut asked, mut done) = (false, false, false);
    for (row, opener) in rows.into_iter().rev() {
        if declared_at.is_some_and(|at| row.at.as_deref().unwrap_or("") > at) {
            said = true;
        }
        if opener == Some(Opener::EndOfWork) && said {
            (asked, done) = (true, false);
        } else if opener == Some(Opener::News) {
            asked = false;
        } else if row.role == "assistant" && asked {
            done = !row.partial && row.ended.as_deref() == Some("done");
        }
        if row.role == "assistant" && declared_at.is_none() && read_close_phrase(row.content.as_deref().unwrap_or(""), phrases).verdict == Some(Said::Closable) {
            said = true;
        }
    }
    Ok(done)
}

/// Did the person write after this moment, here or from a channel?
pub fn person_wrote_after(db: &Connection, session_key: &str, at: &str) -> rusqlite::Result<bool> {
    let mut query = db.prepare_cached(
        "SELECT content, CASE WHEN typeof(blocks) = 'text' THEN blocks END FROM messages WHERE session_key = ? AND role = 'user' AND timestamp > ?",
    )?;
    let mut rows = query.query([session_key, at])?;
    while let Some(row) = rows.next()? {
        if opener_of(text(row, 0)?.as_deref(), text(row, 1)?.as_deref()) == Opener::Person {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The last message an owner of the install wrote after this moment, by id. Their words count also when they joined a
/// turn already open; a channel row counts only when its envelope says it is theirs, and one with no
/// mark only with the key every send of the app carries (`client_message_id`): another session that
/// posts here leaves the same bare row.
pub fn owner_wrote_after(db: &Connection, session_key: &str, at: &str) -> rusqlite::Result<Option<String>> {
    let mut query = db.prepare_cached(
        "SELECT content, CASE WHEN typeof(blocks) = 'text' THEN blocks END, client_message_id IS NOT NULL, id FROM messages
    WHERE session_key = ? AND role = 'user' AND timestamp > ? ORDER BY sort_order DESC",
    )?;
    let mut rows = query.query([session_key, at])?;
    while let Some(row) = rows.next()? {
        let (content, marks) = (text(row, 0)?, text(row, 1)?);
        let blocks: Value = marks.as_deref().and_then(|m| serde_json::from_str(m).ok()).unwrap_or(Value::Null);
        let list = blocks.as_array().map(Vec::as_slice).unwrap_or_default();
        let typed: bool = row.get(2)?;
        let theirs = match list.iter().find(|b| b["kind"] == "steered" || b["kind"] == "dispatched-envelope") {
            Some(b) if b["kind"] == "steered" => typed && !list.iter().any(is_agent_block),
            Some(envelope) => envelope["byPerson"] == true,
            // The server's own words reach a chat with no mark on them.
            None => (typed || !list.is_empty()) && opener_of(content.as_deref(), marks.as_deref()) == Opener::Person && !content.as_deref().is_some_and(opens_like_machine),
        };
        if theirs {
            return Ok(Some(row.get(3)?));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_end_of_a_chat_is_read_from_its_order() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE messages (id TEXT, session_key TEXT, role TEXT, content TEXT, blocks TEXT, timestamp TEXT, sort_order INTEGER, partial INTEGER, end_reason TEXT);
             CREATE INDEX idx_messages_session ON messages(session_key);
             CREATE INDEX idx_messages_session_order ON messages(session_key, sort_order);
             INSERT INTO messages (session_key, role, content, timestamp, sort_order) VALUES
               ('sk', 'user', 'first', '10:00', 0), ('sk', 'assistant', 'late', '10:05', 1), ('sk', 'assistant', 'tie-1', '10:04', 1),
               ('sk', 'assistant', 'tie-2', '10:04', 1), ('other', 'user', 'elsewhere', '11:00', 9);",
        )
        .unwrap();
        let said: Vec<_> = rows_back(&db, "sk", 60, 0).unwrap().into_iter().filter_map(|r| r.content).collect();
        assert_eq!(said, ["late", "tie-2", "tie-1", "first"]);
        let mut explain = db.prepare(&format!("EXPLAIN QUERY PLAN {}", rows_back_sql())).unwrap();
        let plan: Vec<String> = explain.query_map(params!["sk", 3, 0], |r| r.get(3)).unwrap().map(Result::unwrap).collect();
        assert!(plan.join(" | ").contains("idx_messages_session_order (session_key=?)"), "{plan:?}");
    }

    /// @covers KANBAN-REVIEW-REQUESTS-03
    #[test]
    fn the_line_of_the_request_check_reaches_the_chat_though_its_row_ended_done() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE messages (id TEXT, session_key TEXT, role TEXT, content TEXT, blocks TEXT, timestamp TEXT, sort_order INTEGER, partial INTEGER, end_reason TEXT);
             CREATE INDEX idx_messages_session_order ON messages(session_key, sort_order);
             INSERT INTO messages (session_key, role, content, blocks, timestamp, sort_order, end_reason) VALUES
               ('sk', 'user', 'two things', NULL, '10:00', 0, NULL),
               ('sk', 'assistant', 'You can close this.', NULL, '10:01', 1, 'done'),
               ('sk', 'assistant', 'Still open: the export.', '[{\"kind\":\"request-audit\"}]', '10:02', 2, 'done');",
        )
        .unwrap();
        let tail = read_tail(&db, "sk", &["you can close this".to_string()]).unwrap();
        assert_eq!((tail.broken_at.as_deref(), tail.stands), (Some("10:02"), false));
    }

    /// @covers KANBAN-REVIEW-REQUESTS-03
    #[test]
    fn another_agents_steer_is_not_the_persons_row() {
        for marks in [r#"[{"kind":"steered","byAgent":true}]"#, r#"[{"kind":"steered","route":{"kind":"channel"}}]"#] {
            assert!(!is_person_row("do it all", Some(marks)), "{marks}");
        }
        let own = Some(r#"[{"kind":"steered"}]"#);
        assert!(is_person_row("do it all", own));
        assert!(opener_of(Some("do it all"), own) == Opener::Continued);
    }
}
