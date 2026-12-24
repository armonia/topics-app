//! `shared/change-set.ts`: the set of changes the diff panel reads.

use serde_json::Value;

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSetFile {
    pub path: String,
    /// `-1` for a binary file.
    pub additions: i64,
    pub deletions: i64,
    /// The `--name-status` letter.
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orig_path: Option<String>,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct ChangeSet {
    pub stat: Vec<ChangeSetFile>,
    pub patch: String,
    pub truncated: bool,
    /// `DiffRevs` of `shared/diff-revs.ts`, or null.
    pub revs: Value,
}
