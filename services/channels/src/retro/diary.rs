//! The lines of the allowed chats, kept for the days a retrospective needs. The texts of closed turns and of delivered
//! messages are emptied, so without this a day cannot be read back. Nothing is written while the feature is off.
use super::Config;
use crate::store::{Db, note, now_ms};
use std::sync::Arc;

/// A line is cut here, and says so (`cut_declared`).
pub const SAID_CHARS: usize = 2000;
const HEARD_CHARS: usize = 2000;
const QUOTE_CHARS: usize = 200;

pub(crate) fn init(c: &rusqlite::Connection) -> rusqlite::Result<()> {
    c.execute_batch(
        // conv: the conversation whose Topics chat saw the line (engine::conv_key). notice: a line of the service, not an answer.
        // split: the line has already been given to the model that divides a day
        "CREATE TABLE IF NOT EXISTS job_diary (
           id INTEGER PRIMARY KEY, turn_id INTEGER, conv TEXT, channel TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT,
           direction TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL, quote TEXT, t INTEGER NOT NULL,
           notice INTEGER NOT NULL DEFAULT 0, split INTEGER NOT NULL DEFAULT 0);
         CREATE INDEX IF NOT EXISTS job_diary_t ON job_diary(t);
         CREATE INDEX IF NOT EXISTS job_diary_thread ON job_diary(channel, chat, thread);
         CREATE INDEX IF NOT EXISTS job_diary_todo ON job_diary(conv, t) WHERE split = 0;",
    )
}

pub struct Diary {
    db: Db,
    cfg: Arc<Config>,
}

/// A message of a person that became a turn.
pub struct Heard<'a> {
    pub turn_id: i64,
    pub conv: &'a str,
    pub channel: &'a str,
    pub chat: &'a str,
    pub thread: Option<&'a str>,
    pub author: &'a str,
    pub text: &'a str,
    pub quote: Option<&'a str>,
    pub walled: bool,
    pub t: i64,
}

pub(super) fn cut(s: &str, max: usize) -> String {
    s.trim().chars().take(max).collect()
}

/// At most `max` characters, the note of the cut included: a line that stops halfway must not read as an unfinished answer.
pub(super) fn cut_declared(s: &str, max: usize) -> String {
    let s = s.trim();
    let all = s.chars().count();
    if all <= max {
        return s.to_string();
    }
    let note = format!(" [… tagliato: in tutto {all} caratteri]");
    match max.checked_sub(note.chars().count()) {
        Some(room) => s.chars().take(room).chain(note.chars()).collect(),
        None => cut(s, max),
    }
}

/// A real thread: a placeholder still to be opened (`threads.rs`) is not one yet.
fn real(thread: Option<&str>) -> Option<&str> {
    thread.filter(|t| !t.is_empty() && !crate::threads::is_marker(Some(t)))
}

impl Diary {
    pub fn new(db: Db, cfg: Arc<Config>) -> Self {
        Diary { db, cfg }
    }

    pub fn heard(&self, h: Heard) {
        if !self.cfg.allows(h.channel, h.chat) {
            return;
        }
        if h.walled && !self.cfg.guests {
            self.guest_left_out(h.channel, h.chat);
            return;
        }
        let text = if h.text.trim().is_empty() { "[file]".to_string() } else { cut_declared(h.text, HEARD_CHARS) };
        let quote = h.quote.map(|q| cut(q, QUOTE_CHARS)).filter(|q| !q.is_empty());
        let _ = self.db.lock().unwrap().execute(
            "INSERT INTO job_diary (turn_id, conv, channel, chat, thread, direction, author, text, quote, t, walled) VALUES (?1, ?2, ?3, ?4, ?5, 'in', ?6, ?7, ?8, ?9, ?10)",
            (h.turn_id, h.conv, h.channel, h.chat, real(h.thread), h.author, text, quote, h.t, h.walled),
        );
    }

