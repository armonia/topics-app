//! `server/close-state/reader.ts`, the conversation half: how a chat ends and
//! whether anything reached it after its last words.

use serde_json::Value;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};
use topics_server_shared::shared::prompt_number::has_machine_mark;

use super::phrase::{self, Reading, Said};

type Sql<T> = rusqlite::Result<T>;

/// The end of a conversation, as far as the verdict needs it.
#[derive(Default, Clone)]
pub(crate) struct Tail {
    pub empty: bool,
    /// A row is still being written: good for one pass only.
    pub unsettled: bool,
    pub phrase: Reading,
    pub phrase_is_last: bool,
    pub stands: bool,
    pub asks: bool,
    pub questions: bool,
    /// When something else last reached the chat.
    pub broken_at: Option<String>,
    pub unanswered: bool,
    pub cut_short: bool,
    pub last_at: String,
    pub last_order: Option<f64>,
}

const TAIL_PAGE: i64 = 3;
/// Past this many rows with nobody writing, the ending is not one to reason about.
const TAIL_ROWS: i64 = 60;
const CUT_SHORT: [&str; 4] = ["error", "stopped", "cut-by-restart", "closed-outside"];
const CHANNEL_AUTHOR: &str = "<messaggio da="; // allow-italian: the tag the channels write
const MACHINE_ROW_SQL: &str = "typeof(blocks) = 'text' AND (blocks LIKE '%\"kind\":\"goal-nudge\"%' OR blocks LIKE '%\"kind\":\"command-wake\"%')";

/// Who opened a `user` row.
#[derive(PartialEq, Clone, Copy)]
enum Opener {
    Person,
    EndOfWork,
    Continued,
    News,
}

fn opener_of(content: Option<&str>, blocks: Option<&str>) -> Opener {
    // Unreadable marks claim nothing: the person's.
    let value: Value = blocks.and_then(|b| serde_json::from_str(b).ok()).filter(Value::is_array).unwrap_or_else(|| Value::Array(Vec::new()));
    let marks = value.as_array().map(Vec::as_slice).unwrap_or_default();
    let has = |kind: &str| marks.iter().any(|b| b["kind"] == kind);
    if let Some(nudge) = marks.iter().find(|b| b["kind"] == "hook-nudge") {
        return match () {
            () if nudge["byPerson"] == true => Opener::Person,
            () if nudge["endOfWork"] == true => Opener::EndOfWork,
            () => Opener::News,
        };
    }
    if has("dispatched-envelope") && content.is_some_and(|c| c.contains(CHANNEL_AUTHOR)) {
        return Opener::Person;
    }
    if has_machine_mark(Some(&value)) || has("agent-message") {
        return Opener::News;
    }
    if has("tool-budget-resume") { Opener::Continued } else { Opener::Person }
}

struct Row {
    rowid: i64,
    role: String,
    content: Option<String>,
    at: Option<String>,
    position: Option<f64>,
    partial: bool,
    ended: Option<String>,
    marks: Option<String>,
}

fn rows_back(db: &Connection, session_key: &str, limit: i64, offset: i64) -> Sql<Vec<Row>> {
    let mut query = db.prepare_cached(
        "SELECT rowid, role, CASE WHEN typeof(content) = 'text' THEN content END, timestamp, sort_order, COALESCE(partial, 0), end_reason,
                CASE WHEN role = 'user' AND typeof(blocks) = 'text' THEN blocks END
           FROM messages WHERE session_key = ? ORDER BY sort_order DESC, timestamp IS NULL DESC, timestamp DESC, rowid DESC LIMIT ? OFFSET ?",
    )?;
    let rows = query.query_map(params![session_key, limit, offset], |r| {
        Ok(Row {
            rowid: r.get(0)?,
            role: r.get(1)?,
            content: r.get(2)?,
            at: r.get(3)?,
            position: r.get(4)?,
            partial: r.get::<_, i64>(5)? != 0,
            ended: r.get(6)?,
            marks: r.get(7)?,
        })
    })?;
    rows.collect()
}

/// What an assistant row is when no turn closed it.
fn notice_kind(db: &Connection, rowid: i64) -> Sql<Option<&'static str>> {
    let sql = format!(
        "SELECT COALESCE(blocks LIKE '%\"kind\":\"goal-stop\"%', 0), COALESCE({MACHINE_ROW_SQL}, 0), COALESCE(blocks LIKE '%\"kind\":\"error\"%', 0)
           FROM messages WHERE rowid = ? AND typeof(blocks) = 'text'"
    );
    let flags = db.query_row(&sql, [rowid], |r| Ok((r.get::<_, bool>(0)?, r.get::<_, bool>(1)?, r.get::<_, bool>(2)?))).optional()?;
    Ok(flags.and_then(|(stop, machine, failure)| {
        if stop {
            Some("stop-line")
        } else if machine {
            Some("notice")
        } else {
            failure.then_some("failure")
        }
    }))
}

