//! `shared/stopped-log.ts`: the turns a channel engine stopped before replying.

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct StoppedEntry {
    pub created: f64,
    pub chat: String,
    pub channel: Option<String>,
    pub agent: String,
    pub reason: String,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoppedPage {
    pub rows: Vec<StoppedEntry>,
    pub total: i64,
    pub page: i64,
    pub page_size: i64,
}