    /// A message delivered to the chat, whoever queued it (the answer of a turn, `send`, `send-to`, a finished job).
    pub fn said(&self, channel: &str, chat: &str, thread: Option<&str>, origin: &str, text: &str, notice: bool) {
        if !self.cfg.allows(channel, chat) || text.trim().is_empty() {
            return;
        }
        let walled = crate::turn::origin_walled(&self.db, origin);
        if walled && !self.cfg.guests {
            return;
        }
        let c = self.db.lock().unwrap();
        let turn = crate::turn::origin_turn(&c, origin);
        // the conversation is the one of the person who last wrote in that place: a sender from elsewhere has its own
        let conv: Option<String> = c
            .query_row("SELECT conv FROM job_diary WHERE direction = 'in' AND channel = ?1 AND chat = ?2 AND thread IS ?3 AND walled = ?4 ORDER BY id DESC LIMIT 1", (channel, chat, real(thread), walled), |r| r.get(0))
            .ok()
            .flatten();
        let _ = c.execute(
            "INSERT INTO job_diary (turn_id, conv, channel, chat, thread, direction, author, text, t, notice, walled) VALUES (?1, ?2, ?3, ?4, ?5, 'out', 'assistant', ?6, ?7, ?8, ?9)",
            (turn, conv, channel, chat, real(thread), cut_declared(text, SAID_CHARS), now_ms(), notice, walled),
        );
    }

    /// Guests behind the wall run outside Topics: there is no chat to fork, and `guests` is off. Said once per chat.
    fn guest_left_out(&self, channel: &str, chat: &str) {
        let first = self.db.lock().unwrap().execute("INSERT OR IGNORE INTO once_done (name, t) VALUES (?1, ?2)", (format!("retro_guest:{channel}:{chat}"), now_ms())).unwrap_or(0) == 1;
        if first {
            note(&self.db, "retro_ospite_escluso", &format!("{channel}:{chat}: i messaggi degli ospiti girano fuori da Topics, non c'è una chat da copiare"));
        }
    }
}

/// A question of the main channel belongs to the thread its long work got afterwards, and so does the short answer left
/// in the channel ("on it"): question, answer and outcome are one job. A plain question gets no thread and stays with the
/// lines of the channel, to be divided. A line already divided never moves, nor does the answer to one.
pub fn follow_threads(c: &rusqlite::Connection) -> rusqlite::Result<usize> {
    let waiting: Vec<(i64, String, String)> = c
        .prepare("SELECT DISTINCT turn_id, channel, chat FROM job_diary WHERE thread IS NULL AND split = 0 AND turn_id > 0")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<_, _>>()?;
    let mut moved = 0;
    for (turn, channel, chat) in waiting {
        let Some(thread) = thread_of(c, turn, &channel, &chat)? else { continue };
        moved += c.execute(
            "UPDATE job_diary SET thread = ?1 WHERE turn_id = ?2 AND channel = ?3 AND chat = ?4 AND thread IS NULL AND split = 0
               AND NOT EXISTS (SELECT 1 FROM job_diary q WHERE q.turn_id = ?2 AND q.direction = 'in' AND q.split = 1)",
            (&thread, turn, &channel, &chat),
        )?;
    }
    Ok(moved)
}

/// The thread of a turn in this chat: its own, or the one of the background work it started. A job registered after the
/// answer opens the thread with its first line, and only the job's row learns it (`outbox.rs`, `thread_for`). Unlike
/// `threads::of_turn`, a closed thread counts: closing it is what starts the retrospective.
fn thread_of(c: &rusqlite::Connection, turn: i64, channel: &str, chat: &str) -> rusqlite::Result<Option<String>> {
    let found: Vec<String> = c
        .prepare(
            "SELECT thread FROM (SELECT 0 AS n, thread FROM turns WHERE id = ?1 AND channel = ?2 AND chat = ?3
                                 UNION ALL SELECT id, thread FROM bg_jobs WHERE turn_id = ?1 AND chat = ?3)
             WHERE thread IS NOT NULL ORDER BY n",
        )?
        .query_map((turn, channel, chat), |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(found.iter().find_map(|t| real(Some(t))).map(str::to_string))
}
