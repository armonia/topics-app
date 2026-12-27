//! Sharing (`auth.ts`): public links, grants and where the relay is.

use serde_json::{json, Value};
use topics_server_core::rusqlite::types::Value as Sql;
use topics_server_core::rusqlite::{params, Connection, Result};

use super::access::{devices_of_subject, internal};
use super::{short_uuid, text, uuid, Ask, Done, Effect, Here};
use crate::db::{self, text as cell};

const DAY_MS: f64 = 86_400_000.0;

fn is_resource_type(t: &str) -> bool {
    matches!(t, "task" | "topic" | "project")
}

pub(crate) fn is_subject_kind(kind: &str) -> bool {
    matches!(kind, "device" | "person" | "org")
}

/// `subjectRejection` of `recipients.ts`: why this subject cannot receive.
pub(crate) fn rejection(db: &Connection, kind: &str, id: &str) -> Result<Option<(u16, &'static str)>> {
    if kind == "device" {
        if !db::exists(db, "SELECT id FROM devices WHERE id = ? AND revoked_at IS NULL", [id])? {
            return Ok(Some((404, "unknown_device")));
        }
        return Ok((!db::resolve_principals(db, id)?.confined).then_some((400, "device_not_guest")));
    }
    if kind == "person" {
        let check = || -> Result<Option<(u16, &'static str)>> {
            let Some(p) = db::first(db, "SELECT revoked_at FROM people WHERE id = ?", [id])? else { return Ok(Some((404, "unknown_person"))) };
            if !p[0].is_null() {
                return Ok(Some((400, "person_revoked")));
            }
            if db::exists(db, "SELECT 1 FROM installation_owners WHERE person_id = ?", [id])? {
                return Ok(Some((400, "person_is_owner")));
            }
            let row = db::first(
                db,
                "SELECT COUNT(*), SUM(CASE WHEN revoked_at IS NULL AND local_blocked_at IS NULL THEN 1 ELSE 0 END) FROM org_members WHERE person_id = ?",
                [id],
            )?;
            let removed = row.is_some_and(|r| db::number(&r[0]) > 0.0 && db::number(&r[1]) == 0.0);
            Ok(removed.then_some((400, "person_removed")))
        };
        return Ok(check().unwrap_or(Some((400, "db_unavailable"))));
    }
    Ok(match db::first(db, "SELECT revoked_at FROM orgs WHERE id = ?", [id]) {
        Ok(Some(o)) => (!o[0].is_null()).then_some((400, "org_revoked")),
        Ok(None) => Some((404, "unknown_org")),
        Err(_) => Some((400, "db_unavailable")),
    })
}

/// The id a grant is written under and every id it may already be under.
fn resource(db: &Connection, kind: &str, id: &str) -> (String, Vec<String>) {
    if kind == "project" {
        db::project_identity(db, id)
    } else {
        (id.to_string(), vec![id.to_string()])
    }
}

/// A share of a card or a chat that does not exist is a live row nobody can see to take back.
/// `None`: the database could not be asked.
fn is_unknown_resource(db: &Connection, kind: &str, id: &Sql) -> Option<bool> {
    let table = match kind {
        "task" => "tasks",
        "topic" => "topics",
        _ => return Some(false),
    };
    db.query_row(&format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id = ?1)"), [id], |row| row.get::<_, bool>(0)).ok().map(|known| !known)
}

/// `a ?? b` over strings of the body; a `null` falls through.
fn either<'a>(body: &'a Option<Value>, first: &str, second: &str) -> Option<&'a Value> {
    super::field(body, first).filter(|v| !v.is_null()).or_else(|| super::field(body, second).filter(|v| !v.is_null()))
}

/// What JavaScript would bind: a text or a number. `None` for what counts as absent.
fn bound(value: &Value) -> Option<Sql> {
    match value {
        Value::String(s) if !s.is_empty() => Some(Sql::Text(s.clone())),
        Value::Number(n) if n.as_f64() != Some(0.0) => n.as_i64().map(Sql::Integer).or_else(|| n.as_f64().map(Sql::Real)),
        _ => None,
    }
}

fn mint_link(db: &Connection, here: &Here, ask: &Ask) -> Done {
    // Without a relay nothing is minted; listing and revoking stay.
    if here.relay_base_url.is_none() {
        return Done::refuse(409, "public_sharing_off");
    }
    let body = &ask.body;
    let kind = match super::field(body, "resourceType") {
        None | Some(Value::Null) => "task",
        Some(v) => v.as_str().unwrap_or(""),
    };
    if !is_resource_type(kind) {
        return Done::refuse(400, "unknown_resource_type");
    }
    let Some(id) = super::field(body, "resourceId").and_then(bound) else { return Done::refuse(400, "resource_id_required") };
    match is_unknown_resource(db, kind, &id) {
        Some(false) => {}
        Some(true) => return Done::refuse(404, "unknown_resource"),
        None => return Done::refuse(400, "db_unavailable"),
    }
    let days = super::field(body, "giorni").and_then(Value::as_f64).filter(|g| *g > 0.0).map_or(7.0, |g| g.min(30.0));
    let (Ok(mut reference), Some(key)) = (short_uuid(), (here.share_key)()) else { return internal() };
    reference.truncate(22);
    let expires = here.now_ms as f64 + days * DAY_MS;
    let expires_sql = if expires.fract() == 0.0 { Sql::Integer(expires as i64) } else { Sql::Real(expires) };
    let written = db.execute(
        "INSERT INTO share_links (ref, key, resource_type, resource_id, created_at, expires_at) VALUES (?,?,?,?,?,?)",
        params![reference, key, kind, id, here.now_ms, expires_sql],
    );
    if written.is_err() {
        return Done::refuse(400, "db_unavailable");
    }
    // The key leaves here and never again.
    Done::ok(json!({ "ref": reference, "key": key, "expiresAt": crate::js::number(expires) }))
}

