//! `deliver/registry.ts`, the register of once-only sends: `delivering` is
//! written before the adapter is called, and a row found so at boot is `unknown`.
//! The mail ledger (another card) goes through these calls too.

use serde_json::Value;
use topics_server_core::js::stringify;
use topics_server_core::rusqlite::{params, Connection};

use crate::schedule::store::{self, one, Fail};
use crate::schedule::time::iso;

pub struct DeliveryRow {
    pub key: String,
    pub kind: String,
    pub state: String,
    pub attempts: i64,
    pub detail: Option<String>,
}

pub fn get(db: &Connection, key: &str) -> Result<Option<DeliveryRow>, Fail> {
    one(db, "SELECT key, kind, state, attempts, detail FROM deliveries WHERE key = ?", [key], |r| {
        Ok(DeliveryRow { key: r.get(0)?, kind: r.get(1)?, state: r.get(2)?, attempts: r.get(3)?, detail: r.get(4)? })
    })
}

/// True for the one caller that wrote the row.
pub fn claim(db: &Connection, key: &str, kind: &str, now: i64) -> Result<bool, Fail> {
    let at = iso(now)?;
    Ok(store::run(db, "INSERT INTO deliveries (key, kind, state, attempts, created_at, updated_at) VALUES (?, ?, 'delivering', 0, ?, ?) ON CONFLICT(key) DO NOTHING", params![key, kind, at, at])? == 1)
}

/// A send that waits for a person.
pub fn hold(db: &Connection, key: &str, kind: &str, payload: &Value, now: i64) -> Result<bool, Fail> {
    let at = iso(now)?;
    Ok(store::run(db, "INSERT INTO deliveries (key, kind, state, attempts, payload_json, created_at, updated_at) VALUES (?, ?, 'pending', 0, ?, ?, ?) ON CONFLICT(key) DO NOTHING", params![key, kind, stringify(payload), at, at])? == 1)
}

pub fn payload_of(db: &Connection, key: &str) -> Result<Option<Value>, Fail> {
    let text: Option<Option<String>> = one(db, "SELECT payload_json FROM deliveries WHERE key = ?", [key], |r| r.get(0))?;
    text.flatten().filter(|t| !t.is_empty()).map(|t| serde_json::from_str(&t).map_err(|e| format!("JSON Parse error: {e}"))).transpose()
}

pub fn update_payload(db: &Connection, key: &str, payload: &Value, now: i64) -> Result<bool, Fail> {
    Ok(store::run(db, "UPDATE deliveries SET payload_json = ?, updated_at = ? WHERE key = ? AND state = 'pending'", params![stringify(payload), iso(now)?, key])? == 1)
}

/// `pending` to `delivering`, once.
pub fn start(db: &Connection, key: &str, now: i64) -> Result<bool, Fail> {
    Ok(store::run(db, "UPDATE deliveries SET state = 'delivering', attempts = attempts + 1, updated_at = ? WHERE key = ? AND state = 'pending'", params![iso(now)?, key])? == 1)
}

pub fn drop_pending(db: &Connection, key: &str, detail: &str, now: i64) -> Result<bool, Fail> {
    Ok(store::run(db, "UPDATE deliveries SET state = 'not_delivered', detail = ?, updated_at = ? WHERE key = ? AND state = 'pending'", params![detail, iso(now)?, key])? == 1)
}

/// Counts one more call to the adapter, written before the call.
pub fn begin_attempt(db: &Connection, key: &str, now: i64) -> Result<i64, Fail> {
    store::run(db, "UPDATE deliveries SET attempts = attempts + 1, state = 'delivering', updated_at = ? WHERE key = ?", params![iso(now)?, key])?;
    Ok(get(db, key)?.map_or(0, |r| r.attempts))
}

/// Only a row still `delivering` moves.
pub fn finish(db: &Connection, key: &str, state: &str, detail: Option<&str>, now: i64) -> Result<bool, Fail> {
    Ok(store::run(db, "UPDATE deliveries SET state = ?, detail = COALESCE(?, detail), updated_at = ? WHERE key = ? AND state = 'delivering'", params![state, detail, iso(now)?, key])? == 1)
}

pub fn record(db: &Connection, key: &str, kind: &str, state: &str, detail: &str, now: i64) -> Result<bool, Fail> {
    let at = iso(now)?;
    Ok(store::run(db, "INSERT INTO deliveries (key, kind, state, attempts, detail, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?) ON CONFLICT(key) DO NOTHING", params![key, kind, state, detail, at, at])? == 1)
}

/// A cut mail proven not sent goes out again, for one caller, within `max_attempts`.
pub fn resume(db: &Connection, key: &str, max_attempts: i64, now: i64) -> Result<bool, Fail> {
    Ok(store::run(db, "UPDATE deliveries SET state = 'delivering', attempts = attempts + 1, updated_at = ? WHERE key = ? AND state = 'unknown' AND attempts < ?", params![iso(now)?, key, max_attempts])? == 1)
}

pub fn settle_found(db: &Connection, key: &str, detail: &str, now: i64) -> Result<bool, Fail> {
    Ok(store::run(db, "UPDATE deliveries SET state = 'delivered', detail = ?, updated_at = ? WHERE key = ? AND state = 'unknown'", params![detail, iso(now)?, key])? == 1)
}

/// Boot: what was mid-send may have left.
pub fn recover_at_boot(db: &Connection, now: i64) -> Result<usize, Fail> {
    store::run(db, "UPDATE deliveries SET state = 'unknown', detail = 'The server stopped while this was being sent: it may have gone out.', updated_at = ? WHERE state = 'delivering'", [iso(now)?])
}
