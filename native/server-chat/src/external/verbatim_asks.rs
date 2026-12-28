//! `server/lib/verbatim-asks.ts`: the person's own words, carried into a
//! delegated mandate (SUBAGENT-43). A mandate is the parent's paraphrase, and a
//! paraphrase drops things, so the original travels along.

use topics_server_core::js::iso_time;
use topics_server_core::rusqlite::{self, params, Connection};
use topics_server_shared::shared::request_audit::origin_words;

use super::request_audit::card_request_sources;
use super::util::js_trim;
use crate::close_state::tail::is_person_row;
use crate::turn::shared_message_blob::decode_col;

const WINDOW_MS: i64 = 48 * 3600 * 1000;
const MAX_MESSAGES: usize = 8;
const MAX_EACH: usize = 2000;
const MAX_TOTAL: usize = 6000;

const CHANNEL_KEY: &str = "channels-turn-";
const CHANNEL_OPEN: &str = "<messaggio da=\""; // allow-italian: the tag the channels write
const CHANNEL_CLOSE: &str = "</messaggio>"; // allow-italian: the tag the channels write

const HEADING: &str = "## The person's own words in this chat (verbatim, oldest first)";
const RULE: &str = "The mandate above is a paraphrase: where it differs from these words, these win. Do not widen your task, but end your answer by naming every request below that touches it and is left undone.";

/// The keys a person's send carries: a UUID from the app (`steer-` mid-turn).
/// Mandates, wakes and mail waits are machine text, stored with role `user` too.
fn is_person_key(key: &str) -> bool {
    let id = key.strip_prefix("steer-").unwrap_or(key);
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => matches!(b, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// The messages people sent inside a channel turn; `da="-"` is a scheduled job.
fn channel_messages(content: &str) -> String {
    let mut found = Vec::new();
    let mut from = 0;
    while let Some(at) = content[from..].find(CHANNEL_OPEN).map(|i| from + i) {
        let body = at + CHANNEL_OPEN.len();
        if content[body..].starts_with("-\"") {
            from = body;
            continue;
        }
        let Some(end) = content[body..].find(CHANNEL_CLOSE).map(|i| body + i + CHANNEL_CLOSE.len()) else { break };
        found.push(&content[at..end]);
        from = end;
    }
    found.join("\n")
}

fn person_text(content: &str, key: &str) -> String {
    if is_person_key(key) {
        js_trim(content).to_string()
    } else if key.starts_with(CHANNEL_KEY) {
        channel_messages(content)
    } else {
        String::new()
    }
}

/// The mandate with the person's recent messages under it, verbatim and oldest
/// first. In a card's chat (`task_id`) the message the card was born from leads.
pub fn with_person_asks(db: &Connection, parent_key: &str, prompt: &str, now: i64, task_id: Option<&str>) -> rusqlite::Result<String> {
    if !parent_key.starts_with("topic:") || prompt.contains(HEADING) {
        return Ok(prompt.to_string());
    }
    let origin = match task_id {
        Some(id) => card_request_sources(db, id)?.map(|s| origin_words(&s.requests)).unwrap_or_default(),
        None => String::new(),
    };
    let sql = "SELECT content, timestamp, client_message_id, CASE WHEN typeof(blocks) = 'text' THEN blocks END FROM messages
        WHERE session_key = ? AND role = 'user' AND client_message_id IS NOT NULL AND timestamp BETWEEN ? AND ?
        ORDER BY sort_order DESC";
    let mut statement = db.prepare(sql)?;
    let mut rows = statement.query(params![parent_key, iso_time(now - WINDOW_MS), iso_time(now)])?;
    let (mut quoted, mut total) = (Vec::new(), 0);
    while let Some(row) = rows.next()? {
        let content = decode_col(row.get_ref(0)?).ok().flatten().unwrap_or_default();
        let marks: Option<String> = row.get(3)?;
        // The marks of the row say what a key cannot: another agent's message is not the person's.
        if !is_person_row(&content, marks.as_deref()) {
            continue;
        }
        let text = person_text(&content, &row.get::<_, String>(2)?);
        if text.is_empty() || origin.contains(&text) {
            continue;
        }
        let units: Vec<u16> = text.encode_utf16().collect();
        // A cut inside a surrogate pair leaves half a character: U+FFFD.
        let cut = if units.len() > MAX_EACH { format!("{} [cut]", String::from_utf16_lossy(&units[..MAX_EACH])) } else { text };
        let size = cut.encode_utf16().count();
        if quoted.len() == MAX_MESSAGES || total + size > MAX_TOTAL {
            break;
        }
        total += size;
        quoted.push(format!("[{}]\n{cut}", row.get::<_, String>(1)?));
    }
    quoted.reverse();
    if !origin.is_empty() {
        quoted.insert(0, format!("[the message this card was born from]\n{origin}"));
    }
    if quoted.is_empty() {
        return Ok(prompt.to_string());
    }
    Ok(format!("{prompt}\n\n---\n{HEADING}\n{RULE}\n\n{}", quoted.join("\n\n")))
}
