//! `shared/project-family.ts`: a project can sit under another one and share its
//! board. The parent choices the menu offers are computed in the client.

use std::collections::HashMap;

use crate::ports::BoardIds;

pub const MERGE_MODES: [&str; 2] = ["accorpa", "separa"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MergeMode {
    Accorpa,
    Separa,
}

impl MergeMode {
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "accorpa" => Some(Self::Accorpa),
            "separa" => Some(Self::Separa),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Accorpa => "accorpa",
            Self::Separa => "separa",
        }
    }
}

pub fn is_merge_mode(value: &serde_json::Value) -> bool {
    value.as_str().and_then(MergeMode::parse).is_some()
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FamilyRow {
    /// `projects.id`.
    pub id: String,
    pub path: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    pub merge_mode: MergeMode,
    #[serde(default)]
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

pub fn board_id_of_row(ids: &dyn BoardIds, row: &FamilyRow) -> String {
    ids.project_id_for_path(row.path.trim_end_matches(['/', '\\']))
}

fn has_parent(row: &FamilyRow) -> Option<&str> {
    row.parent_id.as_deref().filter(|p| !p.is_empty())
}

/// The board ids a parent board shows: its own, then every child merged into it.
pub fn merged_board_ids(ids: &dyn BoardIds, rows: &[FamilyRow], board_id: &str) -> Vec<String> {
    let mut out = vec![board_id.to_string()];
    let Some(parent) = rows.iter().find(|r| !r.archived && board_id_of_row(ids, r) == board_id) else { return out };
    for r in rows {
        if r.parent_id.as_deref() != Some(parent.id.as_str()) || r.merge_mode != MergeMode::Accorpa || r.archived {
            continue;
        }
        let id = board_id_of_row(ids, r);
        if !out.contains(&id) {
            out.push(id);
        }
    }
    out
}

/// The parent's board id, when the project is merged under a live one.
pub fn inherited_settings_board_id(ids: &dyn BoardIds, rows: &[FamilyRow], board_id: &str) -> Option<String> {
    let child = rows.iter().find(|r| !r.archived && board_id_of_row(ids, r) == board_id)?;
    let parent_id = has_parent(child).filter(|_| child.merge_mode == MergeMode::Accorpa)?;
    rows.iter().find(|r| r.id == parent_id && !r.archived).map(|p| board_id_of_row(ids, p))
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardFamilyLink {
    pub project_id: String,
    pub parent_project_id: String,
    pub mode: MergeMode,
    pub row_id: String,
    pub parent_row_id: String,
}

/// Every child with a live parent, as board ids.
pub fn family_links(ids: &dyn BoardIds, rows: &[FamilyRow]) -> Vec<BoardFamilyLink> {
    let by_id: HashMap<&str, &FamilyRow> = rows.iter().map(|r| (r.id.as_str(), r)).collect();
    rows.iter()
        .filter(|r| !r.archived)
        .filter_map(|r| {
            let parent = by_id.get(has_parent(r)?).filter(|p| !p.archived)?;
            Some(BoardFamilyLink {
                project_id: board_id_of_row(ids, r),
                parent_project_id: board_id_of_row(ids, parent),
                mode: r.merge_mode,
                row_id: r.id.clone(),
                parent_row_id: parent.id.clone(),
            })
        })
        .collect()
}

/// Child board id to parent board id, for the links that merge.
pub fn merged_parent_map(links: &[BoardFamilyLink]) -> Vec<(String, String)> {
    let mut map: Vec<(String, String)> = Vec::new();
    for l in links.iter().filter(|l| l.mode == MergeMode::Accorpa) {
        match map.iter_mut().find(|(child, _)| *child == l.project_id) {
            Some(entry) => entry.1.clone_from(&l.parent_project_id),
            None => map.push((l.project_id.clone(), l.parent_project_id.clone())),
        }
    }
    map
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct ProjectFamilyLabel {
    pub parent: Option<String>,
    pub child: String,
}

pub fn project_family_label(project_id: &str, parent_of: &HashMap<String, String>, name_of: impl Fn(&str) -> String) -> ProjectFamilyLabel {
    let parent = parent_of.get(project_id).filter(|p| !p.is_empty()).map(|p| name_of(p));
    ProjectFamilyLabel { parent, child: name_of(project_id) }
}

pub fn format_project_family_label(label: &ProjectFamilyLabel) -> String {
    match label.parent.as_deref().filter(|p| !p.is_empty()) {
        Some(parent) => format!("{parent} · {}", label.child),
        None => label.child.clone(),
    }
}

/// `ParentRefusal`: why a child cannot go under a parent.
pub fn refuse_parent(ids: &dyn BoardIds, rows: &[FamilyRow], child_id: &str, parent_id: Option<&str>) -> Option<&'static str> {
    let Some(child) = rows.iter().find(|r| r.id == child_id) else { return Some("unknown_project") };
    let parent_id = parent_id?;
    if parent_id == child_id {
        return Some("self");
    }
    let Some(parent) = rows.iter().find(|r| r.id == parent_id) else { return Some("unknown_parent") };
    if has_parent(parent).is_some() {
        return Some("parent_is_child");
    }
    if rows.iter().any(|r| r.parent_id.as_deref() == Some(child_id)) {
        return Some("has_children");
    }
    (board_id_of_row(ids, parent) == board_id_of_row(ids, child)).then_some("same_path")
}
