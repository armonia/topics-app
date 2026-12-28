//! `shared/screen-work.ts`: work sent to the other computer and how it ended.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ScreenJob {
    pub project: Option<String>,
    pub repo: Option<String>,
    pub what: String,
    pub who: Option<String>,
    pub since: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScreenOutcome {
    pub project: Option<String>,
    pub what: String,
    /// `true` passed, `false` failed, `None` interrupted or not named.
    pub ok: Option<bool>,
    pub interrupted: bool,
    pub seconds: Option<f64>,
    pub ended_at: Option<f64>,
}
