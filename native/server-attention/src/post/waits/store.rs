//! `server/mail/waits/store.ts`: one row, one wake, once. This crate is the one
//! writer of `mail_waits`.

use super::batch::wake_stored;
use std::collections::HashSet;
use std::sync::OnceLock;

use regex::Regex;
use serde::Serialize;
use topics_server_core::rusqlite::{self, params, Connection, OptionalExtension, Row};

use super::wake_text::{wake_text, WakeFacts};
use crate::api::WaitOwnerKind;
use crate::inbox::address::{domain_of, sender_address_of};
use crate::post::js;

pub const MAX_WAIT_DAYS: i64 = 30;
/// How far before the wait a message still counts, by default.
pub const DEFAULT_LOOKBACK_MS: i64 = 10 * 60_000;
/// How long an expired wait stays visible to the person.
pub const EXPIRED_VISIBLE_MS: i64 = 3 * 24 * 3_600_000;

#[derive(Debug)]
pub enum WaitError {
    /// `WaitRefused`: the request breaks a rule; the text says which.
    Refused(String),
    Db(rusqlite::Error),
}

impl std::fmt::Display for WaitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WaitError::Refused(why) => f.write_str(why),
            WaitError::Db(error) => write!(f, "{error}"),
        }
    }
}
impl std::error::Error for WaitError {}
impl From<rusqlite::Error> for WaitError {
    fn from(error: rusqlite::Error) -> Self {
        WaitError::Db(error)
    }
}

impl WaitOwnerKind {
    pub fn as_str(self) -> &'static str {
        match self {
            WaitOwnerKind::Card => "card",
            WaitOwnerKind::Chat => "chat",
        }
    }
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "card" => Some(WaitOwnerKind::Card),
            "chat" => Some(WaitOwnerKind::Chat),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailWait {
    pub id: String,
    pub owner_kind: WaitOwnerKind,
    pub owner_id: String,
    pub mailbox: String,
    pub from_match: String,
    pub subject_contains: Option<String>,
    pub thread_id: Option<String>,
    pub in_reply_to: Option<String>,
    pub since: String,
    pub expires_at: String,
    pub status: String,
    pub matched_message_id: Option<i64>,
    pub reject_note: Option<String>,
    pub created_at: String,
    pub resolved_at: Option<String>,
    pub wake_state: String,
    pub wake_text: Option<String>,
}

/// What a wait needs of its mailbox (a subset of `Mailbox`, inbox area).
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WaitMailbox {
    pub name: String,
    pub trusted_authserv: String,
    pub agents_may_wait: bool,
    pub pec: bool,
    /// `isReadable`: it has an adapter and somebody reads it.
    pub readable: bool,
}

