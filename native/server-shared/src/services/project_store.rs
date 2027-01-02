//! `server/services/project-store.ts`: the `projects` table. Also written by
//! Bun's `session-defaults.ts` and `project-family-backfill.ts`.

use std::collections::HashMap;

use serde_json::{Map, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::{self, named_params, params, Connection, Params};

use crate::ports::BoardIds;
use crate::services::permission_policy;
use crate::shared::project_family::{refuse_parent, FamilyRow, MergeMode};

#[derive(Debug)]
pub enum ProjectStoreError {
    /// The slug is taken.
    SlugConflict(String),
    /// The project still has this many worktrees.
    ProjectInUse(i64),
    /// One of `refuse_parent`'s codes.
    ParentRefused(&'static str),
    RowMissing,
    Sqlite(rusqlite::Error),
}

impl std::fmt::Display for ProjectStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SlugConflict(slug) => write!(f, "Project slug already in use: {slug}"),
            Self::ProjectInUse(n) => write!(f, "Project has {n} worktree(s). Delete them first."),
            Self::ParentRefused(reason) => write!(f, "Project family change refused: {reason}"),
            Self::RowMissing => f.write_str("Project insert succeeded but row missing"),
            Self::Sqlite(error) => f.write_str(&sql_message(error)),
        }
    }
}

impl std::error::Error for ProjectStoreError {}

impl From<rusqlite::Error> for ProjectStoreError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

/// The message `bun:sqlite` gives for the same failure.
pub(crate) fn sql_message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message.clone(),
        rusqlite::Error::SqlInputError { msg, .. } => msg.clone(),
        other => other.to_string(),
    }
}

/// The rows of a query as `bun:sqlite` hands them over: an object per row.
pub(crate) fn rows(db: &Connection, sql: &str, params: impl Params) -> rusqlite::Result<Vec<Map<String, Value>>> {
    let mut out = Vec::new();
    each_row(db, sql, params, |row| out.push(row))?;
    Ok(out)
}

/// [`rows`] one at a time, for a table that is read whole and mostly dropped.
pub(crate) fn each_row(db: &Connection, sql: &str, params: impl Params, mut each: impl FnMut(Map<String, Value>)) -> rusqlite::Result<()> {
    use rusqlite::types::ValueRef;
    let mut statement = db.prepare(sql)?;
    let names: Vec<String> = statement.column_names().into_iter().map(String::from).collect();
    let mut cursor = statement.query(params)?;
    while let Some(row) = cursor.next()? {
        let mut object = Map::new();
        for (i, name) in names.iter().enumerate() {
            let value = match row.get_ref(i)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => n.into(),
                ValueRef::Real(n) => n.into(),
                ValueRef::Text(t) => String::from_utf8_lossy(t).into_owned().into(),
                // A `Uint8Array` as JSON writes it.
                ValueRef::Blob(b) => Value::Object(b.iter().enumerate().map(|(i, v)| (i.to_string(), (*v).into())).collect()),
            };
            object.insert(name.clone(), value);
        }
        each(object);
    }
    Ok(())
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub path: String,
    pub color: Option<String>,
    pub icon: Option<String>,
    pub archived: bool,
    pub org_id: Option<String>,
    pub owner_person_id: Option<String>,
    pub incognito: bool,
    pub listed: bool,
    pub parent_id: Option<String>,
    pub merge_mode: MergeMode,
    pub publish_mode: String,
    pub channel_chats: Vec<String>,
    pub permission_policy: Option<String>,
    pub permission_rules: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

fn text(row: &Map<String, Value>, key: &str) -> Option<String> {
    row.get(key).filter(|v| !v.is_null()).map(crate::ports::js_text::string)
}

/// `column === 1`.
fn flag(row: &Map<String, Value>, key: &str) -> bool {
    row.get(key).and_then(Value::as_f64) == Some(1.0)
}

