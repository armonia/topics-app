//! The reads of `server/routes/auth.ts` and `account.ts`. Every write of these two
//! routers lands in a table with other writers in Bun, or closes sockets Bun holds.

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{params_from_iter, Connection, Result};

use crate::db::{self, number, text};
use crate::{js, Env, Outcome, Reply, Request};

pub fn route(db: &Connection, env: &Env, req: &Request) -> Result<Outcome> {
    if req.method != "GET" {
        return Ok(Outcome::Delegate);
    }
    let reply = match req.path {
        "/api/auth/session" => Some(session(db, req)?),
        "/api/auth/subjects" => Some(subjects(db)?),
        "/api/auth/me" => Some(me(db)),
        "/api/auth/orgs" => Some(orgs(db, req)),
        "/api/auth/share-links" => share_links(db, env, req),
        "/api/auth/shares" => shares(db, req)?,
        "/api/auth/account" => Some(account(db, env, req)),
        path => match members_of(path) {
            Some(Some(org)) => members(db, req, &org)?,
            Some(None) => return Ok(Outcome::Failed),
            None => None,
        },
    };
    Ok(reply.map_or(Outcome::Delegate, Outcome::Answer))
}

/// `/^\/api\/auth\/orgs\/[^/]+\/members$/`. `Some(None)`: the id cannot be decoded.
fn members_of(path: &str) -> Option<Option<String>> {
    let id = path.strip_prefix("/api/auth/orgs/")?.strip_suffix("/members")?;
    (!id.is_empty() && !id.contains('/')).then(|| js::decode_uri_component(id))
}

fn session(db: &Connection, req: &Request) -> Result<Reply> {
    let installation = crate::install::name();
    // Run under a code block of a reply (CHAT-RUN-01): not on Windows.
    let shell = !cfg!(windows);
    if req.loopback {
        return Ok(Reply::json(200, json!({
            "paired": true, "as": "loopback", "name": "Questo computer", "role": "owner",
            "installationName": installation, "commandShell": shell,
        })));
    }
    let nobody = || Reply::json(200, json!({ "paired": false, "as": null, "name": null, "installationName": installation }));
    let Some(token) = topics_gate::read_session_cookie(req.cookie) else { return Ok(nobody()) };
    let Some(device) = db::first(db, "SELECT id, name, revoked_at FROM devices WHERE token_hash = ?", [db::hash_token(token)])? else {
        return Ok(nobody());
    };
    if !device[2].is_null() {
        return Ok(Reply::json(200, json!({
            "paired": false, "as": null, "name": null, "code": "device_revoked", "installationName": installation,
        })));
    }
    let id = text(&device[0]);
    let has = |table: &str| db::exists(db, &format!("SELECT 1 FROM {table} WHERE device_id = ?"), [id]).unwrap_or(false);
    let (role, person) = if has("screen_devices") {
        ("screen", None)
    } else {
        let p = db::resolve_principals(db, id)?;
        let role = if has("node_devices") { "node" } else if p.confined { "guest" } else { "owner" };
        (role, p.person_id)
    };
    Ok(Reply::json(200, json!({
        "paired": true, "as": "device", "name": text(&device[1]), "deviceId": id, "role": role,
        "installationName": installation, "commandShell": shell, "personId": person,
    })))
}

/// `subjectRejection` of `recipients.ts`, as a yes or no.
fn can_receive(db: &Connection, kind: &str, id: &str) -> Result<bool> {
    Ok(match kind {
        "device" => db::exists(db, "SELECT id FROM devices WHERE id = ? AND revoked_at IS NULL", [id])? && db::resolve_principals(db, id)?.confined,
        "person" => {
            let check = || -> Result<bool> {
                let Some(p) = db::first(db, "SELECT revoked_at FROM people WHERE id = ?", [id])? else { return Ok(false) };
                if !p[0].is_null() || db::exists(db, "SELECT 1 FROM installation_owners WHERE person_id = ?", [id])? {
                    return Ok(false);
                }
                let row = db::first(
                    db,
                    "SELECT COUNT(*), SUM(CASE WHEN revoked_at IS NULL AND local_blocked_at IS NULL THEN 1 ELSE 0 END)
                       FROM org_members WHERE person_id = ?",
                    [id],
                )?;
                Ok(!row.is_some_and(|r| number(&r[0]) > 0.0 && number(&r[1]) == 0.0))
            };
            check().unwrap_or(false)
        }
        _ => db::first(db, "SELECT revoked_at FROM orgs WHERE id = ?", [id]).ok().flatten().is_some_and(|o| o[0].is_null()),
    })
}