/// What a wait needs of a stored message (a subset of `StoredMessage`, inbox area).
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WaitMessage {
    pub row_id: i64,
    /// The provider's id.
    pub id: String,
    pub thread_id: Option<String>,
    pub message_id: Option<String>,
    pub in_reply_to: Option<String>,
    pub from: String,
    pub subject: String,
    pub auth_results: Option<String>,
    pub received_at: String,
    pub own: bool,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewWait {
    pub id: String,
    pub owner_kind: Option<WaitOwnerKind>,
    pub owner_id: String,
    pub mailbox: String,
    pub from: String,
    pub subject_contains: Option<String>,
    pub thread_id: Option<String>,
    pub in_reply_to: Option<String>,
    pub since: Option<String>,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CreatedWait {
    pub wait: MailWait,
    pub matched: bool,
}

/// An agent writes a deadline with no zone in the time of this machine.
fn parse(date: &str) -> Option<i64> {
    crate::inbox::js::date_parse(date)
}

fn to_wait(r: &Row) -> rusqlite::Result<MailWait> {
    let kind: String = r.get("owner_kind")?;
    Ok(MailWait {
        id: r.get("id")?,
        // The schema's CHECK allows the two only.
        owner_kind: WaitOwnerKind::parse(&kind).unwrap_or(WaitOwnerKind::Chat),
        owner_id: r.get("owner_id")?,
        mailbox: r.get("mailbox")?,
        from_match: r.get("from_match")?,
        subject_contains: r.get("subject_contains")?,
        thread_id: r.get("thread_id")?,
        in_reply_to: r.get("in_reply_to")?,
        since: r.get("since")?,
        expires_at: r.get("expires_at")?,
        status: r.get("status")?,
        matched_message_id: r.get("matched_message_id")?,
        reject_note: r.get("reject_note")?,
        created_at: r.get("created_at")?,
        resolved_at: r.get("resolved_at")?,
        wake_state: r.get("wake_state")?,
        wake_text: r.get("wake_text")?,
    })
}

fn select(db: &Connection, sql: &str, args: impl rusqlite::Params) -> rusqlite::Result<Vec<MailWait>> {
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map(args, to_wait)?;
    rows.collect()
}

pub fn get_wait(db: &Connection, id: &str) -> rusqlite::Result<Option<MailWait>> {
    db.query_row("SELECT * FROM mail_waits WHERE id = ?", [id], to_wait).optional()
}

pub fn list_open_waits(db: &Connection) -> rusqlite::Result<Vec<MailWait>> {
    select(db, "SELECT * FROM mail_waits WHERE status = 'open' ORDER BY created_at, id", [])
}

pub fn list_visible_waits(db: &Connection, now_ms: i64, owner: Option<(WaitOwnerKind, &str)>) -> rusqlite::Result<Vec<MailWait>> {
    let since = js::iso_time(now_ms - EXPIRED_VISIBLE_MS);
    match owner {
        Some((kind, id)) => select(
            db,
            "SELECT * FROM mail_waits WHERE owner_kind = ? AND owner_id = ? AND (status = 'open' OR (status = 'expired' AND resolved_at >= ?)) ORDER BY created_at, id",
            params![kind.as_str(), id, since],
        ),
        None => select(db, "SELECT * FROM mail_waits WHERE status = 'open' OR (status = 'expired' AND resolved_at >= ?) ORDER BY created_at, id", [since]),
    }
}

/// Does the sender fit the criterion: a whole address, or a domain?
pub fn sender_fits(criterion: &str, from: &str) -> bool {
    let want = js::trim(criterion).to_lowercase();
    let got = sender_address_of(from);
    if got.is_empty() {
        return false;
    }
    if want.contains('@') && !want.starts_with('@') {
        return got == want;
    }
    let domain = want.strip_prefix('@').unwrap_or(&want);
    !domain.is_empty() && got.ends_with(&format!("@{domain}"))
}

fn regex(cell: &'static OnceLock<Option<Regex>>, pattern: &str) -> Option<&'static Regex> {
    cell.get_or_init(|| Regex::new(pattern).ok()).as_ref()
}

#[derive(Debug, Serialize)]
pub struct Verdict {
    pub ok: bool,
    pub why: &'static str,
}

/// Is the sender vouched for by the mailbox's own provider?
pub fn sender_verified(auth_results: Option<&str>, trusted_authserv: &str, from: &str) -> Verdict {
    static PASS: OnceLock<Option<Regex>> = OnceLock::new();
    static FROM: OnceLock<Option<Regex>> = OnceLock::new();
    let no = |why| Verdict { ok: false, why };
    if trusted_authserv.is_empty() {
        return no("the mailbox names no trusted authserv-id");
    }
    let Some(line) = auth_results.filter(|a| !a.is_empty()) else { return no("the message carries no Authentication-Results") };
    let parts: Vec<&str> = line.split(';').map(js::trim).collect();
    let served = parts.first().and_then(|p| p.split(js::is_js_space).next()).unwrap_or("").to_lowercase();
    if served != js::trim(trusted_authserv).to_lowercase() {
        return no("the Authentication-Results line is not from the trusted authserv-id");
    }
    let pass = regex(&PASS, r"(?i-u)^(?:dmarc|pec)=pass(\s|$)");
    let passes: Vec<&str> = parts.iter().skip(1).copied().filter(|p| pass.is_some_and(|re| re.is_match(p))).collect();
    if passes.is_empty() {
        return no("dmarc did not pass");
    }
    let domain = domain_of(&sender_address_of(from));
    let header_from = regex(&FROM, r"(?i)(?:^|\s)header\.from=([^\s;()]+)");
    let vouched = passes.iter().any(|p| header_from.and_then(|re| re.captures(p)).and_then(|c| c.get(1)).is_some_and(|m| m.as_str().to_lowercase() == domain));
    if domain.is_empty() || !vouched {
        return no("dmarc passed for another domain than the sender's");
    }
    Verdict { ok: true, why: "" }
}

/// The criterion alone, with no verification.
pub fn criterion_fits(wait: &MailWait, message: &WaitMessage) -> bool {
    if !sender_fits(&wait.from_match, &message.from) {
        return false;
    }
    // A date that does not parse compares false, as NaN does.
    if let (Some(got), Some(since)) = (parse(&message.received_at), parse(&wait.since)) {
        if got < since {
            return false;
        }
    }
    let set = |v: &Option<String>| v.as_deref().filter(|s| !s.is_empty()).map(str::to_string);
    if let Some(wanted) = set(&wait.subject_contains) {
        if !message.subject.to_lowercase().contains(&wanted.to_lowercase()) {
            return false;
        }
    }
    if set(&wait.thread_id).is_some() && message.thread_id != wait.thread_id {
        return false;
    }
    if set(&wait.in_reply_to).is_some() && message.in_reply_to != wait.in_reply_to {
        return false;
    }
    true
}

/// The one statement that completes a wait, with its wake: conditional on `open`.
pub fn complete_wait(db: &Connection, id: &str, message_row_id: i64, at: &str, wake: &str) -> rusqlite::Result<bool> {
    Ok(db.execute(
        "UPDATE mail_waits SET status = 'matched', matched_message_id = ?, resolved_at = ?, wake_state = 'pending', wake_text = ?, reject_note = NULL WHERE id = ? AND status = 'open'",
        params![message_row_id, at, wake, id],
    )? == 1)
}

fn reject(db: &Connection, id: &str, why: &str) -> rusqlite::Result<usize> {
    let note = format!("a message from the sender was not matched: {why}");
    db.execute("UPDATE mail_waits SET reject_note = ? WHERE id = ? AND status = 'open'", params![js::cut(&note, 300), id])
}

fn served_already(db: &Connection, wait: &MailWait, message_row_id: i64) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT 1 FROM mail_waits WHERE owner_kind = ? AND owner_id = ? AND matched_message_id = ? LIMIT 1",
        params![wait.owner_kind.as_str(), wait.owner_id, message_row_id],
        |_| Ok(()),
    )
    .optional()
    .map(|found| found.is_some())
}

fn match_message(db: &Connection, boxed: &WaitMailbox, message: &WaitMessage, now_ms: i64, matched: &mut Vec<String>) -> rusqlite::Result<()> {
    if message.own {
        return Ok(());
    }
    let at = js::iso_time(now_ms);
    let open = select(db, "SELECT * FROM mail_waits WHERE status = 'open' AND mailbox = ? AND expires_at > ? ORDER BY created_at, id", params![boxed.name, at])?;
    let mut served = HashSet::new();
    for wait in open {
        let owner = format!("{}:{}", wait.owner_kind.as_str(), wait.owner_id);
        if served.contains(&owner) || served_already(db, &wait, message.row_id)? || !criterion_fits(&wait, message) {
            continue;
        }
        let verdict = sender_verified(message.auth_results.as_deref(), &boxed.trusted_authserv, &message.from);
        if !verdict.ok {
            reject(db, &wait.id, verdict.why)?;
            continue;
        }
        let text = wake_text(&WakeFacts { kind: "match", wait_id: &wait.id, mailbox: &boxed.name, from: &message.from, subject: &message.subject, received_at: &message.received_at, message_id: &message.id });
        if complete_wait(db, &wait.id, message.row_id, &at, &text)? {
            served.insert(owner);
            matched.push(wait.id);
        }
    }
    Ok(())
}

/// The hook of the receiving round, run inside the round's transaction. Returns
/// the ids of the waits completed.
pub fn match_waits(db: &Connection, boxed: &WaitMailbox, fresh: &[WaitMessage], now_ms: i64) -> rusqlite::Result<Vec<String>> {
    let mut ordered: Vec<&WaitMessage> = fresh.iter().collect();
    ordered.sort_by_key(|m| parse(&m.received_at).unwrap_or(0));
    let mut matched = Vec::new();
    for message in ordered {
        match_message(db, boxed, message, now_ms, &mut matched)?;
    }
    Ok(matched)
}

fn whole_address(criterion: &str) -> bool {
    static WHOLE: OnceLock<Option<Regex>> = OnceLock::new();
    regex(&WHOLE, r"^[^\s@\x{feff}]+@[^\s@\x{feff}]+\.[^\s@\x{feff}]+$").is_some_and(|re| re.is_match(js::trim(criterion)))
}

pub struct ValidWait<'a> {
    pub mailbox: &'a WaitMailbox,
    pub since: String,
    pub expires_at: String,
}

