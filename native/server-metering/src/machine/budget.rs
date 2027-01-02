//! The share of the machine Topics may take, and what is frozen when it takes
//! more (`shared/machine-budget.ts`). Pure.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::util::js_round;

pub const BUDGET_SHARE_MIN: f64 = 0.1;
pub const BUDGET_SHARE_MAX: f64 = 0.95;
pub const BUDGET_SHARE_DEFAULT: f64 = 0.6;

pub const AGENT_COST_FLOOR_CORE_UNITS: f64 = 0.5;
pub const AGENT_COST_CEILING_CORE_UNITS: f64 = 4.0;
pub const AGENT_COST_FLOOR_MEM_GB: f64 = 4.0;
pub const AGENT_COST_CEILING_MEM_GB: f64 = 6.0;
pub const ADMISSION_WARM_UP_MS: f64 = 90_000.0;
pub const ADMISSION_SPACING_MS: f64 = 9_000.0;
pub const ADMIT_RESUME_FRACTION: f64 = 0.8;
pub const FREEZE_SAMPLES: u32 = 2;
pub const THAW_FRACTION: f64 = 0.7;
pub const FREEZE_SETTLE_MS: f64 = 10_000.0;

/// The stored setting; `None` or a non-finite number mean "never chosen".
pub fn budget_share(setting: Option<f64>) -> f64 {
    match setting {
        Some(n) if n.is_finite() => n.clamp(BUDGET_SHARE_MIN, BUDGET_SHARE_MAX),
        _ => BUDGET_SHARE_DEFAULT,
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MachineBudgetSample {
    pub cores: f64,
    #[serde(rename = "totalMemGB")]
    pub total_mem_gb: f64,
    pub our_core_units: f64,
    pub other_core_units: Option<f64>,
    #[serde(rename = "ourMemGB")]
    pub our_mem_gb: f64,
    #[serde(rename = "availableMemGB")]
    pub available_mem_gb: Option<f64>,
    pub running: f64,
    pub reserved_core_units: Option<f64>,
    #[serde(rename = "reservedMemGB")]
    pub reserved_mem_gb: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineBudget {
    pub cpu_core_units: f64,
    pub usable_core_units: f64,
    #[serde(rename = "memGB")]
    pub mem_gb: f64,
    #[serde(rename = "usableMemGB")]
    pub usable_mem_gb: f64,
    #[serde(rename = "freeQuotaMemGB")]
    pub free_quota_mem_gb: Option<f64>,
}

fn free_mem_gb(sample: &MachineBudgetSample) -> f64 {
    let available = sample.available_mem_gb.unwrap_or(0.0).max(0.0);
    (available - sample.reserved_mem_gb.unwrap_or(0.0).max(0.0)).max(0.0)
}

pub fn machine_budget(sample: &MachineBudgetSample, share: f64) -> MachineBudget {
    let cores = if sample.cores > 0.0 { sample.cores } else { 1.0 };
    let cpu_core_units = (cores * share).max(0.5);
    let free_of_others = match sample.other_core_units {
        None => cores,
        Some(others) => (cores - others.max(0.0)).max(0.0),
    };
    let mem_gb = (sample.total_mem_gb * share).max(0.25);
    let reachable = match sample.available_mem_gb {
        None => mem_gb,
        Some(_) => sample.our_mem_gb.max(0.0) + free_mem_gb(sample) * share,
    };
    MachineBudget {
        cpu_core_units,
        usable_core_units: cpu_core_units.min(free_of_others * share),
        mem_gb,
        usable_mem_gb: mem_gb.min(reachable),
        free_quota_mem_gb: sample.available_mem_gb.map(|_| free_mem_gb(sample) * share),
    }
}

fn clamped_median(values: &[f64], floor: f64, ceiling: f64) -> f64 {
    let mut clean: Vec<f64> = values.iter().copied().filter(|n| n.is_finite() && *n >= 0.0).collect();
    clean.sort_by(f64::total_cmp);
    if clean.is_empty() {
        return floor;
    }
    let mid = clean.len() / 2;
    let median = if clean.len() % 2 == 1 { clean[mid] } else { (clean[mid - 1] + clean[mid]) / 2.0 };
    median.min(ceiling).max(floor)
}

pub fn estimated_agent_cost(recent_core_units: &[f64]) -> f64 {
    clamped_median(recent_core_units, AGENT_COST_FLOOR_CORE_UNITS, AGENT_COST_CEILING_CORE_UNITS)
}

pub fn estimated_agent_mem_cost(recent_mem_gb: &[f64]) -> f64 {
    clamped_median(recent_mem_gb, AGENT_COST_FLOOR_MEM_GB, AGENT_COST_CEILING_MEM_GB)
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(default)]
pub struct AgentCost {
    #[serde(rename = "coreUnits")]
    pub core_units: f64,
    #[serde(rename = "memGB")]
    pub mem_gb: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Reserved {
    pub pending: f64,
    #[serde(rename = "coreUnits")]
    pub core_units: f64,
    #[serde(rename = "memGB")]
    pub mem_gb: f64,
}

pub fn reserved_cost(admitted_at: &[f64], cost: AgentCost, now: f64) -> Reserved {
    let live: Vec<f64> = admitted_at.iter().copied().filter(|at| at.is_finite()).collect();
    let pending = live.iter().filter(|at| now - **at < ADMISSION_WARM_UP_MS).count() as f64;
    Reserved { pending, core_units: pending * cost.core_units.max(0.0), mem_gb: live.len() as f64 * cost.mem_gb.max(0.0) }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdmissionVerdict {
    pub admit: bool,
    /// `admitting` or `holding`.
    pub state: &'static str,
    /// `cpu`, `memory` or nothing.
    pub blocked_by: Option<&'static str>,
    pub first_agent_exempt: bool,
    pub used_core_units: f64,
    pub usable_core_units: f64,
    pub budget_core_units: f64,
    pub cost_core_units: f64,
    #[serde(rename = "costMemGB")]
    pub cost_mem_gb: f64,
    #[serde(rename = "freeQuotaMemGB")]
    pub free_quota_mem_gb: Option<f64>,
    pub pending_admissions: f64,
}

/// `holding`: the previous verdict held the queue, so the ceiling is lower.
pub fn admission_verdict(sample: &MachineBudgetSample, share: f64, agent: AgentCost, holding: bool) -> AdmissionVerdict {
    let budget = machine_budget(sample, share);
    let reserved_cpu = sample.reserved_core_units.unwrap_or(0.0).max(0.0);
    let used = sample.our_core_units.max(0.0) + reserved_cpu;
    let cost = agent.core_units.max(0.0);
    let cost_mem_gb = agent.mem_gb.max(0.0);
    let ceiling = if holding { budget.usable_core_units * ADMIT_RESUME_FRACTION } else { budget.usable_core_units };
    let over_cpu = used + cost > ceiling;
    let over_mem = budget.free_quota_mem_gb.is_some_and(|quota| cost_mem_gb > quota || sample.our_mem_gb > budget.usable_mem_gb);
    let blocked_by = if over_cpu { Some("cpu") } else if over_mem { Some("memory") } else { None };
    let first_agent_exempt = blocked_by.is_some() && sample.running <= 0.0;
    AdmissionVerdict {
        admit: blocked_by.is_none() || first_agent_exempt,
        state: if blocked_by.is_none() { "admitting" } else { "holding" },
        blocked_by,
        first_agent_exempt,
        used_core_units: used,
        usable_core_units: budget.usable_core_units,
        budget_core_units: budget.cpu_core_units,
        cost_core_units: cost,
        cost_mem_gb,
        free_quota_mem_gb: budget.free_quota_mem_gb,
        pending_admissions: if cost > 0.0 { js_round(reserved_cpu / cost) } else { 0.0 },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FreezeKind {
    Check,
    AgentCommand,
    Agent,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreezeTarget {
    pub id: String,
    pub kind: FreezeKind,
    pub started_at: f64,
    /// For how long it may be held now, in ms.
    #[serde(default)]
    pub hold: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FreezeState {
    pub over_samples: u32,
    pub under_samples: u32,
    pub frozen: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_at: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_before: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FreezePlan {
    pub state: FreezeState,
    pub freeze: Option<String>,
    pub thaw: Option<String>,
}

/// The checks of the cards before the commands; then who may be held for longest, or a row of
/// short ones would keep the brake busy for a minute each while the long ones load the
/// computer; then the youngest.
fn next_victim<'a>(targets: &'a [FreezeTarget], frozen: &[String]) -> Option<&'a FreezeTarget> {
    let taken: HashSet<&str> = frozen.iter().map(String::as_str).collect();
    let mut free: Vec<&FreezeTarget> = targets.iter().filter(|t| !taken.contains(t.id.as_str())).collect();
    if targets.len() > 1 && free.len() <= 1 {
        return None;
    }
    let rank = |t: &FreezeTarget| match t.kind {
        FreezeKind::Check => 0,
        FreezeKind::AgentCommand => 1,
        FreezeKind::Agent => 2,
    };
    free.sort_by(|a, b| rank(a).cmp(&rank(b)).then(b.hold.total_cmp(&a.hold)).then(b.started_at.total_cmp(&a.started_at)));
    free.first().copied()
}

pub fn freeze_plan(used: f64, budget: f64, targets: &[FreezeTarget], at: Option<f64>, state: &FreezeState) -> FreezePlan {
    let budget = budget.max(0.0001);
    let alive: HashSet<&str> = targets.iter().map(|t| t.id.as_str()).collect();
    let frozen: Vec<String> = state.frozen.iter().filter(|id| alive.contains(id.as_str())).cloned().collect();
    if let Some(at) = at {
        if state.last_at == Some(at) || state.not_before.is_some_and(|not_before| at <= not_before) {
            return FreezePlan { state: FreezeState { frozen, ..state.clone() }, freeze: None, thaw: None };
        }
    }
    let over_samples = if used > budget { state.over_samples + 1 } else { 0 };
    let under_samples = if used < budget * THAW_FRACTION { state.under_samples + 1 } else { 0 };
    let settled = at.map(|at| at + FREEZE_SETTLE_MS);

    if over_samples >= FREEZE_SAMPLES {
        if let Some(victim) = next_victim(targets, &frozen) {
            let mut after = frozen;
            after.push(victim.id.clone());
            return FreezePlan {
                state: FreezeState { frozen: after, last_at: at, not_before: settled, ..FreezeState::default() },
                freeze: Some(victim.id.clone()),
                thaw: None,
            };
        }
    }
    if under_samples >= FREEZE_SAMPLES && !frozen.is_empty() {
        let started: HashMap<&str, f64> = targets.iter().map(|t| (t.id.as_str(), t.started_at)).collect();
        let mut oldest = frozen.clone();
        oldest.sort_by(|a, b| started.get(a.as_str()).unwrap_or(&0.0).total_cmp(started.get(b.as_str()).unwrap_or(&0.0)));
        let id = oldest.swap_remove(0);
        return FreezePlan {
            state: FreezeState { frozen: frozen.into_iter().filter(|f| *f != id).collect(), last_at: at, not_before: settled, ..FreezeState::default() },
            freeze: None,
            thaw: Some(id),
        };
    }
    FreezePlan {
        state: FreezeState { over_samples, under_samples, frozen, last_at: at, not_before: state.not_before },
        freeze: None,
        thaw: None,
    }
}

/// What the governor compares: our cores against the usable quota.
pub fn governor_reading(sample: &MachineBudgetSample, share: f64) -> (f64, f64) {
    (sample.our_core_units, machine_budget(sample, share).usable_core_units)
}
