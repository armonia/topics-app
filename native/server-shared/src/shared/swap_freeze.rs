//! `shared/swap-freeze.ts`: the shape and the numbers of the swap freeze.

use serde::{Deserialize, Serialize};

/// One frozen process tree, as the client draws it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SwapFreezeView {
    pub id: String,
    pub session_key: String,
    pub topic_id: Option<String>,
    pub terminal_id: Option<String>,
    pub task_id: Option<String>,
    pub command: String,
    #[serde(rename = "footprintGB")]
    pub footprint_gb: f64,
    #[serde(rename = "pagesReadBackPerS")]
    pub pages_read_back_per_s: Option<f64>,
    #[serde(rename = "debtGBPerMin")]
    pub debt_gb_per_min: Option<f64>,
    pub frozen_at: f64,
    pub thaw_by: f64,
    pub n: f64,
}

pub const FREEZE_MIN_GB: f64 = 0.5;
pub const FREEZE_MIN_CORES: f64 = 0.1;
pub const FREEZE_MAX_MS: i64 = 600_000;
pub const FREEZES_PER_TREE: u32 = 2;
pub const NO_EFFECT_RATIO: f64 = 0.8;
pub const NO_EFFECT_FROM_MS: i64 = 120_000;
pub const NO_EFFECT_TO_MS: i64 = 180_000;
pub const SWAP_ACTION_SPACING_MS: i64 = 120_000;
pub const SWAP_EPISODE_CALM_MS: i64 = 5 * 60_000;

/// Why a tree was continued: "room", "no effect", "max", "owner gone",
/// "shutdown" or "boot".
pub type ThawReason = String;