/// Checks the request; the refusal carries the reason.
pub fn validate_new_wait<'a>(input: &NewWait, boxes: &'a [WaitMailbox], now_ms: i64) -> Result<ValidWait<'a>, WaitError> {
    static DOMAIN: OnceLock<Option<Regex>> = OnceLock::new();
    static ANY: OnceLock<Option<Regex>> = OnceLock::new();
    let refused = |why: String| Err(WaitError::Refused(why));
    let from = js::trim(&input.from);
    if from.is_empty() {
        return refused("a wait needs the sender (an address or a domain)".into());
    }
    let domain = regex(&DOMAIN, r"^@?[^\s@\x{feff}]+(\.[^\s@\x{feff}]+)+$").is_some_and(|re| re.is_match(from));
    let any = regex(&ANY, r"^[^\s@\x{feff}]+@[^\s@\x{feff}]+$").is_some_and(|re| re.is_match(from));
    if !domain && !any {
        return refused(format!("the sender \"{}\" is neither an address nor a domain", js::cut(from, 80)));
    }
    let Some(expires) = parse(&input.expires_at) else { return refused("a wait needs a deadline".into()) };
    if expires <= now_ms {
        return refused("the deadline is already past".into());
    }
    if expires - now_ms > MAX_WAIT_DAYS * 86_400_000 {
        return refused(format!("the deadline is more than {MAX_WAIT_DAYS} days away"));
    }
    let Some(found) = boxes.iter().find(|b| b.name == input.mailbox) else {
        return refused(format!("the mailbox \"{}\" is not declared", js::cut(&input.mailbox, 80)));
    };
    if !found.agents_may_wait {
        return refused(format!("the mailbox \"{}\" does not let agents wait for mail", found.name));
    }
    if found.pec && !whole_address(from) {
        return refused(format!("the mailbox \"{}\" is a PEC mailbox: its domains are shared, so the sender must be a whole address", found.name));
    }
    let mut since = js::iso_time(now_ms - DEFAULT_LOOKBACK_MS);
    if let Some(wanted) = input.since.as_deref().filter(|s| !s.is_empty()) {
        match parse(wanted) {
            Some(ms) => since = js::iso_time(ms),
            None => return refused("'since' is not a date".into()),
        }
    }
    Ok(ValidWait { mailbox: found, since, expires_at: js::iso_time(expires) })
}

