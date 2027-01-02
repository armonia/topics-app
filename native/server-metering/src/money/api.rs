//! Public types and functions of the money area. Money is `f64` USD exactly as
//! in Bun: the arithmetic keeps the same order of operations.

use serde::{Deserialize, Serialize};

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

/// A turn's shares under the names they are stored and sent with.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnUsageWire {
    pub prompt_tokens: f64,
    pub completion_tokens: f64,
    pub cache_read_tokens: f64,
    pub cache_creation_tokens: f64,
    pub cache_creation1h_tokens: f64,
}

pub use super::budget::{budget_folder_for_launch, budget_folder_for_session, is_agent_home, is_coordinator_folder};
pub use super::cloud_memory::{CloudPaceMemory, EndedSession};
pub use super::cloud::{
    choose_cloud_seats, cloud_hold_reason, cloud_launch_accounts, cloud_pace, cloud_pace_with_tiers, cloud_seats, plan_weight, pace_bypass, pace_wait_reason,
    paced_slots, parse_cloud_quota, parse_cloud_weekly_limit, read_cloud_pace, CloudPaceBrake, CloudQuota, CloudQuotaReader, CloudSeat,
    CloudSessionLimit, PRUDENT_SESSION_COST,
    CLOUD_HOLD_KEY, CLOUD_WEEKLY_LIMIT_FALLBACK_MS,
};
pub use super::context::{
    build_context_update, classify_context, context_tokens_from_usage, context_update_from_usage, window_for_measure,
    ContextUsage, DeclaredWindows,
};
pub use super::http::{hub_base, HttpHub, ProfileEmail};
pub use super::history::{
    accounts_from_history, latest_readings, points_per_hour, read_history, split_points, usage_history_file, QuotaHistory,
    QuotaSample, QuotaSampler,
};
pub use super::hub_budget::{parse_hub_budgets, weekly_budget_refusal, HubBudget, HubProject};
pub use super::ledger::{
    backfill_card_actions, classify_card_request, format_side_call_log, ledger_coverage, read_card_actions,
    record_card_request, record_side_call, run_model_of, side_call_of, SideCall, LEDGER_JOIN, LEDGER_UNCOVERED,
};
pub use super::people::{compute_calls, people_usage, person_detail, request_text_of, weigh_tokens};
pub use super::pricing::{
    accumulate_turn_usage, api_call_cost_usd, calculate_cost, calculate_cost_with_cache, calls_cost_usd, context_tokens,
    cost_tokens, model_price, parts_from_message, parts_from_task, split_prompt_tokens, turn_usage_parts, turn_usage_wire,
    unknown_priced_models, CACHE_READ_WEIGHT,
};
pub use super::project_calls::{call_weight, collect_project_calls, list_transcripts, CallTokens, TranscriptFile};
pub use super::project_limit::{LimitUnit, ProjectLimits};
pub use super::project_quota::{build_folder_resolver, count_project_quota, project_quota, Counted, FolderResolver, SharedProjectQuota};
pub use super::quota_use::{parse_quota_use_days, quota_use, QuotaUseInput, FIRST_DAYS};
pub use super::quota_use_days::DayStore;
pub use super::quota_use_shared::{QuotaUseRunner, SharedQuotaUse};
pub use super::routes::{project_quota_body, weekly_budget_rows, weekly_budgets, Answer as BudgetAnswer};
pub use super::shapes::{usage_family, QUOTA_LIMIT_CHOICES, QUOTA_LIMIT_UNITS, QUOTA_SURFACES, USAGE_FAMILIES};
pub use super::store::{is_orphan_tmp, UsageStore};
pub use super::transcripts::{DispatchUsageReader, SessionUsage, TranscriptCalls, TranscriptUsageReader};
pub use super::turn_capture::{capture_provider_usage, extract_final_text, TurnCapture};
