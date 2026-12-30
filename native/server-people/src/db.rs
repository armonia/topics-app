//! What several routes read: rows as JSON, people, organisations, principals.
//! The parts of `server/lib/{orgs,principals,follows,recipients,project-identity}.ts`
//! this crate uses.

use serde_json::Value;
use sha2::{Digest, Sha256};
use topics_server_core::rusqlite::types::ValueRef;
use topics_server_core::rusqlite::{Connection, OptionalExtension, Params, Result, Row};

/// A column as `bun:sqlite` hands it to `JSON.stringify`.
pub fn value(row: &Row, index: usize) -> Result<Value> {
    Ok(match row.get_ref(index)? {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(n) => Value::from(n),
        ValueRef::Real(n) => crate::js::number(n),
        ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => Value::from(b.to_vec()),
    })
}

/// `Number(column)`; NULL is 0, as `Number(null)` is.
pub fn number(value: &Value) -> f64 {
    match value {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => number_of_text(crate::js::trim(s)),
        _ => 0.0,
    }
}

use topics_server_js::string_to_number as number_of_text;

/// A string column; anything else, NULL included, is empty.
pub fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

/// Every row of a query, each as its columns in order.
pub fn all(db: &Connection, sql: &str, params: impl Params) -> Result<Vec<Vec<Value>>> {
    let mut statement = db.prepare(sql)?;
    let columns = statement.column_count();
    let rows = statement.query_map(params, |row| (0..columns).map(|i| value(row, i)).collect::<Result<Vec<_>>>())?;
    rows.collect()
}

pub fn first(db: &Connection, sql: &str, params: impl Params) -> Result<Option<Vec<Value>>> {
    let mut statement = db.prepare(sql)?;
    let columns = statement.column_count();
    statement.query_row(params, |row| (0..columns).map(|i| value(row, i)).collect::<Result<Vec<_>>>()).optional()
}

pub fn exists(db: &Connection, sql: &str, params: impl Params) -> Result<bool> {
    Ok(first(db, sql, params)?.is_some())
}

pub fn count(db: &Connection, sql: &str, params: impl Params) -> Result<i64> {
    Ok(first(db, sql, params)?.map(|row| number(&row[0]) as i64).unwrap_or(0))
}

pub fn placeholders(n: usize) -> String {
    vec!["?"; n].join(",")
}

pub fn hash_token(token: &str) -> String {
    Sha256::digest(token.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

// ── Organisations (`orgs.ts`).

pub use topics_server_shared::server::orgs::{acting_person_id, installation_org_id, live_member_count, org_alive, org_role};

// ── Principals (`principals.ts`).

pub struct Principals {
    pub person_id: Option<String>,
    pub confined: bool,
    pub orgs: Vec<String>,
}

pub fn resolve_principals(db: &Connection, device_id: &str) -> Result<Principals> {
    let device_only = || Principals { person_id: None, confined: true, orgs: Vec::new() };
    let Ok(row) = first(
        db,
        "SELECT d.person_id, p.revoked_at, d.revoked_at, (io.person_id IS NOT NULL)
           FROM devices d
           LEFT JOIN people p               ON p.id = d.person_id
           LEFT JOIN installation_owners io ON io.person_id = d.person_id
          WHERE d.id = ?",
        [device_id],
    ) else {
        return Ok(device_only());
    };
    let Some(row) = row else { return Ok(device_only()) };
    let person = text(&row[0]).to_string();
    if !row[2].is_null() || person.is_empty() || !row[1].is_null() {
        return Ok(device_only());
    }
    let orgs = all(
        db,
        "SELECT om.org_id AS id FROM org_members om JOIN orgs o ON o.id = om.org_id
          WHERE om.person_id = ? AND om.revoked_at IS NULL AND om.local_blocked_at IS NULL AND o.revoked_at IS NULL",
        [&person],
    )?;
    Ok(Principals {
        person_id: Some(person),
        confined: number(&row[3]) == 0.0,
        orgs: orgs.iter().map(|r| text(&r[0]).to_string()).collect(),
    })
}

// ── Privacy switches (`follows.ts`).

#[derive(Clone, Copy)]
pub struct Privacy {
    pub show_profile: bool,
    pub show_stats: bool,
    pub show_email: bool,
    pub show_followers: bool,
    pub show_presence: bool,
}

impl Privacy {
    pub fn to_json(self) -> Value {
        serde_json::json!({
            "showProfile": self.show_profile,
            "showStats": self.show_stats,
            "showEmail": self.show_email,
            "showFollowers": self.show_followers,
            "showPresence": self.show_presence,
        })
    }
}

pub fn privacy(db: &Connection, person_id: &str) -> Privacy {
    let row = first(db, "SELECT show_profile, show_stats, show_email, show_followers, show_presence FROM people WHERE id = ?", [person_id]);
    let Ok(Some(row)) = row else {
        return Privacy { show_profile: true, show_stats: true, show_email: false, show_followers: true, show_presence: true };
    };
    // `Number(v) !== 0`: NULL is off, a text that is not a number is on.
    let on = |i: usize| number(&row[i]) != 0.0;
    Privacy { show_profile: on(0), show_stats: on(1), show_email: on(2), show_followers: on(3), show_presence: on(4) }
}

// ── Project identity (`project-identity.ts`).

/// `projectIdForPath` of `shared/board-base.ts`: the hash runs over UTF-16 units.
fn project_id_for_path(path: &str) -> String {
    let dir = path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().filter(|d| !d.is_empty()).unwrap_or("project");
    let hash = path.encode_utf16().fold(0i32, |h, c| h.wrapping_mul(31).wrapping_add(c as i32));
    let mut n = hash.unsigned_abs();
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit(n % 36, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            break;
        }
    }
    let base36: String = digits.iter().rev().take(6).collect();
    format!("{dir}-{base36}")
}

/// The board id of a project given either of its names, and every name it has.
pub fn project_identity(db: &Connection, project_id: &str) -> (String, Vec<String>) {
    let named = |store_id: &str, path: &str| {
        let board = project_id_for_path(path);
        let aliases = if store_id == board { vec![board.clone()] } else { vec![board.clone(), store_id.to_string()] };
        (board, aliases)
    };
    let found = || -> Result<Option<(String, Vec<String>)>> {
        if let Some(row) = first(db, "SELECT id, path FROM projects WHERE id = ?", [project_id])? {
            return Ok(Some(named(text(&row[0]), text(&row[1]))));
        }
        let rows = all(db, "SELECT id, path FROM projects", [])?;
        // The last project that claims the name wins, as with a `Map`.
        Ok(rows.iter().rev().map(|r| named(text(&r[0]), text(&r[1]))).find(|(_, aliases)| aliases.iter().any(|a| a == project_id)))
    };
    found().ok().flatten().unwrap_or_else(|| (project_id.to_string(), vec![project_id.to_string()]))
}