fn stored_since(db: &Connection, mailbox: &str, since: &str) -> rusqlite::Result<Vec<WaitMessage>> {
    let mut statement = db.prepare("SELECT * FROM mail_messages WHERE mailbox = ? AND own = 0 AND received_at >= ? ORDER BY received_at, id")?;
    let rows = statement.query_map(params![mailbox, since], |r| {
        Ok(WaitMessage {
            row_id: r.get("id")?,
            id: r.get("provider_id")?,
            thread_id: r.get("thread_id")?,
            message_id: r.get("message_id")?,
            in_reply_to: r.get("in_reply_to")?,
            from: r.get("from_addr")?,
            subject: r.get::<_, Option<String>>("subject")?.unwrap_or_default(),
            auth_results: r.get("auth_results")?,
            received_at: r.get("received_at")?,
            own: false,
        })
    })?;
    rows.collect()
}

/// Writes the wait and looks among the messages already received, in ONE
/// transaction. `db` must not be inside one already.
pub fn create_wait(db: &Connection, input: &NewWait, boxes: &[WaitMailbox], now_ms: i64) -> Result<CreatedWait, WaitError> {
    let valid = validate_new_wait(input, boxes, now_ms)?;
    db.execute_batch("BEGIN IMMEDIATE")?;
    let written = write_wait(db, input, &valid, now_ms).and_then(|created| db.execute_batch("COMMIT").map(|()| created));
    if written.is_err() {
        let _ = db.execute_batch("ROLLBACK");
    }
    Ok(written?)
}

