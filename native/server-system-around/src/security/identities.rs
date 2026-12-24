//! `lib/person-identities.ts`: the real sender of a message from a channel.
//!
//! The functions take the connection: `people`, `messages`, `usage_records` and
//! `tasks` have other writers in Bun, so whoever wires this decides who writes.

use std::collections::HashSet;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection, OptionalExtension, Result};

use super::{js, ports::Orgs};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sender {
    pub channel: String,
    pub id: String,
    pub name: String,
    pub owner: bool,
}

/// The body's `sender` field, validated; `None` when missing or malformed.
pub fn parse_sender(raw: &Value) -> Option<Sender> {
    if !(raw.is_object() || raw.is_array()) {
        return None;
    }
    let text = |key: &str| js::trim(raw[key].as_str().unwrap_or("")).to_string();
    let (channel, id, name) = (text("channel"), text("id"), text("name"));
    if raw["owner"] == Value::Bool(true) {
        return Some(Sender { channel, id, name, owner: true });
    }
    if channel.is_empty() || id.is_empty() {
        return None;
    }
    let name = if name.is_empty() { &id } else { &name };
    Some(Sender { channel: js::head(&channel, 64).into(), name: js::head(name, 200).into(), id: js::head(&id, 200).into(), owner: false })
}

pub fn normalize_external_id(channel: &str, id: &str) -> String {
    let s = js::trim(id);
    if channel != "whatsapp" {
        return s.to_string();
    }
    let lower = s.to_ascii_lowercase();
    let cut = ["@s.whatsapp.net", "@c.us"].iter().find(|suffix| lower.ends_with(*suffix)).map_or(s.len(), |suffix| s.len() - suffix.len());
    let s = &s[..cut];
    s.strip_prefix('+').unwrap_or(s).to_string()
}

/// Only the owner (loopback included) may declare who wrote.
pub fn sender_allowed(role: Option<&str>, delegated_authorization_id: Option<&str>) -> bool {
    match role {
        None => true,
        Some(role) => role == "owner" && delegated_authorization_id.is_none_or(str::is_empty),
    }
}

fn uuid() -> Result<String> {
    super::connections::random_uuid().map_err(|e| topics_server_core::rusqlite::Error::ToSqlConversionFailure(e.into()))
}

/// The person bound to an external id, or a new `people` row bound now.
pub fn person_for_identity(db: &Connection, channel: &str, raw_id: &str, raw_name: &str, now_ms: i64) -> Result<String> {
    let external = normalize_external_id(channel, raw_id);
    let name = js::trim(raw_name);
    let name = if name.is_empty() { external.as_str() } else { name };
    let found: Option<String> = db
        .query_row("SELECT person_id FROM person_identities WHERE channel = ? AND external_id = ?", params![channel, external], |r| r.get(0))
        .optional()?;
    if let Some(found) = found {
        return Ok(found);
    }
    let person = uuid()?;
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO people (id, display_name, created_at, origin, rev, updated_at) VALUES (?, ?, ?, 'local', 1, ?)",
        params![person, name, now_ms, now_ms],
    )?;
    tx.execute("INSERT INTO person_identities (channel, external_id, person_id, created_at) VALUES (?, ?, ?, ?)", params![channel, external, person, now_ms])?;
    tx.commit()?;
    Ok(person)
}

/// The author of a message with `sender`.
pub fn author_for_sender(db: &Connection, orgs: &dyn Orgs, sender: &Sender, now_ms: i64) -> Result<Value> {
    let person = if sender.owner { orgs.acting_person_id(None) } else { Some(person_for_identity(db, &sender.channel, &sender.id, &sender.name, now_ms)?) };
    Ok(json!({ "authorPersonId": person, "authorDeviceId": null }))
}

/// People born from a channel and nothing else; only they can be folded into someone else.
pub fn channel_only_people(db: &Connection) -> Result<HashSet<String>> {
    db.prepare(
        "SELECT DISTINCT pi.person_id id FROM person_identities pi JOIN people p ON p.id = pi.person_id
    WHERE p.remote_id IS NULL AND p.email IS NULL
      AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.person_id = pi.person_id)
      AND NOT EXISTS (SELECT 1 FROM org_members o WHERE o.person_id = pi.person_id)
      AND NOT EXISTS (SELECT 1 FROM installation_owners i WHERE i.person_id = pi.person_id)",
    )?
    .query_map([], |r| r.get(0))?
    .collect()
}

/// Folds a channel-born person into another one. Answers as Bun's `MergeOutcome`.
pub fn merge_channel_person(db: &Connection, from: &str, into: &str, now_ms: i64) -> Result<Value> {
    let refuse = |status: u16, error: &str| Ok(json!({ "ok": false, "status": status, "error": error }));
    if from.is_empty() || into.is_empty() || from == into {
        return refuse(400, "two different people required");
    }
    let exists = |id: &str| db.query_row("SELECT 1 FROM people WHERE id = ?", [id], |_| Ok(())).optional().map(|r| r.is_some());
    if !exists(from)? || !exists(into)? {
        return refuse(404, "person not found");
    }
    if !channel_only_people(db)?.contains(from) {
        return refuse(409, "only a person born from a channel, with no device, organisation or account, can be merged");
    }
    let tx = db.unchecked_transaction()?;
    let identities = tx.execute("UPDATE person_identities SET person_id = ? WHERE person_id = ?", params![into, from])?;
    let messages = tx.execute("UPDATE messages SET author_person_id = ? WHERE author_person_id = ?", params![into, from])?;
    let usage = tx.execute("UPDATE usage_records SET author_person_id = ? WHERE author_person_id = ?", params![into, from])?;
    let tasks = tx.execute("UPDATE tasks SET run_initiator_person_id = ? WHERE run_initiator_person_id = ?", params![into, from])?;
    tx.execute("DELETE FROM people WHERE id = ?", [from])?;
    tx.execute("UPDATE people SET rev = rev + 1, updated_at = ? WHERE id = ?", params![now_ms, into])?;
    tx.commit()?;
    Ok(json!({ "ok": true, "moved": { "identities": identities, "messages": messages, "usageRecords": usage, "tasks": tasks } }))
}
