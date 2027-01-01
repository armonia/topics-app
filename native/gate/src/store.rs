//! What the gate asks the database: `lib/identity.ts`, `lib/principals.ts`,
//! `lib/project-identity.ts` and the reading half of `lib/grants-query.ts`.
//! SELECT only, and the same SQL. Bun is the one writer of every table read here.
//!
//! An error is swallowed exactly where the TypeScript swallows it (always toward
//! less power); everywhere else it reaches the caller, which must refuse.

use rusqlite::{params, params_from_iter, Connection, OpenFlags, OptionalExtension, Result};
use sha2::{Digest, Sha256};

/// A connection that cannot write, whatever the code above it tries.
pub fn open_read_only(path: &std::path::Path) -> Result<Connection> {
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(std::time::Duration::from_secs(10))?;
    db.pragma_update(None, "query_only", true)?;
    Ok(db)
}

pub fn hash_token(token: &str) -> String {
    Sha256::digest(token.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubjectKind {
    Device,
    Person,
    Org,
}

impl SubjectKind {
    pub fn as_str(self) -> &'static str {
        match self {
            SubjectKind::Device => "device",
            SubjectKind::Person => "person",
            SubjectKind::Org => "org",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Principal {
    pub kind: SubjectKind,
    pub id: String,
}

#[derive(Debug, Clone)]
pub struct Device {
    pub id: String,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub revoked: bool,
}

#[derive(Debug, Clone, Default)]
pub struct Identity {
    pub device: Option<Device>,
    pub principals: Vec<Principal>,
    pub confined: bool,
    pub rev: i64,
    pub screen: bool,
    pub node: bool,
}

fn principals_rev(db: &Connection) -> i64 {
    db.query_row(
        "SELECT rev FROM principals_rev WHERE singleton = 1",
        [],
        |r| r.get::<_, Option<i64>>(0),
    )
    .ok()
    .flatten()
    .unwrap_or(0)
}

struct Principals {
    list: Vec<Principal>,
    confined: bool,
    rev: i64,
}

fn resolve_principals(db: &Connection, device_id: &str) -> Result<Principals> {
    let rev = principals_rev(db);
    let own = Principal {
        kind: SubjectKind::Device,
        id: device_id.to_string(),
    };
    let row = db
        .query_row(
            "SELECT d.person_id            AS person_id,
                    p.revoked_at           AS person_revoked,
                    d.revoked_at           AS device_revoked,
                    (io.person_id IS NOT NULL) AS is_owner
               FROM devices d
               LEFT JOIN people p               ON p.id = d.person_id
               LEFT JOIN installation_owners io ON io.person_id = d.person_id AND d.access = 'full'
              WHERE d.id = ?",
            [device_id],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<i64>>(1)?,
                    r.get::<_, Option<i64>>(2)?,
                    r.get::<_, bool>(3)?,
                ))
            },
        )
        .optional();
    // A schema older than the people: the device is the subject, confined.
    let Ok(row) = row else {
        return Ok(Principals {
            list: vec![own],
            confined: true,
            rev: 0,
        });
    };
    let person = match row {
        Some((Some(person), None, None, is_owner)) if !person.is_empty() => (person, is_owner),
        _ => {
            return Ok(Principals {
                list: vec![own],
                confined: true,
                rev,
            })
        }
    };
    let (person_id, is_owner) = person;
    let mut list = vec![
        own,
        Principal {
            kind: SubjectKind::Person,
            id: person_id.clone(),
        },
    ];
    let mut orgs = db.prepare(
        "SELECT om.org_id AS id
           FROM org_members om
           JOIN orgs o ON o.id = om.org_id
          WHERE om.person_id = ?
            AND om.revoked_at IS NULL
            AND om.local_blocked_at IS NULL
            AND o.revoked_at IS NULL",
    )?;
    for id in orgs.query_map([&person_id], |r| r.get::<_, String>(0))? {
        list.push(Principal {
            kind: SubjectKind::Org,
            id: id?,
        });
    }
    Ok(Principals {
        list,
        confined: !is_owner,
        rev,
    })
}

/// A missing table (schema older than the migration) is "no".
fn has_row(db: &Connection, sql: &str, device_id: &str) -> bool {
    db.query_row(sql, [device_id], |_| Ok(()))
        .optional()
        .is_ok_and(|row| row.is_some())
}

/// Who holds this session token, from another computer than this one.
pub fn resolve_identity(db: &Connection, token: Option<&str>) -> Result<Identity> {
    let nobody = Identity {
        confined: true,
        ..Identity::default()
    };
    let Some(token) = token else {
        return Ok(nobody);
    };
    let device = db
        .query_row(
            "SELECT id, created_at, last_seen_at, revoked_at FROM devices WHERE token_hash = ?",
            [hash_token(token)],
            |r| {
                Ok(Device {
                    id: r.get(0)?,
                    created_at: r.get(1)?,
                    last_seen_at: r.get(2)?,
                    revoked: r.get::<_, Option<i64>>(3)?.is_some(),
                })
            },
        )
        .optional()?;
    let Some(device) = device else {
        return Ok(nobody);
    };
    // Returned, so the refusal can say "revoked", but with no power at all.
    if device.revoked {
        return Ok(Identity {
            device: Some(device),
            ..nobody
        });
    }
    if has_row(
        db,
        "SELECT 1 FROM screen_devices WHERE device_id = ?",
        &device.id,
    ) {
        let principals = vec![Principal {
            kind: SubjectKind::Device,
            id: device.id.clone(),
        }];
        return Ok(Identity {
            device: Some(device),
            principals,
            confined: true,
            screen: true,
            ..Identity::default()
        });
    }
    let p = resolve_principals(db, &device.id)?;
    let node = has_row(
        db,
        "SELECT 1 FROM node_devices WHERE device_id = ?",
        &device.id,
    );
    Ok(Identity {
        device: Some(device),
        principals: p.list,
        confined: p.confined,
        rev: p.rev,
        screen: false,
        node,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Delegated {
    pub authorization_id: String,
    pub capability_id: String,
}

pub fn resolve_delegated(
    db: &Connection,
    token: Option<&str>,
    capability: Option<&str>,
    now: i64,
) -> Option<Delegated> {
    let token = token?;
    let capability = capability.filter(|c| !c.is_empty())?;
    db.query_row(
        "SELECT id, capability_id
           FROM delegated_node_authorizations
          WHERE credential_hash = ? AND capability_id = ?
            AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
        params![hash_token(token), capability, now],
        |r| {
            Ok(Delegated {
                authorization_id: r.get(0)?,
                capability_id: r.get(1)?,
            })
        },
    )
    .ok()
}

/// `projectIdForPath` of `shared/board-base.ts`: the hash runs over UTF-16 units.
pub fn project_id_for_path(path: &str) -> String {
    let dir = path
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .filter(|d| !d.is_empty())
        .unwrap_or("project");
    let hash = path
        .encode_utf16()
        .fold(0i32, |h, c| h.wrapping_mul(31).wrapping_add(c as i32));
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
fn project_identity(db: &Connection, project_id: &str) -> (String, Vec<String>) {
    let named = |store_id: String, path: String| {
        let board = project_id_for_path(&path);
        let aliases = if store_id == board {
            vec![board.clone()]
        } else {
            vec![board.clone(), store_id]
        };
        (board, aliases)
    };
    let found = || -> Result<Option<(String, Vec<String>)>> {
        let row = |r: &rusqlite::Row| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?));
        if let Some((id, path)) = db
            .query_row(
                "SELECT id, path FROM projects WHERE id = ?",
                [project_id],
                row,
            )
            .optional()?
        {
            return Ok(Some(named(id, path)));
        }
        let mut all = db.prepare("SELECT id, path FROM projects")?;
        let mut matched = None;
        for project in all.query_map([], row)? {
            let (id, path) = project?;
            let (board, aliases) = named(id, path);
            if aliases.iter().any(|a| a == project_id) {
                matched = Some((board, aliases));
            }
        }
        Ok(matched)
    };
    found()
        .ok()
        .flatten()
        .unwrap_or_else(|| (project_id.to_string(), vec![project_id.to_string()]))
}

/// `(subject_type = ? AND subject_id IN (..)) OR ..`, one branch per kind.
fn principal_match(principals: &[Principal], prefix: &str) -> Option<(String, Vec<String>)> {
    let mut branches = Vec::new();
    let mut args = Vec::new();
    for kind in [SubjectKind::Device, SubjectKind::Person, SubjectKind::Org] {
        let ids: Vec<&Principal> = principals
            .iter()
            .filter(|p| p.kind == kind && !p.id.is_empty())
            .collect();
        if ids.is_empty() {
            continue;
        }
        let marks = vec!["?"; ids.len()].join(",");
        branches.push(format!(
            "({prefix}subject_type = ? AND {prefix}subject_id IN ({marks}))"
        ));
        args.push(kind.as_str().to_string());
        args.extend(ids.iter().map(|p| p.id.clone()));
    }
    (!branches.is_empty()).then(|| (branches.join(" OR "), args))
}

/// The level of the strongest-first row on this resource: `deny` comes first.
fn first_level(
    db: &Connection,
    principals: &[Principal],
    resource_type: &str,
    ids: &[String],
) -> Result<Option<String>> {
    let Some((clause, args)) = principal_match(principals, "") else {
        return Ok(None);
    };
    let marks = vec!["?"; ids.len()].join(",");
    let sql = format!(
        "SELECT level FROM grants WHERE resource_type = ? AND resource_id IN ({marks}) AND ({clause})
          ORDER BY (level = 'deny') DESC, granted_at ASC"
    );
    let bound = std::iter::once(resource_type.to_string())
        .chain(ids.iter().cloned())
        .chain(args);
    db.query_row(&sql, params_from_iter(bound), |r| r.get::<_, String>(0))
        .optional()
}

/// May these principals read this task or chat? A `deny` on it beats its project.
pub fn has_grant(
    db: &Connection,
    principals: &[Principal],
    resource_type: &str,
    resource_id: &str,
) -> Result<bool> {
    if let Some(level) = first_level(db, principals, resource_type, &[resource_id.to_string()])? {
        return Ok(level != "deny");
    }
    if resource_type != "task" {
        return Ok(false);
    }
    let project = db
        .query_row(
            "SELECT project_id FROM tasks WHERE id = ?",
            [resource_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()
        .ok()
        .flatten()
        .flatten()
        .filter(|id| !id.is_empty());
    let Some(project) = project else {
        return Ok(false);
    };
    let (board, _) = project_identity(db, &project);
    let (_, aliases) = project_identity(db, &board);
    Ok(first_level(db, principals, "project", &aliases)?.is_some_and(|level| level != "deny"))
}

pub fn holds_grant_on_task_preview(
    db: &Connection,
    principals: &[Principal],
    suffix: &str,
) -> Result<bool> {
    if suffix.is_empty() {
        return Ok(false);
    }
    let Some((clause, mut args)) = principal_match(principals, "g.") else {
        return Ok(false);
    };
    let escaped = suffix
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    args.push(format!("%{escaped}"));
    let sql = format!(
        "SELECT 1 FROM grants g JOIN tasks t ON t.id = g.resource_id
          WHERE ({clause}) AND g.resource_type = 'task' AND g.level != 'deny' AND t.preview_image LIKE ? ESCAPE '\\'"
    );
    Ok(db
        .query_row(&sql, params_from_iter(args), |_| Ok(()))
        .optional()?
        .is_some())
}
