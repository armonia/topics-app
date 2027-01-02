//! What the panel says of the next admission: the same answer the tick would
//! give, without starting anything.

use serde::Serialize;

use crate::ports::evidence::{AdmissionReadings, PortResult};

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchAdmission {
    pub admit: bool,
    pub blocked_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub first_agent_exempt: bool,
    pub cost_core_units: f64,
    /// With a floor verdict on a short disk, what Topics' own Trash holds.
    #[serde(rename = "removedFoldersGB", skip_serializing_if = "Option::is_none")]
    pub removed_folders_gb: Option<f64>,
    /// The numbers of the budget: absent when a brake or the count mode answered.
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub budget: Option<BudgetReading>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetReading {
    pub used_core_units: f64,
    pub usable_core_units: f64,
    pub pending_admissions: f64,
    #[serde(rename = "costMemGB")]
    pub cost_mem_gb: f64,
    #[serde(rename = "freeQuotaMemGB")]
    pub free_quota_mem_gb: Option<f64>,
    #[serde(rename = "ourMemGB")]
    pub our_mem_gb: f64,
    #[serde(rename = "usableMemGB")]
    pub usable_mem_gb: f64,
    pub mem_clause: Option<String>,
}

fn held(blocked_by: &str, reason: String) -> DispatchAdmission {
    DispatchAdmission { blocked_by: Some(blocked_by.into()), reason: Some(reason), ..DispatchAdmission::default() }
}

/// `None`: there is nothing to say (no budget in this mode, or a reading failed).
pub fn build_dispatch_admission_preview(readings: &impl AdmissionReadings) -> Option<DispatchAdmission> {
    preview(readings).ok().flatten()
}

fn preview(readings: &impl AdmissionReadings) -> PortResult<Option<DispatchAdmission>> {
    // The project's own pause comes first: a machine-wide line would hide it.
    if readings.project_paused()? {
        return Ok(Some(held("projectPause", "ferma: progetto in pausa per quota".into())));
    }
    if let Some(drain) = readings.drain_block()?.filter(|d| !d.is_empty()) {
        return Ok(Some(held("drain", drain)));
    }
    let floor = readings.floor_verdict().ok().flatten().unwrap_or_default();
    if let Some(reason) = floor.reason.filter(|r| !r.is_empty()) {
        return Ok(Some(DispatchAdmission { removed_folders_gb: floor.removed_folders_gb, ..held("floor", reason) }));
    }
    let exempt = floor.memory_first_card_exempt;
    let exempt_pass = exempt.then(|| DispatchAdmission { admit: true, first_agent_exempt: true, ..DispatchAdmission::default() });
    let cap = readings.global_cap()?;
    if !readings.counts_resources(&cap) {
        return Ok(exempt_pass);
    }
    let Some(computed) = readings.budget_verdict(&cap)? else { return Ok(exempt_pass) };
    let (verdict, mem) = (computed.verdict, computed.mem);
    // Same rule as the tick: the room a freeze made belongs to the frozen checks.
    let frozen = verdict.admit && readings.frozen_count()? > 0.0;
    Ok(Some(DispatchAdmission {
        admit: verdict.admit && !frozen,
        blocked_by: if frozen { Some("frozen".into()) } else { verdict.blocked_by.clone() },
        reason: frozen.then(|| "prima ripartono i check congelati".into()),
        first_agent_exempt: !frozen && (verdict.first_agent_exempt || exempt),
        cost_core_units: verdict.cost_core_units,
        removed_folders_gb: None,
        budget: Some(BudgetReading {
            used_core_units: verdict.used_core_units,
            usable_core_units: verdict.usable_core_units,
            pending_admissions: verdict.pending_admissions,
            cost_mem_gb: verdict.cost_mem_gb,
            free_quota_mem_gb: verdict.free_quota_mem_gb,
            our_mem_gb: mem.our_mem_gb,
            usable_mem_gb: mem.usable_mem_gb,
            mem_clause: readings.memory_clause(&verdict, &mem)?,
        }),
    }))
}
