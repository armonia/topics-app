//! `server/mail/inbox/store.ts`: messages, cursor, health and the lease of a mailbox.

use serde::Serialize;
use serde_json::Value;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension, TransactionBehavior};

use super::contract::ContractMessage;
use super::js::{clip, iso_time, stringify};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMessage {
    #[serde(flatten)]
    pub message: ContractMessage,
    pub row_id: i64,
    pub mailbox: String,
    pub own: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxState {
    pub mailbox: String,
    pub cursor: Option<String>,
    pub last_ok_at: Option<String>,
    pub last_try_at: Option<String>,
    pub failures: i64,
    pub last_error: Option<String>,
    pub last_bell_at: Option<String>,
}

pub fn read_state(db: &Connection, mailbox: &str) -> rusqlite::Result<InboxState> {
    let row = db
        .query_row(
            "SELECT cursor, last_ok_at, last_try_at, failures, last_error, last_bell_at FROM mail_inbox_state WHERE mailbox = ?",
            [mailbox],
            |r| Ok(InboxState { mailbox: mailbox.into(), cursor: r.get(0)?, last_ok_at: r.get(1)?, last_try_at: r.get(2)?, failures: r.get(3)?, last_error: r.get(4)?, last_bell_at: r.get(5)? }),
        )
        .optional()?;
    Ok(row.unwrap_or_else(|| InboxState { mailbox: mailbox.into(), ..Default::default() }))
}

/// Takes the mailbox for one round; false when another round holds it.
pub fn take_lease(db: &Connection, mailbox: &str, owner: &str, now_ms: i64, ttl_ms: i64) -> rusqlite::Result<bool> {
    db.execute("INSERT INTO mail_inbox_state (mailbox) VALUES (?) ON CONFLICT(mailbox) DO NOTHING", [mailbox])?;
    let changes = db.execute(
        "UPDATE mail_inbox_state SET lease_owner = ?, lease_until = ? WHERE mailbox = ? AND (lease_owner IS NULL OR lease_until IS NULL OR lease_until <= ? OR lease_owner = ?)",
        params![owner, iso_time(now_ms + ttl_ms), mailbox, iso_time(now_ms), owner],
    )?;
    Ok(changes == 1)
}

pub fn release_lease(db: &Connection, mailbox: &str, owner: &str) -> rusqlite::Result<()> {
    db.execute("UPDATE mail_inbox_state SET lease_owner = NULL, lease_until = NULL WHERE mailbox = ? AND lease_owner = ?", [mailbox, owner])?;
    Ok(())
}

/// Written on its own: it never touches the cursor or the health of the reads.
pub fn record_bell(db: &Connection, mailbox: &str, now_ms: i64) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO mail_inbox_state (mailbox, last_bell_at) VALUES (?, ?) ON CONFLICT(mailbox) DO UPDATE SET last_bell_at = excluded.last_bell_at",
        params![mailbox, iso_time(now_ms)],
    )?;
    Ok(())
}

pub fn record_failure(db: &Connection, mailbox: &str, message: &str, now_ms: i64) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO mail_inbox_state (mailbox, last_try_at, failures, last_error) VALUES (?, ?, 1, ?) ON CONFLICT(mailbox) DO UPDATE SET last_try_at = excluded.last_try_at, failures = failures + 1, last_error = excluded.last_error",
        params![mailbox, iso_time(now_ms), clip(message, 300)],
    )?;
    Ok(())
}

pub struct CommitRound<'a> {
    pub mailbox: &'a str,
    pub messages: &'a [ContractMessage],
    pub cursor: Option<&'a str>,
    pub now_ms: i64,
    /// Who must still hold the lease when the round is written.
    pub lease_owner: Option<&'a str>,
}

/// Runs inside the transaction on the new rows: where the waits are matched.
pub type OnStored<'a> = dyn Fn(&Connection, &[StoredMessage]) -> Result<(), String> + 'a;

/// Writes one round; with an error nothing of it is written.
pub fn commit_round(db: &Connection, round: &CommitRound<'_>, is_own: &dyn Fn(&str) -> bool, on_stored: &OnStored<'_>) -> Result<Vec<StoredMessage>, String> {
    let said = |e: rusqlite::Error| e.to_string();
    let tx = rusqlite::Transaction::new_unchecked(db, TransactionBehavior::Immediate).map_err(said)?;
    if let Some(owner) = round.lease_owner {
        let holder: Option<Option<String>> = tx.query_row("SELECT lease_owner FROM mail_inbox_state WHERE mailbox = ?", [round.mailbox], |r| r.get(0)).optional().map_err(said)?;
        if holder.flatten().as_deref() != Some(owner) {
            return Err(format!("the lease of mailbox {} was taken over during the round", round.mailbox));
        }
    }
    let mut fresh = Vec::new();
    {
        let mut insert = tx
            .prepare("INSERT INTO mail_messages (mailbox, provider_id, thread_id, message_id, in_reply_to, from_addr, to_addrs, subject, snippet, auth_results, sent_at, received_at, own)\n  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(mailbox, provider_id) DO NOTHING")
            .map_err(said)?;
        for m in round.messages {
            let own = is_own(&m.from);
            let to = stringify(&Value::from(m.to.clone()));
            let changes = insert
                .execute(params![round.mailbox, m.id, m.thread_id, m.message_id, m.in_reply_to, m.from, to, m.subject, m.snippet, m.auth_results, m.sent_at, m.received_at, i64::from(own)])
                .map_err(said)?;
            if changes == 1 {
                fresh.push(StoredMessage { message: m.clone(), row_id: tx.last_insert_rowid(), mailbox: round.mailbox.into(), own });
            }
        }
    }
    on_stored(&tx, &fresh)?;
    let at = iso_time(round.now_ms);
    tx.execute(
        "INSERT INTO mail_inbox_state (mailbox, cursor, last_ok_at, last_try_at, failures, last_error) VALUES (?, ?, ?, ?, 0, NULL) ON CONFLICT(mailbox) DO UPDATE SET cursor = excluded.cursor, last_ok_at = excluded.last_ok_at, last_try_at = excluded.last_try_at, failures = 0, last_error = NULL",
        params![round.mailbox, round.cursor, at, at],
    )
    .map_err(said)?;
    tx.commit().map_err(said)?;
    Ok(fresh)
}