fn subjects(db: &Connection) -> Result<Reply> {
    let mut subjects: Vec<Value> = Vec::new();
    let with_person: Vec<String> = db::all(db, "SELECT id FROM devices WHERE person_id IS NOT NULL", [])
        .map(|rows| rows.iter().map(|r| text(&r[0]).to_string()).collect())
        .unwrap_or_default();
    for d in db::all(db, "SELECT id, name FROM devices ORDER BY revoked_at IS NOT NULL, last_seen_at DESC, created_at DESC", [])? {
        let id = text(&d[0]);
        if !can_receive(db, "device", id)? || with_person.iter().any(|p| p == id) {
            continue;
        }
        subjects.push(json!({ "subjectType": "device", "subjectId": id, "name": d[1], "devices": 1 }));
    }
    // A schema without people keeps the guest devices alone.
    let mut people_and_orgs = || -> Result<()> {
        let people = db::all(
            db,
            "SELECT p.id, p.display_name, (SELECT COUNT(*) FROM devices d WHERE d.person_id = p.id AND d.revoked_at IS NULL)
               FROM people p ORDER BY p.display_name",
            [],
        )?;
        for p in people {
            let id = text(&p[0]);
            if can_receive(db, "person", id)? {
                subjects.push(json!({ "subjectType": "person", "subjectId": id, "name": p[1], "devices": p[2] }));
            }
        }
        for o in db::all(db, "SELECT id, name FROM orgs ORDER BY name", [])? {
            let id = text(&o[0]);
            if !can_receive(db, "org", id)? {
                continue;
            }
            // An organisation of one is not named.
            let n = db::live_member_count(db, id);
            if n > 1 {
                subjects.push(json!({ "subjectType": "org", "subjectId": id, "name": o[1], "devices": n }));
            }
        }
        Ok(())
    };
    let _ = people_and_orgs();
    Ok(Reply::json(200, json!({ "subjects": subjects })))
}

fn me(db: &Connection) -> Reply {
    let read = || -> Result<Value> {
        let io = db::first(
            db,
            "SELECT p.id, p.display_name, p.email FROM installation_owners io JOIN people p ON p.id = io.person_id
              ORDER BY io.is_default DESC LIMIT 1",
            [],
        )?;
        let org = match db::installation_org_id(db) {
            Some(id) => db::first(db, "SELECT id, name, logo_url FROM orgs WHERE id = ?", [id])?,
            None => None,
        };
        Ok(json!({
            "person": io.map(|p| json!({ "id": p[0], "name": p[1], "email": p[2] })),
            "org": org.map(|o| json!({ "id": o[0], "name": o[1], "logo_url": o[2], "members": db::live_member_count(db, text(&o[0])) })),
        }))
    };
    Reply::json(200, read().unwrap_or_else(|_| json!({ "person": null, "org": null })))
}

fn orgs(db: &Connection, req: &Request) -> Reply {
    let io = db::acting_person_id(db, req.device_id);
    let read = || -> Result<Vec<Value>> {
        let rows = db::all(db, "SELECT id, name, logo_url, created_at FROM orgs WHERE revoked_at IS NULL ORDER BY created_at", [])?;
        let installation = db::installation_org_id(db);
        Ok(rows
            .iter()
            .map(|o| {
                let id = text(&o[0]);
                json!({
                    "id": o[0], "name": o[1], "logo_url": o[2],
                    "members": db::live_member_count(db, id),
                    "role": db::org_role(db, id, io.as_deref()),
                    "installation": installation.as_deref() == Some(id),
                })
            })
            .collect())
    };
    Reply::json(200, json!({ "orgs": read().unwrap_or_default() }))
}

fn members(db: &Connection, req: &Request, org_id: &str) -> Result<Option<Reply>> {
    let acting = db::acting_person_id(db, req.device_id);
    match db::org_alive(db, org_id) {
        None => return Ok(Some(Reply::json(200, json!({ "members": [] })))),
        Some(false) => return Ok(Some(Reply::json(404, json!({ "error": "unknown_org" })))),
        Some(true) => {}
    }
    let rows = db::all(
        db,
        "SELECT p.id, p.display_name, p.email, m.role, m.joined_at, m.revoked_at, m.local_blocked_at,
                (SELECT COUNT(*) FROM devices d WHERE d.person_id = p.id AND d.revoked_at IS NULL),
                (SELECT MAX(d.last_seen_at) FROM devices d WHERE d.person_id = p.id AND d.revoked_at IS NULL),
                (p.id IN (SELECT person_id FROM installation_owners))
           FROM org_members m JOIN people p ON p.id = m.person_id
          WHERE m.org_id = ? AND p.revoked_at IS NULL
          ORDER BY 10 DESC, p.display_name",
        [org_id],
    );
    let members: Vec<Value> = rows
        .unwrap_or_default()
        .iter()
        .map(|r| {
            let id = text(&r[0]);
            // Presence is a profile switch, and it holds here too.
            let visible = acting.as_deref() == Some(id) || db::privacy(db, id).show_presence;
            json!({
                "id": r[0], "name": r[1], "email": r[2], "role": r[3],
                "devices": r[7], "owner": number(&r[9]) != 0.0,
                "lastSeenAt": if visible { r[8].clone() } else { Value::Null },
                "revoked": !r[5].is_null(),
                "blocked": !r[6].is_null(),
            })
        })
        .collect();
    Ok(Some(Reply::json(200, json!({ "members": members }))))
}

