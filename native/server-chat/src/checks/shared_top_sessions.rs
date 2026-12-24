//! `shared/top-sessions.ts`: wire shape of `GET /api/usage/top-sessions`.

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopSession {
    pub id: String,
    pub title: String,
    /// `desktop`, `cli` or `topics`.
    pub origin: String,
    pub cwd: Option<String>,
    pub model: String,
    pub points24h: f64,
    pub week_share: f64,
    pub avg_context: f64,
    pub open_ms: f64,
    pub share_of_project: f64,
    pub dominates_project: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic_id: Option<String>,
    pub hog: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopSessionsResult {
    pub generated_at: String,
    pub sessions: Vec<TopSession>,
}
