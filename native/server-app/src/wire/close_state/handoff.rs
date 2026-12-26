//! `server/close-state/handoff.ts`: handing a chat's waits to another chat
//! before the first is archived. One transaction, with everything it touched
//! written beside it, so Undo puts back exactly that and nothing that changed since.

use serde::{Deserialize, Serialize};
use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension};

use super::verdict::Wait;

/// How long a wait opened for the receiver lasts: the longest the pull request waits accept.
const CREATED_WAIT_MS: i64 = 30 * 24 * 3_600_000;

#[derive(Serialize, Deserialize)]
#[serde(tag = "what", rename_all = "kebab-case")]
enum Moved {
    PrMoved { id: String },
    PrCancelled { id: String },
    PrCreated { id: String },
    Card { id: String, origin: Option<String> },
}

pub(crate) struct End {
    pub topic_id: String,
    pub session_key: String,
}

pub(crate) enum Failed {
    /// The words that say why nothing moved.
    Refused(String),
    Database(rusqlite::Error),
}

impl From<rusqlite::Error> for Failed {
    fn from(error: rusqlite::Error) -> Self {
        Failed::Database(error)
    }
}

fn new_id() -> String {
    let mut bytes = [0u8; 16];
    if getrandom::fill(&mut bytes).is_err() {
        // No randomness from the system: the clock still tells two hand-overs apart.
        bytes = (topics_server_core::js::now_ms() as u128).to_be_bytes();
    }
    let bits = u128::from_be_bytes(bytes) & !(0xf << 76) & !(0x3 << 62) | (0x4 << 76) | (0x2 << 62);
    let hex = format!("{bits:032x}");
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/// Moves every wait or none. Returns the id Undo takes and the cards that changed hands.
pub(crate) fn record(db: &Connection, from: &End, to: &End, waits: &[Wait], now: i64) -> Result<(String, Vec<String>), Failed> {
    let id = new_id();
    let mut moved = Vec::new();
    let change = db.unchecked_transaction()?;
    for wait in waits {
        match (wait.kind.as_str(), &wait.repo, wait.pr_number, &wait.task_id) {
            ("pr", Some(repo), Some(number), _) => move_pull_request(&change, from, to, repo, number, now, &mut moved)?,
            ("card", _, _, Some(task)) => {
                let card = change
                    .query_row("SELECT origin_topic_id, COALESCE(origin_topic_id, created_by_topic_id) FROM tasks WHERE id = ?", [task], |r| {
                        Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))
                    })
                    .optional()?;
                let Some((origin, opener)) = card else { return Err(Failed::Refused("a card it waits for is gone".into())) };
                if opener.as_deref() == Some(to.topic_id.as_str()) {
                    continue;
                }
                if opener.is_some_and(|o| o != from.topic_id) {
                    return Err(Failed::Refused("the outcome of a card it waits for wakes a third chat".into()));
                }
                change.execute("UPDATE tasks SET origin_topic_id = ? WHERE id = ?", [&to.topic_id, task])?;
                moved.push(Moved::Card { id: task.clone(), origin });
            }
            _ => return Err(Failed::Refused(format!("a wait of kind {} cannot be handed over", wait.kind))),
        }
    }
    change.execute(
        "INSERT INTO chat_close_handoffs (id, from_topic_id, to_topic_id, moved_json, created_at) VALUES (?, ?, ?, ?, ?)",
        params![id, from.topic_id, to.topic_id, serde_json::to_string(&moved).unwrap_or_else(|_| "[]".into()), iso_time(now)],
    )?;
    change.commit()?;
    let cards = moved.into_iter().filter_map(|m| if let Moved::Card { id, .. } = m { Some(id) } else { None }).collect();
    Ok((id, cards))
}

