//! The `projects` and `worktrees` rows as the two stores of Bun shape them.

use rusqlite::types::ValueRef;
use rusqlite::{Connection, Row};
use serde_json::{Map, Value};
use topics_server_shared::services::permission_policy::is_permission_policy;

use crate::js;

fn column(row: &Row<'_>, name: &str) -> rusqlite::Result<Value> {
    Ok(js::value(row.get_ref(name)?))
}

/// A column a database from before its migration may not have (`row.x ?? null`).
fn optional(row: &Row<'_>, name: &str) -> Value {
    column(row, name).unwrap_or(Value::Null)
}

fn flag(row: &Row<'_>, name: &str) -> bool {
    matches!(row.get_ref(name), Ok(ValueRef::Integer(1)))
}

fn text_is(row: &Row<'_>, name: &str, wanted: &str) -> bool {
    matches!(row.get_ref(name), Ok(ValueRef::Text(t)) if t == wanted.as_bytes())
}

/// `rowToProject` (`services/project-store.ts`), same key order.
pub fn project(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut out = Map::new();
    for (key, name) in [("id", "id"), ("name", "name"), ("slug", "slug"), ("path", "path")] {
        out.insert(key.into(), column(row, name)?);
    }
    out.insert("color".into(), optional(row, "color"));
    out.insert("icon".into(), optional(row, "icon"));
    out.insert("archived".into(), flag(row, "archived").into());
    out.insert("orgId".into(), optional(row, "org_id"));
    out.insert("ownerPersonId".into(), optional(row, "owner_person_id"));
    out.insert("incognito".into(), flag(row, "incognito").into());
    out.insert("listed".into(), flag(row, "listed").into());
    out.insert("parentId".into(), optional(row, "parent_id"));
    out.insert("mergeMode".into(), if text_is(row, "merge_mode", "separa") { "separa" } else { "accorpa" }.into());
    let publish = ["publish-script", "none"].into_iter().find(|m| text_is(row, "publish_mode", m)).unwrap_or("github");
    out.insert("publishMode".into(), publish.into());
    // Filled by [`projects`]; here so that the key keeps its place.
    out.insert("channelChats".into(), Value::Array(Vec::new()));
    let policy = Some(optional(row, "permission_policy")).filter(|p| p.as_str().is_some_and(is_permission_policy));
    out.insert("permissionPolicy".into(), policy.unwrap_or(Value::Null));
    out.insert("permissionRules".into(), optional(row, "permission_rules"));
    out.insert("createdAt".into(), column(row, "created_at")?);
    out.insert("updatedAt".into(), column(row, "updated_at")?);
    Ok(Value::Object(out))
}

/// `rowToWorktree` (`services/worktree-store.ts`), same key order.
pub fn worktree(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut out = Map::new();
    out.insert("id".into(), column(row, "id")?);
    out.insert("projectId".into(), column(row, "project_id")?);
    out.insert("name".into(), column(row, "name")?);
    out.insert("branchName".into(), optional(row, "branch_name"));
    out.insert("baseRef".into(), optional(row, "base_ref"));
    out.insert("mode".into(), column(row, "mode")?);
    out.insert("absPath".into(), column(row, "abs_path")?);
    let archived = optional(row, "archived_checkout_ref");
    if js::truthy(&archived) {
        out.insert("archivedCheckoutRef".into(), archived);
    }
    out.insert("isPushed".into(), flag(row, "is_pushed").into());
    out.insert("branchRenamed".into(), flag(row, "branch_renamed").into());
    out.insert("status".into(), column(row, "status")?);
    out.insert("errorMessage".into(), optional(row, "error_message"));
    out.insert("createdAt".into(), column(row, "created_at")?);
    out.insert("updatedAt".into(), column(row, "updated_at")?);
    let source = optional(row, "source");
    out.insert("source".into(), if source.is_null() { "topics".into() } else { source });
    out.insert("sessionRef".into(), optional(row, "session_ref"));
    Ok(Value::Object(out))
}

pub fn query(
    db: &Connection,
    sql: &str,
    params: &[&dyn rusqlite::ToSql],
    map: fn(&Row<'_>) -> rusqlite::Result<Value>,
) -> rusqlite::Result<Vec<Value>> {
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map(params, map)?.collect();
    rows
}

/// The `projects` rows of a query, each with its channels.
pub fn projects(db: &Connection, sql: &str, params: &[&dyn rusqlite::ToSql]) -> rusqlite::Result<Vec<Value>> {
    let mut found = query(db, sql, params, project)?;
    if found.is_empty() {
        return Ok(found);
    }
    let mut statement = db.prepare("SELECT project_id, chat FROM project_channels ORDER BY created_at, rowid")?;
    let links = statement
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for project in &mut found {
        let id = project["id"].clone();
        let chats = links.iter().filter(|(owner, _)| id == owner.as_str()).map(|(_, chat)| Value::from(chat.as_str())).collect();
        project["channelChats"] = Value::Array(chats);
    }
    Ok(found)
}
