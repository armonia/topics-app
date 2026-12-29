//! The comments of a version (project + title): `server/services/plan-version-comments.ts`
//! and the two rules of `plan.ts` that keep them with their version.

use serde_json::{json, Value};
use topics_server_core::rusqlite::{params, Connection};

use super::big_cards::title_key;
use super::js;
use super::plan::rows;
use super::plan_store::{invalid, new_id, now, PlanError};

const MAX_MEDIA: usize = 8;

/// Is there a version with this title: a milestone not dropped, or a card with no area.
fn version_exists(db: &Connection, project_id: &str, key: &str) -> Result<bool, PlanError> {
    let mut query = db.prepare(
        "SELECT m.title FROM plan_milestones m JOIN plan_areas a ON a.id = m.area_id
          WHERE a.project_id = ? AND m.status != 'dropped'
         UNION ALL SELECT title FROM plan_loose_cards WHERE project_id = ?",
    )?;
    let titles = query.query_map([project_id, project_id], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    Ok(titles.iter().any(|t| title_key(t) == key))
}

/// The comments follow their version once nothing holds its old title: to the
/// new title of a rename, or away with a deleted version.
pub(super) fn settle_version_comments(db: &Connection, project_id: &str, title: &str, new_title: Option<&str>) -> Result<(), PlanError> {
    let key = title_key(title);
    if version_exists(db, project_id, &key)? {
        return Ok(());
    }
    match new_title {
        None => db.execute("DELETE FROM plan_version_comments WHERE project_id = ? AND title_key = ?", [project_id, &key])?,
        Some(new) => db.execute("UPDATE plan_version_comments SET title_key = ? WHERE project_id = ? AND title_key = ?", [&title_key(new), project_id, &key])?,
    };
    Ok(())
}

/// Runs a write that may take these cards out of a version with no area, then
/// settles the comments of the versions nothing holds any more.
pub(super) fn leaving_loose_versions(db: &Connection, task_id: &str, write: impl FnOnce() -> Result<(), PlanError>) -> Result<(), PlanError> {
    let mut query = db.prepare("SELECT project_id, title FROM plan_loose_cards WHERE task_id = ?")?;
    let left = query.query_map([task_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<Result<Vec<_>, _>>()?;
    write()?;
    for (project, title) in &left {
        settle_version_comments(db, project, title, None)?;
    }
    Ok(())
}

/// The filter of a card's attachments over the `media` of a comment's body.
/// The caller applies it before the write: asking about a path may read the disk.
pub fn keep_allowed_media(body: &mut Value, allowed: impl Fn(&str) -> bool) {
    if let Some(list) = body.get_mut("media").and_then(Value::as_array_mut) {
        list.retain(|path| path.as_str().is_some_and(&allowed));
    }
}

/// The project and title of the milestones of an area (`a.id`) or of one of them (`m.id`).
pub(super) fn versions_of(db: &Connection, column: &str, id: &str) -> Result<Vec<(String, String)>, PlanError> {
    let mut query = db.prepare(&format!("SELECT a.project_id, m.title FROM plan_milestones m JOIN plan_areas a ON a.id = m.area_id WHERE {column} = ?"))?;
    let found = query.query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
    Ok(found)
}

/// Project, title key and title of an existing version.
fn version_of(db: &Connection, project_id: Option<&str>, title: Option<&str>) -> Result<(String, String, String), PlanError> {
    let (Some(project_id), Some(title)) = (project_id.filter(|p| !p.is_empty()), title.map(js::trim).filter(|t| !t.is_empty())) else {
        return invalid("projectId and title are required");
    };
    let key = title_key(title);
    if !version_exists(db, project_id, &key)? {
        return Err(PlanError::NotFound("version not found".into()));
    }
    Ok((project_id.to_string(), key, title.to_string()))
}

fn shown(row: &serde_json::Map<String, Value>) -> Value {
    let media = row["media"].as_str().and_then(|m| serde_json::from_str::<Value>(m).ok()).unwrap_or_else(|| json!([]));
    json!({
        "id": row["id"], "projectId": row["project_id"], "author": row["author"], "content": row["content"],
        "media": media, "createdAt": row["created_at"],
    })
}

pub(super) fn list_version_comments(db: &Connection, project_id: Option<&str>, title: Option<&str>) -> Result<Value, PlanError> {
    let (project, key, _) = version_of(db, project_id, title)?;
    let found = rows(db, "SELECT * FROM plan_version_comments WHERE project_id = ? AND title_key = ? ORDER BY created_at, rowid", [&project, &key])?;
    Ok(json!({ "comments": found.iter().map(shown).collect::<Vec<_>>() }))
}

/// `author` is the signer the server read off the request, never a field of the body.
pub(super) fn add_version_comment(db: &Connection, author: &str, input: &Value) -> Result<Value, PlanError> {
    let (project, key, _) = version_of(db, input.get("projectId").and_then(Value::as_str), input.get("title").and_then(Value::as_str))?;
    let content = input.get("content").and_then(Value::as_str).map(js::trim).unwrap_or("");
    // Absolute paths only (the /api/upload contract), as on a card.
    let media: Vec<&str> = input
        .get("media")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(Value::as_str).filter(|p| p.starts_with('/') || (cfg!(windows) && std::path::Path::new(p).has_root())).take(MAX_MEDIA).collect())
        .unwrap_or_default();
    if content.is_empty() && media.is_empty() {
        return invalid("content is required");
    }
    let id = new_id(db)?;
    let stored = (!media.is_empty()).then(|| json!(media).to_string());
    db.execute(
        "INSERT INTO plan_version_comments (id, project_id, title_key, author, content, media, created_at) VALUES (?,?,?,?,?,?,?)",
        params![id, project, key, author, if content.is_empty() { "(allegato)" } else { content }, stored, now()],
    )?;
    let found = rows(db, "SELECT * FROM plan_version_comments WHERE id = ?", [&id])?;
    Ok(found.first().map(shown).unwrap_or(Value::Null))
}
