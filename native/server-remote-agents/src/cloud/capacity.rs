//! What the tray reads about the «Cloud Claude» node: sessions alive, GB in use,
//! free seats, the plan quota left and the reason the node is off.

use serde::Serialize;

use super::accounts::CloudAccountRow;

/// RAM of one cloud session VM, from the vendor documentation.
pub const CLOUD_SESSION_GB: i64 = 16;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAccountPace {
    pub account: String,
    pub used_pct: f64,
    pub rate_per_hour: f64,
    pub allowed_per_hour: f64,
    pub resets_at_ms: Option<i64>,
    pub over: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudCapacity {
    pub live_sessions: i64,
    pub gb_in_use: i64,
    /// Seats the node offers; null until measured.
    pub slots: Option<i64>,
    pub free_slots: Option<i64>,
    pub gb_total: Option<i64>,
    /// Fraction of the plan quota left (0..1).
    pub quota_left: Option<f64>,
    pub off_reason: Option<String>,
    pub slots_reason: Option<String>,
    /// One line per account; null = single login.
    pub accounts: Option<Vec<CloudAccountRow>>,
    pub pace: Vec<CloudAccountPace>,
}

#[derive(Clone, Debug, Default)]
pub struct CloudCapacityInput {
    pub live_sessions: i64,
    pub quota_left: Option<f64>,
    pub off_reason: Option<String>,
    /// The measured seats, when there are any: the row's number lowers them.
    pub measured_slots: Option<i64>,
    pub slots_reason: Option<String>,
    pub accounts: Option<Vec<CloudAccountRow>>,
    pub pace: Vec<CloudAccountPace>,
}

/// `slots` is the node row's own number, which whoever fills `i` does not know.
/// The Bun module kept a registered reader: here the caller builds the input,
/// and has no capacity to show while there is none.
pub fn cloud_capacity(i: CloudCapacityInput, slots: Option<i64>) -> CloudCapacity {
    let live = i.live_sessions.max(0);
    // The row's number is a limit a person chose: the lower of the two.
    let seats = match (i.measured_slots, slots) {
        (Some(measured), Some(chosen)) => Some(measured.min(chosen)),
        (measured, chosen) => measured.or(chosen),
    };
    CloudCapacity {
        live_sessions: live,
        gb_in_use: live.saturating_mul(CLOUD_SESSION_GB),
        slots: seats,
        free_slots: seats.map(|s| s.saturating_sub(live).max(0)),
        gb_total: seats.map(|s| s.saturating_mul(CLOUD_SESSION_GB)),
        quota_left: i.quota_left,
        off_reason: i.off_reason,
        slots_reason: i.slots_reason,
        accounts: i.accounts,
        pace: i.pace,
    }
}

/// The last definite answer on the account's cloud environment.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct EnvironmentStatus {
    pub ok: bool,
    pub reason: String,
}

/// Why the cloud row is off, for the tray and the log.
pub fn cloud_off_reason(enabled: bool, switched_off: bool, config_dirs: usize, env: Option<&EnvironmentStatus>, switcher_accounts: usize) -> Option<String> {
    if !enabled {
        let why = if switched_off {
            "switched off by setting"
        } else if config_dirs > 0 {
            "no dedicated login can open cloud sessions"
        } else {
            "no cloud login on this machine"
        };
        return Some(why.into());
    }
    let env = env.filter(|e| !e.ok)?;
    // Dedicated folders also switch the account rotation off: say it when it would have had accounts.
    let hint = if config_dirs > 0 && switcher_accounts > 0 {
        format!(" (TOPICS_CLAUDE_CLOUD_CONFIG_DIRS is set: the rotation over {switcher_accounts} switcher accounts is off)")
    } else {
        String::new()
    };
    Some(format!("{}{hint}", if env.reason.is_empty() { "no active cloud environment" } else { &env.reason }))
}

#[cfg(test)]
mod tests {
    use super::*;

    // MACHINE-83
    #[test]
    fn a_limit_on_the_row_lowers_the_measured_seats() {
        let seats = |measured, chosen| cloud_capacity(CloudCapacityInput { measured_slots: measured, ..Default::default() }, chosen).slots;
        assert_eq!(seats(Some(32), Some(8)), Some(8));
        assert_eq!(seats(Some(32), None), Some(32));
        assert_eq!(seats(Some(4), Some(16)), Some(4));
        assert_eq!(seats(Some(32), Some(0)), Some(0));
    }
}
