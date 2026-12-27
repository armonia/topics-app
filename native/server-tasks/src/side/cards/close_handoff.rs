//! `server/close-state/handoff.ts`: a chat's waits handed to another chat before
//! the first is archived, since an archived chat is never woken.
//!
//! What moves is what decides who is woken: the row of a pull request wait and
//! the origin of a card. One transaction, with everything it touched written
//! beside it, so Undo puts back exactly that and nothing that changed since.

use serde::{Deserialize, Serialize};
use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

/// How long a wait opened for the receiver lasts: the longest the pull request waits accept.
const CREATED_WAIT_MS: i64 = 30 * 24 * 3_600_000;

pub struct HandoffEnd {
    pub topic_id: String,
    pub session_key: String,
}

pub enum HandedWait {
    Pr { repo: String, number: i64 },
    Card(String),
    /// Of this kind: it cannot be handed over.
    Other(String),
}

#[derive(Debug)]
pub enum HandoffError {
    /// The hand-over no longer holds: the words go back to the person.
    Refused(String),
    Db(rusqlite::Error),
}

impl From<rusqlite::Error> for HandoffError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(error)
    }
}

/// As Bun writes it in `moved_json`: either server undoes what the other did.
#[derive(Serialize, Deserialize)]
#[serde(tag = "what", rename_all = "kebab-case")]
enum Moved {
    PrMoved { id: String },
    PrCancelled { id: String },
    PrCreated { id: String },
    Card { id: String, origin: Option<String> },
}

