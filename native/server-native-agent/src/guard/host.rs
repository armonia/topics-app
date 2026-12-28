//! `host-guards.ts`: the server's facts the turn host's permission gate needs,
//! read per turn.

use serde::{Deserialize, Serialize};

use super::{js, write_roots::WRITE_ROOTS_FILE};
use crate::ports::HostFacts;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostGuards {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub production_root: Option<String>,
    pub worktree_root: String,
    pub deletable_folders: Vec<String>,
    pub write_roots_file: String,
}

/// The entries of a stored value: one per line or comma separated.
pub fn split_erasable_folders(raw: Option<&str>) -> Vec<String> {
    raw.unwrap_or("").split(['\n', ',']).map(js::trim).filter(|p| !p.is_empty()).map(str::to_string).collect()
}

pub fn host_guards(facts: &dyn HostFacts) -> HostGuards {
    HostGuards {
        production_root: facts.production_root().filter(|r| !r.is_empty()),
        worktree_root: facts.worktree_root(),
        deletable_folders: split_erasable_folders(facts.deletable_folders_setting().as_deref()),
        write_roots_file: js::join(&[&facts.app_data_dir(), WRITE_ROOTS_FILE]),
    }
}