fn merge_mode_of(row: &Map<String, Value>) -> MergeMode {
    if text(row, "merge_mode").as_deref() == Some("separa") { MergeMode::Separa } else { MergeMode::Accorpa }
}

/// Every link at once: a list of projects reads them in one query.
fn channels_by_project(db: &Connection) -> rusqlite::Result<HashMap<String, Vec<String>>> {
    let mut statement = db.prepare("SELECT project_id, chat FROM project_channels ORDER BY created_at, rowid")?;
    let mut by_project: HashMap<String, Vec<String>> = HashMap::new();
    let mut cursor = statement.query([])?;
    while let Some(row) = cursor.next()? {
        by_project.entry(row.get(0)?).or_default().push(row.get(1)?);
    }
    Ok(by_project)
}

fn row_to_project(row: &Map<String, Value>, channels: &HashMap<String, Vec<String>>) -> Project {
    let publish = text(row, "publish_mode").filter(|m| m == "publish-script" || m == "none");
    Project {
        id: text(row, "id").unwrap_or_default(),
        name: text(row, "name").unwrap_or_default(),
        slug: text(row, "slug").unwrap_or_default(),
        path: text(row, "path").unwrap_or_default(),
        color: text(row, "color"),
        icon: text(row, "icon"),
        archived: flag(row, "archived"),
        org_id: text(row, "org_id"),
        owner_person_id: text(row, "owner_person_id"),
        incognito: flag(row, "incognito"),
        listed: flag(row, "listed"),
        parent_id: text(row, "parent_id"),
        merge_mode: merge_mode_of(row),
        publish_mode: publish.unwrap_or_else(|| "github".into()),
        channel_chats: text(row, "id").and_then(|id| channels.get(&id).cloned()).unwrap_or_default(),
        permission_policy: text(row, "permission_policy").filter(|p| permission_policy::is_permission_policy(p)),
        permission_rules: text(row, "permission_rules"),
        created_at: text(row, "created_at").unwrap_or_default(),
        updated_at: text(row, "updated_at").unwrap_or_default(),
    }
}

fn one(db: &Connection, column: &str, value: &str) -> Result<Option<Project>, ProjectStoreError> {
    let sql = format!("SELECT * FROM projects WHERE {column} = ?");
    let Some(row) = rows(db, &sql, [value])?.into_iter().next() else { return Ok(None) };
    Ok(Some(row_to_project(&row, &channels_by_project(db)?)))
}

