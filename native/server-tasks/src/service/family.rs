//! The merged boards of a project (`shared/project-family.ts`,
//! `project-family-rows.ts`), core modules this area absorbs.

use topics_server_core::rusqlite::Connection;

use super::core::{int, rows, text, truthy_text};
use crate::pure::board::project_id_for_path;

pub(crate) struct FamilyRow {
    id: String,
    path: String,
    parent_id: Option<String>,
    merged: bool,
    archived: bool,
}

impl FamilyRow {
    fn board_id(&self) -> String {
        project_id_for_path(self.path.trim_end_matches(['\\', '/']))
    }
}

/// Empty on a schema without the family columns.
pub(crate) fn load(db: &Connection) -> Vec<FamilyRow> {
    let Ok(found) = rows(db, "SELECT id, name, path, archived, parent_id, merge_mode FROM projects", &[]) else { return Vec::new() };
    found
        .iter()
        .map(|r| FamilyRow {
            id: text(r, "id").unwrap_or_default(),
            path: text(r, "path").unwrap_or_default(),
            archived: int(r, "archived") == Some(1),
            parent_id: truthy_text(r, "parent_id"),
            merged: text(r, "merge_mode").as_deref() != Some("separa"),
        })
        .collect()
}

/// The board and the boards merged into it.
pub(crate) fn merged_board_ids(family: &[FamilyRow], board_id: &str) -> Vec<String> {
    let mut ids = vec![board_id.to_string()];
    let Some(parent) = family.iter().find(|r| !r.archived && r.board_id() == board_id) else { return ids };
    for r in family {
        if r.parent_id.as_deref() != Some(parent.id.as_str()) || !r.merged || r.archived {
            continue;
        }
        let id = r.board_id();
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids
}

/// The board whose display settings a merged child takes.
pub(crate) fn inherited_settings_board_id(family: &[FamilyRow], board_id: &str) -> Option<String> {
    let child = family.iter().find(|r| !r.archived && r.board_id() == board_id)?;
    if !child.merged {
        return None;
    }
    let parent_id = child.parent_id.as_deref()?;
    family.iter().find(|r| r.id == parent_id && !r.archived).map(FamilyRow::board_id)
}