fn write_wait(db: &Connection, input: &NewWait, valid: &ValidWait, now_ms: i64) -> rusqlite::Result<CreatedWait> {
    let at = js::iso_time(now_ms);
    let text = |v: &Option<String>| v.clone().filter(|s| !s.is_empty());
    let boxed = valid.mailbox;
    db.execute(
        "INSERT INTO mail_waits (id, owner_kind, owner_id, mailbox, from_match, subject_contains, thread_id, in_reply_to, since, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            input.id,
            input.owner_kind.map(WaitOwnerKind::as_str),
            input.owner_id,
            boxed.name,
            js::trim(&input.from).to_lowercase(),
            input.subject_contains.as_deref().map(js::trim).filter(|s| !s.is_empty()),
            text(&input.thread_id),
            text(&input.in_reply_to),
            valid.since,
            valid.expires_at,
            at
        ],
    )?;
    let read = || get_wait(db, &input.id).and_then(|w| w.ok_or(rusqlite::Error::QueryReturnedNoRows));
    let wait = read()?;
    for message in stored_since(db, &boxed.name, &valid.since)? {
        if !criterion_fits(&wait, &message) || served_already(db, &wait, message.row_id)? {
            continue;
        }
        let verdict = sender_verified(message.auth_results.as_deref(), &boxed.trusted_authserv, &message.from);
        if !verdict.ok {
            reject(db, &wait.id, verdict.why)?;
            continue;
        }
        let changed = db.execute(
            "UPDATE mail_waits SET status = 'matched', matched_message_id = ?, resolved_at = ?, reject_note = NULL WHERE id = ? AND status = 'open'",
            params![message.row_id, at, wait.id],
        )?;
        if changed == 1 {
            break;
        }
    }
    let after = read()?;
    let matched = after.status == "matched";
    Ok(CreatedWait { wait: after, matched })
}

fn closing_text(wait: &MailWait, kind: &str) -> String {
    wake_text(&WakeFacts {
        kind,
        wait_id: &wait.id,
        mailbox: &wait.mailbox,
        from: &wait.from_match,
        subject: wait.subject_contains.as_deref().unwrap_or(""),
        received_at: &wait.expires_at,
        message_id: "",
    })
}

/// Every open wait past its deadline becomes `expired` with a pending wake.
pub fn expire_due(db: &Connection, now_ms: i64) -> rusqlite::Result<Vec<MailWait>> {
    let at = js::iso_time(now_ms);
    let mut done = Vec::new();
    for wait in select(db, "SELECT * FROM mail_waits WHERE status = 'open' AND expires_at <= ?", [&at])? {
        let text = closing_text(&wait, "expired");
        let changed = db.execute(
            "UPDATE mail_waits SET status = 'expired', resolved_at = ?, wake_state = 'pending', wake_text = ? WHERE id = ? AND status = 'open'",
            params![at, text, wait.id],
        )?;
        if changed == 1 {
            done.extend(get_wait(db, &wait.id)?);
        }
    }
    Ok(done)
}

/// Withdraws an open wait, or the wake of a chat's ended wait that has not
/// reached it. With `release` a card owner gets a pending wake.
pub fn cancel_wait(db: &Connection, id: &str, now_ms: i64, note: &str, release: bool) -> rusqlite::Result<bool> {
    let Some(wait) = get_wait(db, id)? else { return Ok(false) };
    if wait.status != "open" {
        // A card's wake releases the card: it stays.
        let owed = wait.owner_kind == WaitOwnerKind::Chat && wait.wake_state == "pending";
        return Ok(owed && !wake_stored(db, &wait.owner_id, id)? && mark_wake(db, id, "dropped")?);
    }
    let wake = (release && wait.owner_kind == WaitOwnerKind::Card).then(|| closing_text(&wait, "cancelled"));
    Ok(db.execute(
        "UPDATE mail_waits SET status = 'cancelled', resolved_at = ?, reject_note = ?, wake_state = CASE WHEN ? IS NULL THEN wake_state ELSE 'pending' END, wake_text = COALESCE(?, wake_text) WHERE id = ? AND status = 'open'",
        params![js::iso_time(now_ms), js::cut(note, 300), wake, wake, id],
    )? == 1)
}

pub fn pending_wakes(db: &Connection) -> rusqlite::Result<Vec<MailWait>> {
    select(db, "SELECT * FROM mail_waits WHERE wake_state = 'pending' ORDER BY resolved_at, id", [])
}

/// `state`: `delivered` or `dropped`.
pub fn mark_wake(db: &Connection, id: &str, state: &str) -> rusqlite::Result<bool> {
    Ok(db.execute("UPDATE mail_waits SET wake_state = ? WHERE id = ? AND wake_state = 'pending'", [state, id])? == 1)
}

/// When the first open wait of the mailbox expires, as written.
pub fn next_expiry(db: &Connection, mailbox: &str) -> rusqlite::Result<Option<String>> {
    db.query_row("SELECT MIN(expires_at) FROM mail_waits WHERE status = 'open' AND mailbox = ?", [mailbox], |r| r.get(0))
}

pub fn count_open(db: &Connection, mailbox: &str) -> rusqlite::Result<i64> {
    db.query_row("SELECT COUNT(*) FROM mail_waits WHERE status = 'open' AND mailbox = ?", [mailbox], |r| r.get(0))
}
