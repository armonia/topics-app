//! `shared/card-live-weight.ts`: what a card weighs on the machine right now.

use serde::{Deserialize, Serialize};

pub const MB_PER_GB: f64 = 1024.0;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CardLiveWeight {
    pub task_id: String,
    #[serde(rename = "memMB")]
    pub mem_mb: f64,
    #[serde(rename = "peakMB")]
    pub peak_mb: f64,
    pub cpu_pct: Option<f64>,
    pub peak_cpu_pct: Option<f64>,
    pub disk_bytes_per_sec: Option<f64>,
    pub peak_disk_bytes_per_sec: Option<f64>,
    #[serde(rename = "checkMB", skip_serializing_if = "Option::is_none")]
    pub check_mb: Option<f64>,
    #[serde(rename = "checkPeakMB", skip_serializing_if = "Option::is_none")]
    pub check_peak_mb: Option<f64>,
    pub samples: i64,
    pub at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SamplingCost {
    pub samples: i64,
    pub cpu_ms_per_sample: Option<f64>,
    pub core_share_pct: Option<f64>,
    pub machine_pct: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CardLiveWeightsAnswer {
    pub cards: Vec<CardLiveWeight>,
    pub cost: SamplingCost,
    pub interval_ms: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CardMemWeight {
    pub task_id: String,
    #[serde(rename = "memMB")]
    pub mem_mb: f64,
    #[serde(rename = "peakMB")]
    pub peak_mb: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CheckQueueWeight {
    pub waiting: i64,
    pub running: i64,
    #[serde(rename = "waitingMemMB")]
    pub waiting_mem_mb: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WithCardWeights {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub check_queue: Option<CheckQueueWeight>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub card_weights: Option<Vec<CardMemWeight>>,
}