/// Walks a chat back from its end: its last words, and whether anything reached it after them.
pub(crate) fn read_tail(db: &Connection, session_key: &str, phrases: &[String]) -> Sql<Tail> {
    let mut tail = Tail { empty: true, ..Tail::default() };
    let (mut turn_end, mut words) = (false, false);
    let (mut row, mut size) = (0, TAIL_PAGE);
    while row < TAIL_ROWS {
        let page = rows_back(db, session_key, size, row)?;
        let read = page.len() as i64;
        for m in page {
            let is_last = row == 0;
            row += 1;
            if is_last {
                tail.empty = false;
                tail.last_at = m.at.clone().unwrap_or_default();
                tail.last_order = m.position;
            }
            let broke = |tail: &mut Tail| {
                tail.broken_at.get_or_insert_with(|| m.at.clone().unwrap_or_else(|| "9".into()));
            };
            if m.role == "user" {
                let opener = opener_of(m.content.as_deref(), m.marks.as_deref());
                if opener == Opener::Person && !turn_end && !words {
                    tail.unanswered = true;
                }
                if opener == Opener::Person || opener == Opener::News {
                    broke(&mut tail);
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
                    tail.cut_short = true;
                    turn_end = true;
                }
                continue;
            }
            let notice = if m.ended.is_none() { notice_kind(db, m.rowid)? } else { None };
            if notice == Some("stop-line") {
                continue;
            }
            if notice == Some("notice") {
                broke(&mut tail);
                if words {
                    return Ok(tail);
                }
                continue;
            }
            if !turn_end && (m.ended.is_some() || notice == Some("failure")) {
                turn_end = true;
                tail.cut_short = notice == Some("failure") || m.ended.as_deref().is_some_and(|e| CUT_SHORT.contains(&e));
            }
            let Some(content) = m.content.as_deref().filter(|c| !c.trim().is_empty()) else { continue };
            let said = phrase::read(content, phrases);
            let (asks, questions) = (said.asks, said.questions);
            if !words || (tail.phrase.verdict.is_none() && said.verdict.is_some()) {
                tail.phrase = said;
                tail.phrase_is_last = is_last;
            }
            words = true;
            tail.asks |= asks;
            tail.questions |= questions;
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

/// Is the end-of-work turn on record, once the chat said it can be closed?
pub(crate) fn follow_up_done(db: &Connection, session_key: &str, declared_at: Option<&str>, phrases: &[String]) -> Sql<bool> {
    let mut rows = rows_back(db, session_key, TAIL_ROWS, 0)?;
    let mut openers: Vec<Option<Opener>> = rows.iter().map(|r| (r.role == "user").then(|| opener_of(r.content.as_deref(), r.marks.as_deref()))).collect();
    if let Some(start) = openers.iter().position(|o| *o == Some(Opener::Person)) {
        rows.truncate(start);
        openers.truncate(start);
    }
    let (mut said, mut asked, mut done) = (false, false, false);
    for (r, opener) in rows.iter().zip(&openers).rev() {
        if declared_at.is_some_and(|d| r.at.as_deref().unwrap_or("") > d) {
            said = true;
        }
        if *opener == Some(Opener::EndOfWork) && said {
            (asked, done) = (true, false);
        } else if *opener == Some(Opener::News) {
            asked = false;
        } else if r.role == "assistant" && asked {
            done = !r.partial && r.ended.as_deref() == Some("done");
        }
        if r.role == "assistant" && declared_at.is_none() && phrase::read(r.content.as_deref().unwrap_or(""), phrases).verdict == Some(Said::Closable) {
            said = true;
        }
    }
    Ok(done)
}

/// Did the person write after this moment, here or from a channel?
pub(crate) fn person_wrote_after(db: &Connection, session_key: &str, at: &str) -> Sql<bool> {
    let mut query = db.prepare_cached(
        "SELECT CASE WHEN typeof(content) = 'text' THEN content END, CASE WHEN typeof(blocks) = 'text' THEN blocks END
           FROM messages WHERE session_key = ? AND role = 'user' AND timestamp > ?",
    )?;
    let mut rows = query.query_map([session_key, at], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?)))?;
    rows.try_fold(false, |found, row| row.map(|(c, b)| found || opener_of(c.as_deref(), b.as_deref()) == Opener::Person))
}
