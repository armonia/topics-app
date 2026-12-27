//! `shared/session-consumption.ts`: what each live session costs, on the wire.

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumptionTokens {
    pub input: Option<f64>,
    pub output: Option<f64>,
    pub cache_read: Option<f64>,
    pub cache_write: Option<f64>,
    pub total: f64,
    /// `native`, `transcript` or `card`.
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumptionProc {
    pub name: String,
    pub count: u32,
    #[serde(rename = "memMB")]
    pub mem_mb: f64,
    pub cpu_pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumptionShare {
    pub id: String,
    #[serde(rename = "totalMB")]
    pub total_mb: f64,
    pub of: usize,
    pub mb: f64,
    pub cpu_pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumptionRemote {
    pub what: String,
    #[serde(rename = "where")]
    pub place: Option<String>,
    pub who: Option<String>,
    pub since: Option<f64>,
    pub of: usize,
    #[serde(rename = "memMB")]
    pub mem_mb: Option<f64>,
    pub cpu_pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionConsumption {
    pub key: String,
    /// `card`, `chat` or `terminal`.
    pub kind: &'static str,
    pub title: String,
    pub project: Option<String>,
    pub model: Option<String>,
    /// `working` or `waiting`.
    pub state: &'static str,
    pub started_at: Option<i64>,
    pub card_id: Option<String>,
    pub board_id: Option<String>,
    pub machine: Option<String>,
    pub tokens: Option<ConsumptionTokens>,
    pub tps: Option<f64>,
    #[serde(rename = "memMB")]
    pub mem_mb: Option<f64>,
    pub cpu_pct: Option<f64>,
    #[serde(rename = "ownMB")]
    pub own_mb: Option<f64>,
    pub shares: Vec<ConsumptionShare>,
    pub procs: Vec<ConsumptionProc>,
    pub remote: Vec<ConsumptionRemote>,
    pub awaiting: bool,
    pub from: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SentJob {
    pub what: String,
    pub project: Option<String>,
    pub repo: Option<String>,
    pub who: Option<String>,
    pub since: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConsumptionSent {
    pub jobs: Vec<SentJob>,
    pub unplaced: Vec<SentJob>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Unattributed {
    #[serde(rename = "memMB")]
    pub mem_mb: f64,
    pub cpu_pct: Option<f64>,
    pub processes: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Idle {
    pub sessions: usize,
    #[serde(rename = "memMB")]
    pub mem_mb: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumptionAnswer {
    pub at: i64,
    pub window_s: f64,
    pub rule: &'static str,
    pub sessions: Vec<SessionConsumption>,
    pub sent: Option<ConsumptionSent>,
    pub unattributed: Unattributed,
    pub idle: Idle,
}
