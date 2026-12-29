//! `card-wake.ts`, `chat-wake.ts` and `claim-hold.ts` of `server/mail/waits`.

use std::collections::BTreeMap;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tokio::time::Instant;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};

use super::store::MailWait;
use crate::ports::{with_db, CardWrites, ChatWakePorts, SqlAccess};
use crate::post::js;

pub const MAIL_WAIT_REASON_PREFIX: &str = "mail-wait:";
pub const MAIL_WAKE_KEY_PREFIX: &str = "mail-wait:";
pub const END_GRACE_MS: u64 = 20_000;
/// How long a wake the chat route turned away as busy waits before it asks again
/// (`BUSY_RETRY_MS` of `lib/unref-sleep.ts`).
const BUSY_RETRY: Duration = Duration::from_secs(30);

/// The chats of those wakes, and until when nothing is posted there: the rounds come every few seconds. By chat and
/// not by wait: the message carries every wait the chat is owed, whichever one was asked for.
static NOT_BEFORE: Mutex<BTreeMap<String, Instant>> = Mutex::new(BTreeMap::new());

/// A wake of this chat was turned away as busy less than `BUSY_RETRY` ago.
pub fn refused_lately(session: &str) -> bool {
    let mut held = NOT_BEFORE.lock().unwrap_or_else(PoisonError::into_inner);
    held.retain(|_, until| *until > Instant::now());
    held.contains_key(session)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CardRequeued {
    pub task_id: String,
    pub project_id: Option<String>,
}

/// Back in the queue with the wake as its note, only while the card is still
/// parked on THIS wait. The `tasks` table is written through the port.
pub fn wake_card_from_wait(db: &dyn SqlAccess, cards: &dyn CardWrites, wait: &MailWait, now_ms: i64) -> rusqlite::Result<Option<CardRequeued>> {
    let reason = format!("{MAIL_WAIT_REASON_PREFIX}{}", wait.id);
    // Read first and release: the writes go to the tasks slice.
    let row: Option<(String, Option<String>, Option<String>)> = with_db(db, |db| {
        db.query_row("SELECT status, wait_reason, project_id FROM tasks WHERE id = ?", [&wait.owner_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()
    })??;
    let Some((status, wait_reason, project_id)) = row else { return Ok(None) };
    if status != "todo" || wait_reason.as_deref() != Some(reason.as_str()) {
        return Ok(None);
    }
    cards.add_wake_comment(&wait.owner_id, wait.wake_text.as_deref().unwrap_or(""))?;
    let changed = cards.requeue_waiting_card(&wait.owner_id, &reason, &js::iso_time(now_ms))?;
    Ok(changed.then(|| CardRequeued { task_id: wait.owner_id.clone(), project_id }))
}

/// The SQL the claim of a card appends to its WHERE; empty on a database with no
/// `mail_waits` table.
pub fn mail_wait_hold_sql(db: &Connection) -> rusqlite::Result<&'static str> {
    const HOLD: &str = "AND NOT EXISTS (
              SELECT 1 FROM mail_waits mw
               WHERE mw.owner_kind = 'card' AND mw.owner_id = tasks.id AND tasks.wait_reason = 'mail-wait:' || mw.id
                 AND (mw.status = 'open' OR mw.wake_state = 'pending'))";
    let known = db.query_row("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_waits'", [], |_| Ok(())).optional()?;
    Ok(if known.is_some() { HOLD } else { "" })
}

/// What a wake needs of its subject: a wait and a rule action both fit.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChatWakeTarget {
    pub id: String,
    pub owner_id: String,
    pub wake_text: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Wake {
    Done,
    Retry,
    Gone,
}

pub struct ChatWakeTiming {
    pub poll_ms: u64,
    pub end_grace_ms: u64,
}

impl Default for ChatWakeTiming {
    fn default() -> Self {
        Self { poll_ms: 500, end_grace_ms: END_GRACE_MS }
    }
}

/// One turn for the chat through the chat route, keyed by the wait id.
pub async fn chat_wake(ports: &dyn ChatWakePorts, timing: &ChatWakeTiming, wait: &ChatWakeTarget) -> Wake {
    let session = wait.owner_id.as_str();
    if !ports.chat_open(session) {
        return Wake::Gone;
    }
    if ports.is_busy(session) || ports.provider_held(session) || refused_lately(session) {
        return Wake::Retry;
    }
    let key = format!("{MAIL_WAKE_KEY_PREFIX}{}", wait.id);
    let body = json!({ "sessionKey": session, "messages": [{ "role": "user", "content": wait.wake_text.as_deref().unwrap_or("") }], "cardOutcome": true });
    let reply = ports.post_chat(key, body).await;
    let Some(reply) = reply else {
        ports.log(&format!("{}: the chat route answered nothing", wait.id));
        return Wake::Retry;
    };
    if reply.status == 409 {
        return match reply.code.as_ref().and_then(Value::as_str) {
            Some("duplicate_message") => Wake::Done,
            Some("stream_in_flight") => {
                NOT_BEFORE.lock().unwrap_or_else(PoisonError::into_inner).insert(session.to_string(), Instant::now() + BUSY_RETRY);
                Wake::Retry
            }
            code => {
                ports.log(&format!("{}: the chat route answered 409 {}", wait.id, code.unwrap_or("without a code")));
                Wake::Retry
            }
        };
    }
    if !(200..300).contains(&reply.status) {
        ports.log(&format!("{}: the chat route answered {}", wait.id, reply.status));
        return Wake::Retry;
    }
    // The turn runs inside the stream: read it to its end so the next wake of the session waits for it.
    if let Some(mut stream) = reply.stream {
        let mut free_since: Option<Instant> = None;
        loop {
            tokio::select! {
                biased;
                step = stream.recv() => if step.is_none() { break },
                () = tokio::time::sleep(Duration::from_millis(timing.poll_ms)) => {}
            }
            if ports.is_busy(session) {
                free_since = None;
                continue;
            }
            // A stream left open after its turn ended: the session free for the grace is the end.
            if free_since.get_or_insert_with(Instant::now).elapsed() >= Duration::from_millis(timing.end_grace_ms) {
                break;
            }
        }
    }
    Wake::Done
}