fn is_resource_type(t: &str) -> bool {
    matches!(t, "task" | "topic" | "project")
}

fn unknown_resource_type() -> Reply {
    Reply::json(400, json!({ "error": "unknown_resource_type" }))
}

fn share_links(db: &Connection, env: &Env, req: &Request) -> Option<Reply> {
    let kind = js::param(req.query, "resourceType").unwrap_or_else(|| "task".into());
    let id = js::param(req.query, "resourceId").unwrap_or_default();
    if !is_resource_type(&kind) {
        return Some(unknown_resource_type());
    }
    let rows = db::all(
        db,
        "SELECT ref, created_at, expires_at, revoked_at, opened_count, last_opened_at
           FROM share_links WHERE resource_type = ? AND resource_id = ? ORDER BY created_at DESC",
        [&kind, &id],
    )
    .unwrap_or_default();
    let links: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "ref": r[0], "createdAt": r[1], "expiresAt": r[2], "revokedAt": r[3],
                "openedCount": r[4], "lastOpenedAt": r[5],
                "scaduto": number(&r[2]) <= env.now_ms as f64,
            })
        })
        .collect();
    Some(Reply::json(200, json!({ "links": links })))
}

// ── Who reaches a resource (`grants-query.ts`).

struct Grant {
    kind: String,
    subject: String,
    level: &'static str,
    granted_at: Value,
    via: Option<(&'static str, String)>,
}

fn rank(level: &str) -> u8 {
    match level {
        "comment" => 1,
        "edit" => 2,
        _ => 0,
    }
}

fn subjects_of(db: &Connection, kind: &str, id: &str) -> Result<Vec<Grant>> {
    let ids = if kind == "project" { db::project_identity(db, id).1 } else { vec![id.to_string()] };
    let sql = format!(
        "SELECT subject_type, subject_id, level, granted_at FROM grants
          WHERE resource_type = ? AND resource_id IN ({}) ORDER BY granted_at ASC",
        db::placeholders(ids.len())
    );
    let rows = db::all(db, &sql, params_from_iter(std::iter::once(kind.to_string()).chain(ids)))?;
    let grants = rows.iter().map(|r| Grant {
        kind: text(&r[0]).to_string(),
        subject: text(&r[1]).to_string(),
        level: ["deny", "comment", "edit"].into_iter().find(|l| r[2].as_str() == Some(l)).unwrap_or("read"),
        granted_at: js::number(number(&r[3])),
        via: None,
    });
    if kind != "project" {
        return Ok(grants.collect());
    }
    // One row per subject, at its effective level: a `deny` beats the rest.
    let mut grouped: Vec<Vec<Grant>> = Vec::new();
    for grant in grants {
        match grouped.iter_mut().find(|g| g[0].kind == grant.kind && g[0].subject == grant.subject) {
            Some(group) => group.push(grant),
            None => grouped.push(vec![grant]),
        }
    }
    Ok(grouped
        .into_iter()
        .map(|mut group| {
            let level = if group.iter().any(|g| g.level == "deny") {
                "deny"
            } else {
                group.iter().map(|g| g.level).max_by_key(|l| rank(l)).unwrap_or("read")
            };
            let at = group.iter().position(|g| g.level == level).unwrap_or(0);
            Grant { level, ..group.swap_remove(at) }
        })
        .collect())
}

/// A card shared through its project has no row of its own.
fn subjects_via_container(db: &Connection, kind: &str, id: &str) -> Result<Vec<Grant>> {
    if kind != "task" {
        return Ok(Vec::new());
    }
    let project = db::first(db, "SELECT project_id FROM tasks WHERE id = ?", [id]).ok().flatten();
    let Some(project) = project.as_ref().map(|r| text(&r[0])).filter(|p| !p.is_empty()) else { return Ok(Vec::new()) };
    let (board, _) = db::project_identity(db, project);
    Ok(subjects_of(db, "project", &board)?
        .into_iter()
        .filter(|g| g.level != "deny")
        .map(|g| Grant { level: "read", via: Some(("project", board.clone())), ..g })
        .collect())
}

fn shares(db: &Connection, req: &Request) -> Result<Option<Reply>> {
    let kind = js::param(req.query, "resourceType").unwrap_or_else(|| "task".into());
    if !is_resource_type(&kind) {
        return Ok(Some(unknown_resource_type()));
    }
    let asked = js::param(req.query, "resourceId").or_else(|| js::param(req.query, "taskId")).unwrap_or_default();
    let resource = if kind == "project" { db::project_identity(db, &asked).0 } else { asked };
    let direct = subjects_of(db, &kind, &resource)?;
    let said: Vec<(String, String)> = direct.iter().map(|g| (g.kind.clone(), g.subject.clone())).collect();
    let mut rows: Vec<Grant> = direct.into_iter().filter(|g| g.level != "deny").collect();
    rows.extend(subjects_via_container(db, &kind, &resource)?.into_iter().filter(|g| !said.iter().any(|(k, s)| *k == g.kind && *s == g.subject)));

    let mut devices = std::collections::HashMap::new();
    for d in db::all(db, "SELECT id, name FROM devices WHERE revoked_at IS NULL", [])? {
        devices.insert(text(&d[0]).to_string(), d[1].clone());
    }
    let mut names = std::collections::HashMap::new();
    let mut read_names = || -> Result<()> {
        for p in db::all(db, "SELECT id, display_name FROM people", [])? {
            names.insert(format!("person:{}", text(&p[0])), p[1].clone());
        }
        for o in db::all(db, "SELECT id, name FROM orgs", [])? {
            names.insert(format!("org:{}", text(&o[0])), o[1].clone());
        }
        Ok(())
    };
    let _ = read_names();

    let shares: Vec<Value> = rows
        .into_iter()
        // A revoked device keeps its row and has no effect.
        .filter(|g| g.kind != "device" || devices.contains_key(&g.subject))
        .map(|g| {
            let name = if g.kind == "device" { devices.get(&g.subject) } else { names.get(&format!("{}:{}", g.kind, g.subject)) };
            let mut share = Map::new();
            share.insert("subjectType".into(), g.kind.clone().into());
            share.insert("subjectId".into(), g.subject.clone().into());
            if g.kind == "device" {
                share.insert("deviceId".into(), g.subject.clone().into());
            }
            share.insert("name".into(), name.filter(|n| !n.is_null()).cloned().unwrap_or_else(|| g.subject.clone().into()));
            share.insert("sharedAt".into(), g.granted_at);
            share.insert("level".into(), g.level.into());
            if let Some((via, id)) = g.via {
                share.insert("viaType".into(), via.into());
                share.insert("viaId".into(), id.into());
            }
            Value::Object(share)
        })
        .collect();
    Ok(Some(Reply::json(200, json!({ "shares": shares }))))
}

// ── The remote account (`account.ts`): its state, read from the database.

/// `leggiAccountUrl`: only an `http` or `https` address configures the service.
fn account_configured(raw: Option<&str>) -> bool {
    let raw = raw.map(str::trim).unwrap_or("");
    url::Url::parse(raw).is_ok_and(|u| matches!(u.scheme(), "http" | "https"))
}

fn account(db: &Connection, env: &Env, req: &Request) -> Reply {
    let configured = account_configured(env.account_url.as_deref());
    let person = db::acting_person_id(db, req.device_id);
    let empty = json!({
        "configured": configured, "linked": false, "accountId": null, "email": null,
        "personId": person, "personName": null, "linkedAt": null,
    });
    let Some(person) = person.as_deref() else { return Reply::json(200, empty) };
    let row = db::first(db, "SELECT id, display_name, email, remote_id, synced_at FROM people WHERE id = ? AND revoked_at IS NULL", [person]);
    let Ok(Some(r)) = row else { return Reply::json(200, empty) };
    let linked = !text(&r[3]).is_empty();
    Reply::json(200, json!({
        "configured": configured, "linked": linked, "accountId": r[3], "email": r[2],
        "personId": r[0], "personName": r[1], "linkedAt": if linked { r[4].clone() } else { Value::Null },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_account_service_needs_a_web_address() {
        assert!(account_configured(Some(" https://accounts.example.com/ ")));
        assert!(!account_configured(Some("ftp://example.com")));
        assert!(!account_configured(Some("")) && !account_configured(None));
    }
}
