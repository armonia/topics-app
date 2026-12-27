//! Who a paired device is and what it was granted: `server/lib/principals.ts`
//! and the task reads of `server/lib/grants-query.ts`. No crate exposes them.
//! Every branch falls towards less power.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, params_from_iter, types::ValueRef, Connection, OptionalExtension};
use topics_server_shared::ports::BoardIds;
use topics_server_shared::server::project_identity::{CanonicalProjectIdentity, ProjectIdentityResolver};

pub(super) struct Boards;

impl BoardIds for Boards {
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_tasks::pure::board_base::project_id_for_path(path)
    }
}

#[derive(Clone, Debug)]
pub(super) struct Principal {
    pub kind: String,
    pub id: String,
}

/// The `[{kind, id}]` the routes hand back.
pub(super) fn principals_of(value: &Value) -> Vec<Principal> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| {
            let kind = p["kind"].as_str()?;
            let id = p["id"].as_str().filter(|id| !id.is_empty())?;
            Some(Principal { kind: kind.to_string(), id: id.to_string() })
        })
        .collect()
}

/// `resolvePrincipals`: `{list, personId}`.
pub(super) fn resolve_principals(db: &Connection, device_id: &str) -> rusqlite::Result<Value> {
    let device = json!({ "kind": "device", "id": device_id });
    let device_only = json!({ "list": [device], "personId": null });
    let row = db
        .query_row(
            "SELECT d.person_id, p.revoked_at, d.revoked_at FROM devices d LEFT JOIN people p ON p.id = d.person_id WHERE d.id = ?",
            [device_id],
            |r| {
                let person: Option<String> = r.get(0)?;
                Ok((person, matches!(r.get_ref(1)?, ValueRef::Null), matches!(r.get_ref(2)?, ValueRef::Null)))
            },
        )
        .optional();
    // An older schema degrades to "the device is the subject", as Bun does.
    let Ok(Some((Some(person), person_alive, device_alive))) = row else { return Ok(device_only) };
    if person.is_empty() || !person_alive || !device_alive {
        return Ok(device_only);
    }
    let mut list = vec![device, json!({ "kind": "person", "id": person })];
    let mut statement = db.prepare(
        "SELECT om.org_id FROM org_members om JOIN orgs o ON o.id = om.org_id
          WHERE om.person_id = ? AND om.revoked_at IS NULL AND om.local_blocked_at IS NULL AND o.revoked_at IS NULL",
    )?;
    for org in statement.query_map([&person], |r| r.get::<_, String>(0))? {
        list.push(json!({ "kind": "org", "id": org? }));
    }
    Ok(json!({ "list": list, "personId": person }))
}

/// `deny` beats every level; an unknown level reads as `read`.
fn rank(level: &str) -> u8 {
    match level {
        "comment" => 1,
        "edit" => 2,
        _ => 0,
    }
}

/// `meetsLevel`. A value that is no level meets nothing.
pub(super) fn meets_level(level: &str, needed: &str) -> bool {
    matches!(level, "read" | "comment" | "edit") && matches!(needed, "read" | "comment" | "edit") && rank(level) >= rank(needed)
}

fn effective(levels: &[String]) -> Option<&'static str> {
    if levels.is_empty() {
        return None;
    }
    if levels.iter().any(|l| l == "deny") {
        return Some("deny");
    }
    Some(match levels.iter().map(|l| rank(l)).max() {
        Some(2) => "edit",
        Some(1) => "comment",
        _ => "read",
    })
}

/// The OR-of-equalities over the principals; `None` when there is none.
fn matching(principals: &[Principal]) -> Option<(String, Vec<String>)> {
    let sql: Vec<&str> = principals.iter().map(|_| "(subject_type = ? AND subject_id = ?)").collect();
    if sql.is_empty() {
        return None;
    }
    Some((sql.join(" OR "), principals.iter().flat_map(|p| [p.kind.clone(), p.id.clone()]).collect()))
}

fn levels_on(db: &Connection, principals: &[Principal], resource: &str, ids: &[String]) -> rusqlite::Result<Vec<String>> {
    let Some((subjects, args)) = matching(principals) else { return Ok(Vec::new()) };
    let marks = vec!["?"; ids.len()].join(",");
    let mut statement = db.prepare(&format!("SELECT level FROM grants WHERE resource_type = ? AND resource_id IN ({marks}) AND ({subjects})"))?;
    let bound = std::iter::once(resource.to_string()).chain(ids.iter().cloned()).chain(args);
    let found = statement.query_map(params_from_iter(bound), |r| Ok(r.get::<_, Option<String>>(0)?.unwrap_or_default()))?.collect();
    found
}

