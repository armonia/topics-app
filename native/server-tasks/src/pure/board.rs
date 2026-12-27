//! `shared/board.ts`: the door to the board rules, and whether a card still has
//! code to land. The queue reason, the dispatch pressure and the machine budget
//! it also re-exports belong to other cards.

use serde::Deserialize;

pub use super::board_base::*;
pub use super::board_contract::*;
pub use super::board_parking::*;
pub use super::board_questions::*;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CodeToLandEvidence {
    pub assigned_topic_id: Option<String>,
    pub delivery_branch: Option<String>,
    pub delivery_commit: Option<String>,
    pub delivery_files_changed: Option<f64>,
    pub delivery_uncommitted_files: Option<f64>,
    pub landing_state: Option<String>,
}

pub fn has_code_to_land(task: &CodeToLandEvidence) -> bool {
    let none = |v: &Option<String>| v.as_deref().unwrap_or("").is_empty();
    if none(&task.assigned_topic_id) || none(&task.delivery_branch) {
        return false;
    }
    if matches!(task.landing_state.as_deref(), Some("landed" | "superseded" | "unpushed")) || task.delivery_uncommitted_files.unwrap_or(0.0) > 0.0 {
        return false;
    }
    match task.delivery_files_changed {
        Some(files) => files > 0.0,
        None => !none(&task.delivery_commit),
    }
}