/// Best-effort slug from a name; uniqueness is the caller's to check.
pub fn slugify(name: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    let mut out = String::new();
    let mut dash = false;
    for c in name.to_lowercase().nfkd() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    let mut slug: String = out.trim_matches('-').to_string();
    slug.truncate(64);
    if slug.is_empty() { "project".into() } else { slug }
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewProject {
    pub name: Option<String>,
    pub slug: String,
    pub path: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub org_id: Option<String>,
    #[serde(default)]
    pub owner_person_id: Option<String>,
    /// Created on purpose: a row in the sidebar before anyone opens it (PROJECT-LISTED-01).
    #[serde(default)]
    pub listed: bool,
}

pub fn create(db: &Connection, input: &NewProject) -> Result<Project, ProjectStoreError> {
    let now = js::iso_time(js::now_ms());
    let id = uuid::Uuid::new_v4().to_string();
    let inserted = db
        .prepare(
            "INSERT INTO projects (id, name, slug, path, color, icon, archived, created_at, updated_at, org_id, owner_person_id, listed)
             VALUES ($id, $name, $slug, $path, $color, $icon, 0, $created_at, $updated_at, $org_id, $owner_person_id, $listed)",
        )?
        .execute(named_params! {
            "$id": id, "$name": input.name, "$slug": input.slug, "$path": input.path, "$color": input.color, "$icon": input.icon,
            "$created_at": now, "$updated_at": now, "$org_id": input.org_id, "$owner_person_id": input.owner_person_id,
            "$listed": input.listed,
        });
    if let Err(error) = inserted {
        let message = sql_message(&error);
        if message.contains("UNIQUE") && message.contains("projects.slug") {
            return Err(ProjectStoreError::SlugConflict(input.slug.clone()));
        }
        return Err(error.into());
    }
    one(db, "id", &id)?.ok_or(ProjectStoreError::RowMissing)
}

/// [`create`] for a registration nobody signed: a chat the new project would
/// loosen keeps its policy.
pub fn create_keeping_policies(db: &Connection, input: &NewProject) -> Result<Project, ProjectStoreError> {
    permission_policy::write_keeping_policies(db, || create(db, input))
}

pub fn get(db: &Connection, id: &str) -> Result<Option<Project>, ProjectStoreError> {
    one(db, "id", id)
}

pub fn get_by_slug(db: &Connection, slug: &str) -> Result<Option<Project>, ProjectStoreError> {
    one(db, "slug", slug)
}

pub fn get_by_path(db: &Connection, path: &str) -> Result<Option<Project>, ProjectStoreError> {
    one(db, "path", path)
}

/// `archived`: `Some(true)` the archived ones, `None` and `Some(false)` the live ones.
pub fn list(db: &Connection, archived: Option<bool>) -> Result<Vec<Project>, ProjectStoreError> {
    let flag = i64::from(archived == Some(true));
    let found = rows(db, "SELECT * FROM projects WHERE archived = ? ORDER BY updated_at DESC", [flag])?;
    let channels = channels_by_project(db)?;
    Ok(found.iter().map(|row| row_to_project(row, &channels)).collect())
}

/// Every row as the family logic reads it, archived ones too.
pub fn family_rows(db: &Connection) -> Result<Vec<FamilyRow>, ProjectStoreError> {
    let found = rows(db, "SELECT * FROM projects ORDER BY updated_at DESC", [])?;
    Ok(found
        .iter()
        .map(|row| FamilyRow {
            id: text(row, "id").unwrap_or_default(),
            path: text(row, "path").unwrap_or_default(),
            name: text(row, "name"),
            archived: flag(row, "archived"),
            parent_id: text(row, "parent_id"),
            merge_mode: merge_mode_of(row),
        })
        .collect())
}

/// An absent field keeps the value; `Some(None)` is an explicit `null`.
#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPatch {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "nullable")]
    pub color: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub icon: Option<Option<String>>,
    #[serde(default)]
    pub incognito: Option<bool>,
    #[serde(default)]
    pub publish_mode: Option<String>,
    #[serde(default)]
    pub channel_chats: Option<Vec<String>>,
    /// `Some(None)` follows the app-wide default.
    #[serde(default, deserialize_with = "nullable")]
    pub permission_policy: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub permission_rules: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub org_id: Option<Option<String>>,
}

fn nullable<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<Option<String>>, D::Error> {
    serde::Deserialize::deserialize(deserializer).map(Some)
}

pub fn update(db: &Connection, id: &str, patch: &ProjectPatch) -> Result<Option<Project>, ProjectStoreError> {
    let Some(existing) = rows(db, "SELECT * FROM projects WHERE id = ?", [id])?.into_iter().next() else { return Ok(None) };
    let pick = |field: &Option<Option<String>>, key: &str| field.clone().unwrap_or_else(|| text(&existing, key));
    let incognito = match patch.incognito {
        Some(on) => Some(i64::from(on)),
        None => existing.get("incognito").and_then(Value::as_i64),
    };
    let now = js::iso_time(js::now_ms());
    db.prepare(
        "UPDATE projects SET name = $name, color = $color, icon = $icon, incognito = $incognito, publish_mode = $publish_mode,
                             permission_policy = $permission_policy, permission_rules = $permission_rules,
                             org_id = $org_id, updated_at = $updated_at WHERE id = $id",
    )?
    .execute(named_params! {
        "$id": id,
        "$name": patch.name.clone().or_else(|| text(&existing, "name")),
        "$color": pick(&patch.color, "color"),
        "$icon": pick(&patch.icon, "icon"),
        "$incognito": incognito,
        "$publish_mode": patch.publish_mode.clone().or_else(|| text(&existing, "publish_mode")).unwrap_or_else(|| "github".into()),
        "$permission_policy": pick(&patch.permission_policy, "permission_policy"),
        "$permission_rules": pick(&patch.permission_rules, "permission_rules"),
        "$org_id": pick(&patch.org_id, "org_id"),
        "$updated_at": now,
    })?;
    if let Some(chats) = &patch.channel_chats {
        set_channels(db, id, chats, &now)?;
    }
    one(db, "id", id)
}

