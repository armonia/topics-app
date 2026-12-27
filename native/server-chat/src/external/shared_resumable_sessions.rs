//! `shared/resumable-sessions.ts`: the rows of `/resume`. Types only.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResumableTitleSource {
    Custom,
    Ai,
    Prompt,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumableSession {
    pub session_id: String,
    pub title: Option<String>,
    pub title_source: Option<ResumableTitleSource>,
    pub branch: Option<String>,
    pub cwd: String,
    /// The transcript's mtime, epoch ms.
    pub last_activity_at: f64,
    /// Touched within the last 15 minutes.
    pub active: bool,
    pub transcript_path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResumablePage {
    pub sessions: Vec<ResumableSession>,
    pub more: bool,
    pub cursor: Option<String>,
}
