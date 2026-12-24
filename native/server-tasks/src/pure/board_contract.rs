//! `shared/board-contract.ts`: the shapes of the board and the dispatch cap.
//! `TaskComment`, `BlockerRef` as JSON and the patch of the settings live in
//! `crate::api`.

use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::js_text::{pattern, trim};

pub const TASK_ACTION_ORIGINS: [&str; 4] = ["interface", "mcp", "api", "system"];
pub const MAX_CHECKS: usize = 6;
pub const NOT_MEASURED_EXIT: i32 = 97;
const CI_EVIDENCE_PREFIX: &str = "github-ci:";
pub const GLOBAL_CAP_MIN: f64 = 1.0;
pub const GLOBAL_CAP_MAX: f64 = 20.0;
pub const GLOBAL_CAP_OFF: f64 = 0.0;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ReviewCheck {
    pub name: String,
    pub cmd: String,
}

/// `E2E_CI_CHECK`, `UNIT_CI_CHECK`, `GATES_CI_CHECK` as `(name, cmd)`.
pub const E2E_CI_CHECK: (&str, &str) = ("e2e-ci", "github-ci:e2e");
pub const UNIT_CI_CHECK: (&str, &str) = ("unit-ci", "github-ci:unit");
pub const GATES_CI_CHECK: (&str, &str) = ("gates-ci", "github-ci:gates");

pub fn is_ci_evidence_check(cmd: &str) -> bool {
    trim(cmd).starts_with(CI_EVIDENCE_PREFIX)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CheckRun {
    pub name: String,
    pub cmd: String,
    pub ok: bool,
    pub code: Option<i64>,
    pub ms: f64,
    pub timed_out: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ran_on: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_measured: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deferred_to_queue: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slowdown: Option<f64>,
    pub tail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spawn_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ci_run_red: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ci_commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transient: Option<bool>,
}

pub fn ci_verdict_missing(checks_state: Option<&str>, checks: Option<&[CheckRun]>) -> bool {
    checks_state == Some("unknown")
        && checks.unwrap_or_default().iter().any(|r| is_ci_evidence_check(&r.cmd) && r.not_measured == Some(true) && r.skipped != Some(true))
}

static WORKFLOW_JOB: LazyLock<Regex> = LazyLock::new(|| pattern(r"^([^/{S}]+\.ya?ml)/([^\n\r\u{2028}\u{2029}]+)$"));

fn evidence(cmd: &str) -> Option<&str> {
    trim(cmd).strip_prefix(CI_EVIDENCE_PREFIX)
}

pub fn ci_evidence_job_name(cmd: &str) -> Option<&str> {
    let rest = evidence(cmd)?;
    Some(WORKFLOW_JOB.captures(rest).and_then(|m| m.get(2)).map_or(rest, |g| g.as_str()))
}

pub fn ci_evidence_workflow(cmd: &str) -> Option<&str> {
    WORKFLOW_JOB.captures(evidence(cmd)?).and_then(|m| m.get(1)).map(|g| g.as_str())
}

pub fn ci_evidence_names_a_job(cmd: &str) -> bool {
    if !is_ci_evidence_check(cmd) {
        return true;
    }
    let job = trim(ci_evidence_job_name(cmd).unwrap_or(""));
    !job.is_empty() && !job.ends_with('/')
}

/// In the order `getBoardSettings` writes the keys.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BoardSettings {
    pub project_id: String,
    pub auto_dispatch: bool,
    pub dispatch_effort: String,
    pub dispatch_use_worktree: bool,
    pub dispatch_auto_merge: bool,
    pub delegate_sight_ok: bool,
    pub deploy_command: String,
    pub dispatch_timeout_min: i64,
    pub dispatch_idle_min: i64,
    pub dispatch_mcp: String,
    pub dispatch_model: String,
    pub dispatch_topics_routing: Option<bool>,
    pub dispatch_machine_id: Option<String>,
    pub dispatch_overflow: bool,
    pub dispatch_stay_local: bool,
    /// `cloud_first` or `mac_first`.
    pub dispatch_placement: String,
    pub dispatch_fallback_order: Option<Vec<String>>,
    pub dispatch_client_board: bool,
    pub backlog_triage: bool,
    pub language: String,
    pub dispatch_fan_out: i64,
    pub dispatch_retry_cap: i64,
    pub dispatch_retry_backoff_s: i64,
    pub require_approval_for_done: bool,
    pub require_review_before_done: bool,
    pub review_checks: Vec<ReviewCheck>,
    pub kickoff_rules: String,
    pub dispatch_paused: bool,
    pub night_mode: bool,
    pub night_mode_until: String,
    pub night_mode_started_at: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DispatchMemoryQueueCard {
    pub reason: String,
    pub position: i64,
    pub total: i64,
    #[serde(rename = "costGB")]
    pub cost_gb: f64,
}

/// `DispatchCapacity`, `DispatchAdmission`, `DispatchMemoryQueueItem` and
/// `DispatchMemoryQueueSnapshot` are measured by the capacity card, which names
/// their fields; here they travel as JSON objects.
pub type DispatchCapacity = Map<String, Value>;
pub type DispatchAdmission = Map<String, Value>;
pub type DispatchMemoryQueueSnapshot = Map<String, Value>;

/// The cap of the machine; `extras` are the fields of `dispatch-pressure.ts`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GlobalDispatchCap {
    pub auto: bool,
    pub max: f64,
    #[serde(flatten)]
    pub extras: Map<String, Value>,
}

pub fn is_global_cap_off(auto: bool, max: f64) -> bool {
    !auto && max == GLOBAL_CAP_OFF
}

pub fn clamp_global_cap(n: f64) -> f64 {
    if !n.is_finite() {
        return GLOBAL_CAP_MIN;
    }
    if n.trunc() == GLOBAL_CAP_OFF {
        return GLOBAL_CAP_OFF;
    }
    n.trunc().clamp(GLOBAL_CAP_MIN, GLOBAL_CAP_MAX)
}

/// `Infinity` when the cap is off.
pub fn effective_dispatch_cap(auto: bool, max: f64, recommended: Option<f64>) -> f64 {
    if is_global_cap_off(auto, max) {
        return f64::INFINITY;
    }
    match recommended {
        Some(r) if auto => r.max(1.0),
        _ => max.max(1.0),
    }
}

pub fn sizing_dispatch_cap(auto: bool, max: f64, structural: Option<f64>) -> f64 {
    if is_global_cap_off(auto, max) || auto {
        return structural.unwrap_or(3.0).max(1.0);
    }
    max.max(1.0)
}
