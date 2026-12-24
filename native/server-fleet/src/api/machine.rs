//! Health and security of the machines (`shared/machine-health.ts`), and the
//! public functions of the area.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub use crate::machine::alerts::{security_alerts, AlertPlan, SecurityAlertsRound, TrackedChecks, ALERT_KEY_PREFIX};
pub use crate::machine::capabilities::{
    capabilities_from_wire, capability_wait_reason, describe_missing, is_capability_token, missing_capabilities, os_of_platform, parse_requires, requires_from_column,
    requires_from_wire, LocalCapabilities, MachineCapabilities,
};
pub use crate::machine::cpu::{machine_cores, machine_cpu_pct, CpuSampler};
pub use crate::machine::health::{start_machine_health, HealthDeps, HealthTarget, MachineHealth, MACHINES_HEALTH_FILE};
pub use crate::machine::local::{shared_tooling_dir, HealthRound, MachineSecurityRoute};
pub use crate::machine::metrics::{read_local_metrics, MachineMetrics};
pub use crate::machine::security::probe_machine_security;
pub use crate::machine::settings::{normalize_machine_health_setting, parse_machine_health_settings, MachineHealthSettings};
pub use crate::machine::stop_notice::leave_machine_stop_notice;
pub use crate::machine::store::{Machine, MachineStore, StoreError, OWNED_TABLES};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckStatus {
    Ok,
    Warn,
    Problem,
    Unknown,
    Info,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckMsg {
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SecurityCheck {
    pub key: String,
    pub status: CheckStatus,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub msgs: Option<Vec<CheckMsg>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MachineSecurity {
    pub checked_at: Option<i64>,
    pub status: CheckStatus,
    pub checks: Vec<SecurityCheck>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SshAccess {
    On { password: Option<bool> },
    Off,
    Unknown { why: String },
}

/// `boolean | "unknown" | null`: `Value` keeps the three shapes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessFacts {
    pub ssh: SshAccess,
    pub ports: Option<Vec<u32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ports6: Option<Vec<u32>>,
    #[serde(default)]
    pub firewall: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub firewall_by: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ipv6_open: Option<bool>,
    #[serde(default)]
    pub linux_server: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_firewall: Option<ProviderFirewall>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderFirewall {
    pub open: Vec<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MachineSecurityReport {
    pub checked_at: i64,
    pub status: CheckStatus,
    pub checks: Vec<SecurityCheck>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_facts: Option<AccessFacts>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RunResult {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub missing: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ZonedParts {
    pub day: u32,
    pub month: u32,
    pub hour: u32,
}
