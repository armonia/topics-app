//! Public types and functions of the crate. Money is `f64` USD exactly as in
//! Bun: the arithmetic keeps the same order of operations.
//!
//! Signatures first; the bodies land module by module behind these names.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// One row of the usage ledger (`server/usage/types.ts`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRecord {
    pub timestamp: f64,
    pub session_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic_id: Option<String>,
    pub model: String,
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub total_tokens: f64,
    pub cost_usd: f64,
}

/// The usage of one model call as the provider reports it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CallUsage {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cache_read: f64,
    pub cache_creation: f64,
    pub cache_creation1h: f64,
    pub fast_mode: bool,
}

/// The running total of a turn.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnUsage {
    pub calls: f64,
    pub prompt: f64,
    pub completion: f64,
    pub cache_read: f64,
    pub cache_creation: f64,
    pub cache_creation1h: f64,
}

/// Disjoint token shares of a turn.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnUsageParts {
    pub fresh: f64,
    pub cache_read: f64,
    pub cache_creation5m: f64,
    pub cache_creation1h: f64,
    pub output: f64,
}

/// Input of [`calculate_cost_with_cache`].
#[derive(Debug, Clone, Default)]
pub struct CacheCost<'a> {
    pub model: &'a str,
    pub fresh_input_tokens: f64,
    pub output_tokens: f64,
    pub fast_mode: bool,
    pub cache_read_tokens: f64,
    pub cache_creation_tokens: f64,
    pub cache_creation1h_tokens: f64,
}

/// The two parts every "how many tokens" answer is made of (`shared/token-cost.ts`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TokenParts {
    pub billable: f64,
    pub cache_read: f64,
}

/// What a schedule means (`shared/schedule.ts`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum JobSchedule {
    Cron { expr: String, tz: String },
    Every { minutes: i64 },
    At { at: String },
}

/// A schedule that cannot run, with Bun's message.
#[derive(Debug, Clone, PartialEq)]
pub struct ScheduleError(pub String);

impl std::fmt::Display for ScheduleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ScheduleError {}

/// Cost in USD of a turn with no cache information.
pub fn calculate_cost(_model: &str, _input_tokens: f64, _output_tokens: f64, _fast_mode: bool) -> f64 {
    todo!()
}

/// Cost in USD of one request with the cache shares billed for what they are.
pub fn calculate_cost_with_cache(_args: &CacheCost<'_>) -> f64 {
    todo!()
}

/// Each call priced on its own, then summed.
pub fn calls_cost_usd(_calls: &[(CallUsage, Option<String>)], _fallback_model: &str) -> f64 {
    todo!()
}

/// One call in the API's shape; `None` when the model has no price.
pub fn api_call_cost_usd(_model: Option<&str>, _call: &Value) -> Option<f64> {
    todo!()
}

/// Models seen without a price.
pub fn unknown_priced_models() -> Vec<String> {
    todo!()
}

pub fn accumulate_turn_usage(_previous: TurnUsage, _call: &CallUsage) -> TurnUsage {
    todo!()
}

pub fn turn_usage_parts(_usage: &TurnUsage) -> TurnUsageParts {
    todo!()
}

/// What something cost, in equivalent tokens.
pub fn cost_tokens(_parts: Option<&TokenParts>) -> f64 {
    todo!()
}

/// How much context went through.
pub fn context_tokens(_parts: Option<&TokenParts>) -> f64 {
    todo!()
}