/// Makes the channels of a project exactly `chats`: a link already there keeps its date.
pub fn set_channels(db: &Connection, id: &str, chats: &[String], now: &str) -> rusqlite::Result<()> {
    db.execute_batch("SAVEPOINT channels")?;
    let write = || -> rusqlite::Result<()> {
        let wanted = Value::from(chats.to_vec()).to_string();
        db.execute("DELETE FROM project_channels WHERE project_id = ? AND chat NOT IN (SELECT value FROM json_each(?))", params![id, wanted])?;
        for chat in chats {
            db.execute("INSERT OR IGNORE INTO project_channels (project_id, chat, created_at) VALUES (?, ?, ?)", params![id, chat, now])?;
        }
        Ok(())
    };
    let written = write();
    db.execute_batch(if written.is_ok() { "RELEASE channels" } else { "ROLLBACK TO channels; RELEASE channels" })?;
    written
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FamilyChange {
    #[serde(default, deserialize_with = "nullable")]
    pub parent_id: Option<Option<String>>,
    #[serde(default)]
    pub merge_mode: Option<String>,
}

/// Puts a project under a parent, or back to the top, and sets the mode.
pub fn set_family(db: &Connection, ids: &dyn BoardIds, id: &str, change: &FamilyChange) -> Result<Option<Project>, ProjectStoreError> {
    let Some(existing) = rows(db, "SELECT * FROM projects WHERE id = ?", [id])?.into_iter().next() else { return Ok(None) };
    let old_parent = text(&existing, "parent_id");
    let next_parent = change.parent_id.clone().unwrap_or_else(|| old_parent.clone());
    if change.parent_id.is_some() {
        if let Some(refusal) = refuse_parent(ids, &family_rows(db)?, id, next_parent.as_deref()) {
            return Err(ProjectStoreError::ParentRefused(refusal));
        }
    }
    // A detached row marked 'separa' is never re-parented by the boot backfill.
    let next_mode = match (&change.merge_mode, &change.parent_id) {
        (Some(mode), _) => mode.clone(),
        (None, Some(None)) => "separa".into(),
        (None, Some(Some(_))) if old_parent.as_deref().is_none_or(str::is_empty) => "accorpa".into(),
        _ => text(&existing, "merge_mode").filter(|m| MergeMode::parse(m).is_some()).unwrap_or_else(|| "accorpa".into()),
    };
    db.prepare("UPDATE projects SET parent_id = $parent, merge_mode = $mode, updated_at = $now WHERE id = $id")?
        .execute(named_params! { "$parent": next_parent, "$mode": next_mode, "$now": js::iso_time(js::now_ms()), "$id": id })?;
    one(db, "id", id)
}

/// A worktree found registered as its own project goes under its repository's.
/// A row that has a parent, or that a person detached, is not touched.
pub fn adopt(db: &Connection, id: &str, parent: &str, updated_at: &str) -> Result<(), ProjectStoreError> {
    db.execute(
        "UPDATE projects SET parent_id = ?, merge_mode = 'accorpa', updated_at = ? WHERE id = ? AND parent_id IS NULL AND merge_mode <> 'separa'",
        params![parent, updated_at, id],
    )?;
    Ok(())
}

fn set_archived(db: &Connection, id: &str, archived: i64) -> Result<Option<Project>, ProjectStoreError> {
    db.execute("UPDATE projects SET archived = ?, updated_at = ? WHERE id = ?", params![archived, js::iso_time(js::now_ms()), id])?;
    one(db, "id", id)
}

pub fn archive(db: &Connection, id: &str) -> Result<Option<Project>, ProjectStoreError> {
    set_archived(db, id, 1)
}

pub fn restore(db: &Connection, id: &str) -> Result<Option<Project>, ProjectStoreError> {
    set_archived(db, id, 0)
}

/// Removes the row, unless worktrees still reference it.
pub fn delete(db: &Connection, id: &str) -> Result<bool, ProjectStoreError> {
    let count: i64 = db.query_row("SELECT COUNT(*) AS n FROM worktrees WHERE project_id = ?", [id], |r| r.get(0))?;
    if count > 0 {
        return Err(ProjectStoreError::ProjectInUse(count));
    }
    // Children become top-level again; an old schema has no family columns.
    let _ = db.execute("UPDATE projects SET parent_id = NULL WHERE parent_id = ?", [id]);
    Ok(db.execute("DELETE FROM projects WHERE id = ?", [id])? > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, slug TEXT UNIQUE, path TEXT, color TEXT, icon TEXT, archived INTEGER NOT NULL DEFAULT 0,
                org_id TEXT, owner_person_id TEXT, incognito INTEGER NOT NULL DEFAULT 0, listed INTEGER NOT NULL DEFAULT 0, parent_id TEXT, merge_mode TEXT, publish_mode TEXT,
                permission_policy TEXT, permission_rules TEXT, created_at TEXT, updated_at TEXT);
             CREATE TABLE project_channels (project_id TEXT, chat TEXT, created_at TEXT, PRIMARY KEY (project_id, chat));
             CREATE TABLE topics (id TEXT, project_path TEXT, permission_policy TEXT, autonomy_level TEXT);
             CREATE TABLE app_settings (id INTEGER, default_permission_policy TEXT);",
        )
        .unwrap();
        db
    }

    fn new(slug: &str, path: &str) -> NewProject {
        NewProject { name: Some(slug.into()), slug: slug.into(), path: Some(path.into()), ..Default::default() }
    }

    #[test]
    fn a_project_holds_a_list_of_channels_and_a_policy() {
        let db = db();
        let id = create(&db, &new("one", "/w/one")).unwrap().id;
        let patch = |patch: ProjectPatch| update(&db, &id, &patch).unwrap().unwrap();
        let chats = |list: &[&str]| Some(list.iter().map(|c| c.to_string()).collect::<Vec<_>>());
        assert_eq!(patch(ProjectPatch { channel_chats: chats(&["a", "b", "a"]), ..Default::default() }).channel_chats, ["a", "b"]);
        // A patch that says nothing of them keeps them.
        let kept = patch(ProjectPatch { permission_policy: Some(Some("ask".into())), ..Default::default() });
        assert_eq!((kept.channel_chats.clone(), kept.permission_policy.as_deref()), (vec!["a".to_string(), "b".to_string()], Some("ask")));
        assert_eq!(patch(ProjectPatch { channel_chats: chats(&["b", "c"]), ..Default::default() }).channel_chats, ["b", "c"]);
        assert_eq!(list(&db, None).unwrap()[0].channel_chats, ["b", "c"]);
        assert!(patch(ProjectPatch { channel_chats: chats(&[]), ..Default::default() }).channel_chats.is_empty());
    }

    #[test]
    fn an_unsigned_registration_keeps_the_policy_of_the_chats() {
        let db = db();
        create(&db, &new("outer", "/w")).unwrap();
        db.execute_batch("UPDATE projects SET permission_policy = 'ask'; INSERT INTO topics VALUES ('t', '/w/inner', NULL, 'auto-apply');").unwrap();
        create_keeping_policies(&db, &new("inner", "/w/inner")).unwrap();
        let pinned: (String, String) = db.query_row("SELECT permission_policy, autonomy_level FROM topics", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(pinned, ("ask".into(), "ask".into()));
    }
}
