//! `shared/topic-changes.ts`: the wire contract of `GET /api/topics/:id/changes`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicChangedFile {
    pub path: String,
    /// `created`, `modified`, `deleted`.
    pub kind: String,
    /// How many turns wrote to it; 0 when no write tool call named it.
    pub turns: u64,
    pub last_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removed: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_range: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TopicChangesGit {
    pub root: String,
    pub branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dirty: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicChanges {
    pub files: Vec<TopicChangedFile>,
    pub git: Option<TopicChangesGit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    pub revs: Value,
}
