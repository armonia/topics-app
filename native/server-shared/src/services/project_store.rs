//! `server/services/project-store.ts`: the `projects` table. Also written by
//! Bun's `session-defaults.ts` and `project-family-backfill.ts`.

use serde_json::{Map, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::{self, named_params, params, Connection, Params};

use crate::ports::BoardIds;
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
    use rusqlite::types::ValueRef;
    let mut statement = db.prepare(sql)?;
    let names: Vec<String> = statement.column_names().into_iter().map(String::from).collect();
    let mut cursor = statement.query(params)?;
    let mut out = Vec::new();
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
        out.push(object);
    }
    Ok(out)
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
    pub parent_id: Option<String>,
    pub merge_mode: MergeMode,
    pub publish_mode: String,
    pub channel_chat: Option<String>,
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

fn row_to_project(row: &Map<String, Value>) -> Project {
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
        parent_id: text(row, "parent_id"),
        merge_mode: merge_mode_of(row),
        publish_mode: publish.unwrap_or_else(|| "github".into()),
        channel_chat: text(row, "channel_chat"),
        created_at: text(row, "created_at").unwrap_or_default(),
        updated_at: text(row, "updated_at").unwrap_or_default(),
    }
}

fn one(db: &Connection, column: &str, value: &str) -> Result<Option<Project>, ProjectStoreError> {
    let sql = format!("SELECT * FROM projects WHERE {column} = ?");
    Ok(rows(db, &sql, [value])?.first().map(row_to_project))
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
}

pub fn create(db: &Connection, input: &NewProject) -> Result<Project, ProjectStoreError> {
    let now = js::iso_time(js::now_ms());
    let id = uuid::Uuid::new_v4().to_string();
    let inserted = db
        .prepare(
            "INSERT INTO projects (id, name, slug, path, color, icon, archived, created_at, updated_at, org_id, owner_person_id)
             VALUES ($id, $name, $slug, $path, $color, $icon, 0, $created_at, $updated_at, $org_id, $owner_person_id)",
        )?
        .execute(named_params! {
            "$id": id, "$name": input.name, "$slug": input.slug, "$path": input.path, "$color": input.color, "$icon": input.icon,
            "$created_at": now, "$updated_at": now, "$org_id": input.org_id, "$owner_person_id": input.owner_person_id,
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
    Ok(found.iter().map(row_to_project).collect())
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
    #[serde(default, deserialize_with = "nullable")]
    pub channel_chat: Option<Option<String>>,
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
    db.prepare(
        "UPDATE projects SET name = $name, color = $color, icon = $icon, incognito = $incognito, publish_mode = $publish_mode,
                             org_id = $org_id, updated_at = $updated_at WHERE id = $id",
    )?
    .execute(named_params! {
        "$id": id,
        "$name": patch.name.clone().or_else(|| text(&existing, "name")),
        "$color": pick(&patch.color, "color"),
        "$icon": pick(&patch.icon, "icon"),
        "$incognito": incognito,
        "$publish_mode": patch.publish_mode.clone().or_else(|| text(&existing, "publish_mode")).unwrap_or_else(|| "github".into()),
        "$org_id": pick(&patch.org_id, "org_id"),
        "$updated_at": js::iso_time(js::now_ms()),
    })?;
    // Its own statement: databases built before the column keep every other patch working.
    if let Some(chat) = &patch.channel_chat {
        db.execute("UPDATE projects SET channel_chat = ? WHERE id = ?", params![chat, id])?;
    }
    one(db, "id", id)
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