pub struct Handed {
    pub id: String,
    pub cards: Vec<String>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Undone {
    pub restored: u32,
    pub missed: u32,
    pub cards: Vec<String>,
}

/// Moves every wait or none.
pub fn record_handoff(db: &Connection, from: &HandoffEnd, to: &HandoffEnd, waits: &[HandedWait], now: i64, new_id: &dyn Fn() -> String) -> Result<Handed, HandoffError> {
    let refuse = |why: String| Err(HandoffError::Refused(why));
    let id = new_id();
    let mut moved = Vec::new();
    let work = db.unchecked_transaction()?;
    for wait in waits {
        match wait {
            HandedWait::Pr { repo, number } => move_pull_request(db, from, to, repo, *number, now, new_id, &mut moved)?,
            HandedWait::Card(card) => {
                let row = db
                    .query_row("SELECT origin_topic_id, COALESCE(origin_topic_id, created_by_topic_id) FROM tasks WHERE id = ?", [card], |r| {
                        Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
                    })
                    .optional()?;
                let Some((origin, opener)) = row else { return refuse("a card it waits for is gone".into()) };
                if opener.as_ref() == Some(&to.topic_id) {
                    continue;
                }
                if opener.is_some_and(|o| o != from.topic_id) {
                    return refuse("the outcome of a card it waits for wakes a third chat".into());
                }
                db.execute("UPDATE tasks SET origin_topic_id = ? WHERE id = ?", [&to.topic_id, card])?;
                moved.push(Moved::Card { id: card.clone(), origin });
            }
            HandedWait::Other(kind) => return refuse(format!("a wait of kind {kind} cannot be handed over")),
        }
    }
    let written = serde_json::to_string(&moved).map_err(|e| HandoffError::Refused(e.to_string()))?;
    db.execute(
        "INSERT INTO chat_close_handoffs (id, from_topic_id, to_topic_id, moved_json, created_at) VALUES (?, ?, ?, ?, ?)",
        params![id, from.topic_id, to.topic_id, written, iso_time(now)],
    )?;
    work.commit()?;
    let cards = moved.into_iter().filter_map(|m| if let Moved::Card { id, .. } = m { Some(id) } else { None }).collect();
    Ok(Handed { id, cards })
}

struct OpenWait {
    id: String,
    until: String,
    expires_at: String,
}

fn open_waits(db: &Connection, session_key: &str, repo: &str, number: i64, now: &str) -> rusqlite::Result<Vec<OpenWait>> {
    let mut query = db.prepare("SELECT id, until_event, expires_at FROM pr_waits WHERE session_key = ? AND repo = ? COLLATE NOCASE AND pr_number = ? AND state = 'open' AND expires_at > ?")?;
    let rows = query.query_map(params![session_key, repo, number, now], |r| Ok(OpenWait { id: r.get(0)?, until: r.get(1)?, expires_at: r.get(2)? }))?.collect();
    rows
}

#[allow(clippy::too_many_arguments)]
fn move_pull_request(db: &Connection, from: &HandoffEnd, to: &HandoffEnd, repo: &str, number: i64, now: i64, new_id: &dyn Fn() -> String, moved: &mut Vec<Moved>) -> rusqlite::Result<()> {
    let at = iso_time(now);
    let theirs = open_waits(db, &to.session_key, repo, number, &at)?;
    for mine in open_waits(db, &from.session_key, repo, number, &at)? {
        // The receiver already waits for the same event at least as long: a second row would wake it twice.
        if theirs.iter().any(|t| t.until == mine.until && t.expires_at >= mine.expires_at) {
            db.execute("UPDATE pr_waits SET state = 'cancelled' WHERE id = ?", [&mine.id])?;
            moved.push(Moved::PrCancelled { id: mine.id });
        } else {
            db.execute("UPDATE pr_waits SET session_key = ? WHERE id = ?", [&to.session_key, &mine.id])?;
            moved.push(Moved::PrMoved { id: mine.id });
        }
    }
    if !open_waits(db, &to.session_key, repo, number, &at)?.is_empty() {
        return Ok(());
    }
    // Both chats only named the pull request: without a row nothing would wake the one that stays.
    let id = new_id();
    db.execute(
        "INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, created_at) VALUES (?, ?, ?, ?, 'merged', ?, ?)",
        params![id, to.session_key, repo, number, iso_time(now + CREATED_WAIT_MS), at],
    )?;
    moved.push(Moved::PrCreated { id });
    Ok(())
}

/// Puts back what the hand-over moved; `None` when there is no such hand-over.
/// A wait that ended meanwhile already woke the receiver: it is counted as
/// `missed`. A second call does nothing.
pub fn undo_handoff(db: &Connection, from: &HandoffEnd, handoff_id: &str, now: i64) -> Result<Option<Undone>, HandoffError> {
    let row = db
        .query_row(
            "SELECT h.moved_json, h.to_topic_id, h.undone_at, t.session_key FROM chat_close_handoffs h LEFT JOIN topics t ON t.id = h.to_topic_id WHERE h.id = ? AND h.from_topic_id = ?",
            [handoff_id, &from.topic_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, Option<String>>(3)?)),
        )
        .optional()?;
    let Some((moved, receiver, undone_at, receiver_key)) = row else { return Ok(None) };
    let mut out = Undone::default();
    if undone_at.is_some() {
        return Ok(Some(out));
    }
    let moved: Vec<Moved> = serde_json::from_str(&moved).map_err(|e| HandoffError::Refused(e.to_string()))?;
    let work = db.unchecked_transaction()?;
    for one in moved {
        let (changes, card) = match one {
            Moved::PrCreated { id } => {
                db.execute("UPDATE pr_waits SET state = 'cancelled' WHERE id = ? AND state = 'open'", [id])?;
                continue;
            }
            Moved::Card { id, origin } => (db.execute("UPDATE tasks SET origin_topic_id = ? WHERE id = ? AND origin_topic_id = ?", params![origin, id, receiver])?, Some(id)),
            Moved::PrMoved { id } => {
                let theirs = receiver_key.as_deref().unwrap_or("");
                (db.execute("UPDATE pr_waits SET session_key = ? WHERE id = ? AND state = 'open' AND session_key = ?", params![from.session_key, id, theirs])?, None)
            }
            Moved::PrCancelled { id } => (db.execute("UPDATE pr_waits SET state = 'open' WHERE id = ? AND state = 'cancelled'", [id])?, None),
        };
        if changes > 0 {
            out.restored += 1;
            out.cards.extend(card);
        } else {
            out.missed += 1;
        }
    }
    db.execute("UPDATE chat_close_handoffs SET undone_at = ? WHERE id = ?", [&iso_time(now), handoff_id])?;
    work.commit()?;
    Ok(Some(out))
}
