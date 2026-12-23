//! The lines of the allowed chats, kept for the days a retrospective needs. The texts of closed turns and of delivered
//! messages are emptied, so without this a day cannot be read back. Nothing is written while the feature is off.
use super::Config;
use crate::store::{Db, note, now_ms};
use std::sync::Arc;

/// A line written by the assistant is cut here; the people's ones carry the request and keep more.
pub const SAID_CHARS: usize = 500;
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

fn cut(s: &str, max: usize) -> String {
    s.trim().chars().take(max).collect()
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
        if h.walled {
            self.guest_left_out(h.channel, h.chat);
            return;
        }
        let text = if h.text.trim().is_empty() { "[file]".to_string() } else { cut(h.text, HEARD_CHARS) };
        let quote = h.quote.map(|q| cut(q, QUOTE_CHARS)).filter(|q| !q.is_empty());
        let _ = self.db.lock().unwrap().execute(
            "INSERT INTO job_diary (turn_id, conv, channel, chat, thread, direction, author, text, quote, t) VALUES (?1, ?2, ?3, ?4, ?5, 'in', ?6, ?7, ?8, ?9)",
            (h.turn_id, h.conv, h.channel, h.chat, real(h.thread), h.author, text, quote, h.t),
        );
    }

    /// A message delivered to the chat, whoever queued it (the answer of a turn, `send`, `send-to`, a finished job).
    pub fn said(&self, channel: &str, chat: &str, thread: Option<&str>, origin: &str, text: &str, notice: bool) {
        if !self.cfg.allows(channel, chat) || text.trim().is_empty() || crate::turn::origin_walled(&self.db, origin) {
            return;
        }
        let c = self.db.lock().unwrap();
        let turn = crate::turn::origin_turn(&c, origin);
        // the conversation is the one of the person who last wrote in that place: a sender from elsewhere has its own
        let conv: Option<String> = c
            .query_row("SELECT conv FROM job_diary WHERE direction = 'in' AND channel = ?1 AND chat = ?2 AND thread IS ?3 ORDER BY id DESC LIMIT 1", (channel, chat, real(thread)), |r| r.get(0))
            .ok()
            .flatten();
        let _ = c.execute(
            "INSERT INTO job_diary (turn_id, conv, channel, chat, thread, direction, author, text, t, notice) VALUES (?1, ?2, ?3, ?4, ?5, 'out', 'assistant', ?6, ?7, ?8)",
            (turn, conv, channel, chat, real(thread), cut(text, SAID_CHARS), now_ms(), notice),
        );
    }

    /// Guests behind the wall run outside Topics: there is no chat to fork. Said once per chat.
    fn guest_left_out(&self, channel: &str, chat: &str) {
        let first = self.db.lock().unwrap().execute("INSERT OR IGNORE INTO once_done (name, t) VALUES (?1, ?2)", (format!("retro_guest:{channel}:{chat}"), now_ms())).unwrap_or(0) == 1;
        if first {
            note(&self.db, "retro_ospite_escluso", &format!("{channel}:{chat}: i messaggi degli ospiti girano fuori da Topics, non c'è una chat da copiare"));
        }
    }
}

/// A question in the main channel is answered in a thread opened on it: the turn learns its thread only then, and the
/// question belongs to that job.
pub fn follow_threads(c: &rusqlite::Connection) -> rusqlite::Result<usize> {
    c.execute(
        "UPDATE job_diary SET thread = (SELECT t.thread FROM turns t WHERE t.id = job_diary.turn_id)
         WHERE direction = 'in' AND thread IS NULL AND split = 0
           AND EXISTS (SELECT 1 FROM turns t WHERE t.id = job_diary.turn_id AND t.channel = job_diary.channel AND t.chat = job_diary.chat
                       AND COALESCE(t.thread, '') <> '' AND t.thread NOT LIKE 'nuovo:%')",
        [],
    )
}

/// Runs with the feature off too: switching it off must not keep the lines forever.
pub fn prune(db: &Db, keep_days: u32, now: i64) -> usize {
    db.lock().unwrap().execute("DELETE FROM job_diary WHERE t < ?1", [now - i64::from(keep_days) * 86_400_000]).unwrap_or(0)
}