fn grant(db: &Connection, here: &Here, ask: &Ask) -> Result<Done> {
    let body = &ask.body;
    let kind = match super::field(body, "resourceType") {
        None | Some(Value::Null) => "task",
        Some(v) => v.as_str().unwrap_or(""),
    };
    let asked = either(body, "resourceId", "taskId").and_then(Value::as_str).unwrap_or("");
    if !is_resource_type(kind) {
        return Ok(Done::refuse(400, "unknown_resource_type"));
    }
    let subject_kind = super::field(body, "subjectType")
        .filter(|v| !v.is_null())
        .map(|v| v.as_str().unwrap_or("").to_string())
        .or_else(|| text(body, "deviceId").filter(|d| !d.is_empty()).map(|_| "device".to_string()))
        .unwrap_or_default();
    let subject = either(body, "subjectId", "deviceId").and_then(Value::as_str).unwrap_or("");
    if asked.is_empty() || subject.is_empty() || subject_kind.is_empty() {
        return Ok(Done::refuse(400, "subject_required"));
    }
    if !is_subject_kind(&subject_kind) {
        return Ok(Done::refuse(400, "unknown_subject_kind"));
    }
    let (id, aliases) = resource(db, kind, asked);
    let level = match super::field(body, "level") {
        None => "read",
        Some(v) => match v.as_str() {
            Some(level @ ("read" | "comment" | "edit")) => level,
            _ => return Ok(Done::refuse(400, "unknown_level")),
        },
    };
    if let Some((status, code)) = rejection(db, &subject_kind, subject)? {
        return Ok(Done::refuse(status, code));
    }
    match is_unknown_resource(db, kind, &Sql::Text(id.clone())) {
        Some(false) => {}
        Some(true) => return Ok(Done::refuse(404, "unknown_resource")),
        None => return Ok(Done::refuse(400, "db_unavailable")),
    }
    // Drop then put: the unique index would ignore a second level.
    for alias in &aliases {
        drop_grant(db, &subject_kind, subject, kind, alias)?;
    }
    let Ok(grant_id) = uuid() else { return Ok(internal()) };
    db.execute(
        "INSERT OR IGNORE INTO grants (id, subject_type, subject_id, resource_type, resource_id, level, granted_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        params![grant_id, subject_kind, subject, kind, id, level, here.now_ms],
    )?;
    Ok(changed(Done::ok(json!({ "ok": true })), devices_of_subject(db, &subject_kind, subject)))
}

fn drop_grant(db: &Connection, subject_kind: &str, subject: &str, kind: &str, id: &str) -> Result<usize> {
    db.execute("DELETE FROM grants WHERE subject_type = ? AND subject_id = ? AND resource_type = ? AND resource_id = ?", [subject_kind, subject, kind, id])
}

pub(crate) fn changed(done: Done, devices: Vec<String>) -> Done {
    devices.into_iter().fold(done, |done, d| done.with(Effect::ToDevice(d, json!({ "type": "auth:shares-changed" }))))
}

fn revoke_grant(db: &Connection, ask: &Ask) -> Result<Done> {
    let param = |name: &str| crate::js::param(ask.query.as_deref(), name);
    let kind = param("resourceType").unwrap_or_else(|| "task".into());
    let asked = param("resourceId").or_else(|| param("taskId")).unwrap_or_default();
    let subject_kind = param("subjectType").unwrap_or_else(|| if param("deviceId").is_some_and(|d| !d.is_empty()) { "device".into() } else { String::new() });
    let subject = param("subjectId").or_else(|| param("deviceId")).unwrap_or_default();
    if !is_resource_type(&kind) {
        return Ok(Done::refuse(400, "unknown_resource_type"));
    }
    if !is_subject_kind(&subject_kind) {
        return Ok(Done::refuse(400, "unknown_subject_kind"));
    }
    // Who to tell is read before the row goes.
    let devices = devices_of_subject(db, &subject_kind, &subject);
    for alias in resource(db, &kind, &asked).1 {
        drop_grant(db, &subject_kind, &subject, &kind, &alias)?;
    }
    Ok(changed(Done::ok(json!({ "ok": true })), devices))
}

pub(super) fn route(db: &Connection, here: &Here, ask: &Ask) -> Option<Done> {
    let thrown = |done: Result<Done>| {
        done.unwrap_or_else(|error| {
            eprintln!("[people] shares: {error}");
            internal()
        })
    };
    Some(match (ask.method.as_str(), ask.path.as_str()) {
        ("GET", "/api/auth/relay") => Done::ok(json!({
            "enabled": here.relay_base_url.is_some(),
            "baseUrl": here.relay_base_url,
            "relayId": here.relay_id,
            "connected": here.relay_connected,
        })),
        ("POST", "/api/auth/share-links") => mint_link(db, here, ask),
        ("DELETE", "/api/auth/share-links") => {
            let reference = crate::js::param(ask.query.as_deref(), "ref").unwrap_or_default();
            let _ = db.execute("UPDATE share_links SET revoked_at = ? WHERE ref = ? AND revoked_at IS NULL", params![here.now_ms, reference]);
            Done::ok(json!({ "ok": true }))
        }
        ("POST", "/api/auth/shares") => thrown(grant(db, here, ask)),
        ("DELETE", "/api/auth/shares") => thrown(revoke_grant(db, ask)),
        _ => return None,
    })
}

/// The ids of a query's first column.
pub(crate) fn first_column(rows: Vec<Vec<Value>>) -> Vec<String> {
    rows.iter().map(|r| cell(&r[0]).to_string()).collect()
}