/// `levelFor(db, principals, "task", id)`: a container conveys `read` at most.
pub(super) fn level_for_task(db: &Connection, principals: &[Principal], task_id: &str) -> rusqlite::Result<Option<&'static str>> {
    let direct = levels_on(db, principals, "task", &[task_id.to_string()])?;
    if !direct.is_empty() {
        return Ok(effective(&direct));
    }
    let project = db.query_row("SELECT project_id FROM tasks WHERE id = ?", [task_id], |r| r.get::<_, Option<String>>(0)).optional();
    let Ok(Some(Some(project))) = project else { return Ok(None) };
    if project.is_empty() {
        return Ok(None);
    }
    let identity = ProjectIdentityResolver::new(db, &Boards).resolve(&project);
    let inherited = effective(&levels_on(db, principals, "project", &identity.aliases)?);
    Ok(inherited.map(|level| if level == "deny" { "deny" } else { "read" }))
}

/// `hasGrant`: may these principals read this card or this chat?
pub(super) fn has_grant(db: &Connection, principals: &[Principal], resource: &str, id: &str) -> rusqlite::Result<bool> {
    let level = match resource {
        "task" => level_for_task(db, principals, id)?,
        _ => effective(&levels_on(db, principals, resource, &[id.to_string()])?),
    };
    Ok(level.is_some_and(|level| level != "deny"))
}

/// `(resource_id, level)` of one type of resource.
fn rows_of(db: &Connection, principals: &[Principal], resource: &str) -> rusqlite::Result<Vec<(String, String)>> {
    let Some((subjects, args)) = matching(principals) else { return Ok(Vec::new()) };
    let mut statement = db.prepare(&format!("SELECT resource_id, level FROM grants WHERE resource_type = ? AND ({subjects})"))?;
    let bound = std::iter::once(resource.to_string()).chain(args);
    let found = statement.query_map(params_from_iter(bound), |r| Ok((r.get(0)?, r.get::<_, Option<String>>(1)?.unwrap_or_default())))?.collect();
    found
}

fn unique(ids: impl Iterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    ids.filter(|id| seen.insert(id.clone())).collect()
}

/// `readableTaskIds`: the granted cards plus those of a granted project, minus the denied ones.
pub(super) fn readable_task_ids(db: &Connection, principals: &[Principal]) -> rusqlite::Result<Vec<String>> {
    let tasks = rows_of(db, principals, "task")?;
    let denied: HashSet<&String> = tasks.iter().filter(|(_, l)| l == "deny").map(|(id, _)| id).collect();
    let mut out = unique(tasks.iter().filter(|(id, l)| l != "deny" && !denied.contains(id)).map(|(id, _)| id.clone()));

    let mut resolver = ProjectIdentityResolver::new(db, &Boards);
    let mut boards: HashMap<String, CanonicalProjectIdentity> = HashMap::new();
    let mut order = Vec::new();
    for (id, _) in rows_of(db, principals, "project")? {
        let identity = resolver.resolve(&id);
        if !boards.contains_key(&identity.board_id) {
            order.push(identity.board_id.clone());
            boards.insert(identity.board_id.clone(), identity);
        }
    }
    let mut projects = Vec::new();
    for board in order {
        let Some(identity) = boards.get(&board) else { continue };
        if effective(&levels_on(db, principals, "project", &identity.aliases)?).is_some_and(|l| l != "deny") {
            projects.push(board);
        }
    }
    if projects.is_empty() {
        return Ok(out);
    }
    let inside = || -> rusqlite::Result<Vec<String>> {
        let marks = vec!["?"; projects.len()].join(",");
        let mut statement = db.prepare(&format!("SELECT id FROM tasks WHERE project_id IN ({marks})"))?;
        let found = statement.query_map(params_from_iter(projects.iter()), |r| r.get(0))?.collect();
        found
    };
    // A schema without `tasks`: the direct grants are the answer.
    let Ok(inside) = inside() else { return Ok(out) };
    let mut seen: HashSet<String> = out.iter().cloned().collect();
    for id in inside {
        if !denied.contains(&id) && seen.insert(id.clone()) {
            out.push(id);
        }
    }
    Ok(out)
}
