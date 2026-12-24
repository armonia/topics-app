//! The `machineHealth` app setting (`machine-health-settings.ts`).

use serde::Serialize;
use serde_json::Value;

use super::js_trim;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineHealthSettings {
    pub history_days: u32,
    pub backup_check_command: String,
    pub backup_max_age_hours: u32,
}

pub const HISTORY_DAYS_MAX: u32 = 90;
pub const BACKUP_MAX_AGE_HOURS_MAX: u32 = 24 * 365;

fn bounded(value: Option<&Value>, max: u32) -> u32 {
    match value.and_then(Value::as_f64) {
        Some(n) if n.is_finite() => n.floor().clamp(0.0, f64::from(max)) as u32,
        _ => 0,
    }
}

fn object(raw: &str) -> Option<serde_json::Map<String, Value>> {
    match serde_json::from_str(raw) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}

pub fn parse_machine_health_settings(raw: Option<&str>) -> MachineHealthSettings {
    let Some(fields) = raw.filter(|r| !r.is_empty()).and_then(object) else { return MachineHealthSettings::default() };
    MachineHealthSettings {
        history_days: bounded(fields.get("historyDays"), HISTORY_DAYS_MAX),
        backup_check_command: fields.get("backupCheckCommand").and_then(Value::as_str).map(|s| js_trim(s).to_string()).unwrap_or_default(),
        backup_max_age_hours: bounded(fields.get("backupMaxAgeHours"), BACKUP_MAX_AGE_HOURS_MAX),
    }
}

/// What the settings route stores; `None` refuses the text.
pub fn normalize_machine_health_setting(raw: &str) -> Option<String> {
    object(raw)?;
    let value = serde_json::to_value(parse_machine_health_settings(Some(raw))).ok()?;
    Some(topics_server_core::js::stringify(&value))
}
