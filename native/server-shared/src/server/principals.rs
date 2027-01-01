//! `server/lib/principals.ts`: from a device to the set of its principals.
//! Every branch falls towards less power.
//!
//! `native/gate` has the same resolution for the front, private to its crate;
//! this is the public one. The principal types are the gate's. It reads only.

use topics_gate::{Principal, SubjectKind};
use topics_server_core::rusqlite::{types::Value as Sql, Connection, OptionalExtension};

#[derive(Debug, Clone)]
pub struct Principals {
    pub list: Vec<Principal>,
    pub person_id: Option<String>,
    pub confined: bool,
    pub rev: f64,
}

/// A stored value read as `Number(v ?? 0)`.
fn number(value: Sql) -> f64 {
    match value {
        Sql::Null => 0.0,
        Sql::Integer(n) => n as f64,
        Sql::Real(n) => n,
        Sql::Text(t) => crate::shared::relay_http::js_number(&t),
        Sql::Blob(_) => f64::NAN,
    }
}

/// `principalsRev`: zero before the table exists.
pub fn principals_rev(db: &Connection) -> f64 {
    db.query_row("SELECT rev FROM principals_rev WHERE singleton = 1", [], |r| r.get::<_, Sql>(0))
        .optional()
        .ok()
        .flatten()
        .map_or(0.0, number)
}

/// `resolvePrincipals`. `Err` is the query of the organizations failing, which
/// Bun lets through too.
pub fn resolve_principals(db: &Connection, device_id: &str) -> Result<Principals, String> {
    let rev = principals_rev(db);
    let own = |rev: f64| Principals {
        list: vec![Principal { kind: SubjectKind::Device, id: device_id.to_string() }],
        person_id: None,
        confined: true,
        rev,
    };
    let row = db
        .query_row(
            "SELECT d.person_id, p.revoked_at, d.revoked_at, (io.person_id IS NOT NULL)
               FROM devices d
               LEFT JOIN people p               ON p.id = d.person_id
               LEFT JOIN installation_owners io ON io.person_id = d.person_id AND d.access = 'full'
              WHERE d.id = ?",
            [device_id],
            |r| Ok((r.get::<_, Sql>(0)?, r.get::<_, Sql>(1)?, r.get::<_, Sql>(2)?, r.get::<_, bool>(3)?)),
        )
        .optional();
    // A schema older than the people: the device is the subject, confined.
    let Ok(row) = row else { return Ok(own(0.0)) };
    let (person_id, is_owner) = match row {
        Some((Sql::Text(person), Sql::Null, Sql::Null, is_owner)) if !person.is_empty() => (person, is_owner),
        _ => return Ok(own(rev)),
    };
    let mut out = own(rev);
    out.list.push(Principal { kind: SubjectKind::Person, id: person_id.clone() });
    let said = |e: topics_server_core::rusqlite::Error| e.to_string();
    let mut orgs = db
        .prepare(
            "SELECT om.org_id
               FROM org_members om
               JOIN orgs o ON o.id = om.org_id
              WHERE om.person_id = ?
                AND om.revoked_at IS NULL
                AND om.local_blocked_at IS NULL
                AND o.revoked_at IS NULL",
        )
        .map_err(said)?;
    for id in orgs.query_map([&person_id], |r| r.get::<_, String>(0)).map_err(said)? {
        out.list.push(Principal { kind: SubjectKind::Org, id: id.map_err(said)? });
    }
    out.person_id = Some(person_id);
    out.confined = !is_owner;
    Ok(out)
}