fn move_pull_request(db: &Connection, from: &End, to: &End, repo: &str, number: i64, now: i64, moved: &mut Vec<Moved>) -> rusqlite::Result<()> {
    let open_of = |session: &str| -> rusqlite::Result<Vec<(String, String, String)>> {
        let mut query = db.prepare_cached(
            "SELECT id, until_event, expires_at FROM pr_waits WHERE session_key = ? AND repo = ? COLLATE NOCASE AND pr_number = ? AND state = 'open' AND expires_at > ?",
        )?;
        let rows = query.query_map(params![session, repo, number, iso_time(now)], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        rows.collect()
    };
    let theirs = open_of(&to.session_key)?;
    for (id, until, expires) in open_of(&from.session_key)? {
        // The receiver already waits for the same event at least as long: a second row would wake it twice.
        if theirs.iter().any(|(_, u, e)| *u == until && *e >= expires) {
            db.execute("UPDATE pr_waits SET state = 'cancelled' WHERE id = ?", [&id])?;
            moved.push(Moved::PrCancelled { id });
        } else {
            db.execute("UPDATE pr_waits SET session_key = ? WHERE id = ?", [&to.session_key, &id])?;
            moved.push(Moved::PrMoved { id });
        }
    }
    if !open_of(&to.session_key)?.is_empty() {
        return Ok(());
    }
    // Both chats only named the pull request: without a row nothing would wake the one that stays.
    let id = new_id();
    db.execute(
        "INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, created_at) VALUES (?, ?, ?, ?, 'merged', ?, ?)",
        params![id, to.session_key, repo, number, iso_time(now + CREATED_WAIT_MS), iso_time(now)],
    )?;
    moved.push(Moved::PrCreated { id });
    Ok(())
}

#[derive(Default)]
pub(crate) struct Undone {
    pub restored: u32,
    pub missed: u32,
    pub cards: Vec<String>,
}

/// Puts back what the hand-over moved. A wait that ended meanwhile already woke
/// the receiver: it is counted as `missed`. A second call does nothing.
pub(crate) fn undo(db: &Connection, from: &End, handoff_id: &str, now: i64) -> rusqlite::Result<Option<Undone>> {
    let row = db
        .query_row(
            "SELECT h.moved_json, h.to_topic_id, h.undone_at, t.session_key FROM chat_close_handoffs h
               LEFT JOIN topics t ON t.id = h.to_topic_id WHERE h.id = ? AND h.from_topic_id = ?",
            [handoff_id, &from.topic_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, Option<String>>(3)?)),
        )
        .optional()?;
    let Some((json, receiver, undone_at, receiver_session)) = row else { return Ok(None) };
    let mut out = Undone::default();
    if undone_at.is_some() {
        return Ok(Some(out));
    }
    let change = db.unchecked_transaction()?;
    for moved in serde_json::from_str::<Vec<Moved>>(&json).unwrap_or_default() {
        let (changes, card) = match moved {
            Moved::PrCreated { id } => {
                change.execute("UPDATE pr_waits SET state = 'cancelled' WHERE id = ? AND state = 'open'", [id])?;
                continue;
            }
            Moved::Card { id, origin } => (change.execute("UPDATE tasks SET origin_topic_id = ? WHERE id = ? AND origin_topic_id = ?", params![origin, id, receiver])?, Some(id)),
            Moved::PrMoved { id } => {
                let sql = "UPDATE pr_waits SET session_key = ? WHERE id = ? AND state = 'open' AND session_key = ?";
                (change.execute(sql, params![from.session_key, id, receiver_session.as_deref().unwrap_or("")])?, None)
            }
            Moved::PrCancelled { id } => (change.execute("UPDATE pr_waits SET state = 'open' WHERE id = ? AND state = 'cancelled'", [id])?, None),
        };
        if changes > 0 {
            out.restored += 1;
            out.cards.extend(card);
        } else {
            out.missed += 1;
        }
    }
    change.execute("UPDATE chat_close_handoffs SET undone_at = ? WHERE id = ?", params![iso_time(now), handoff_id])?;
    change.commit()?;
    Ok(Some(out))
}
