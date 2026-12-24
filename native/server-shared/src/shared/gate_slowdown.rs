//! `shared/gate-slowdown.ts`: the line that says a run will take longer.

use std::sync::LazyLock;

pub const GATE_SLOWDOWN_PREFIX: &str = "[slot] slower";
pub const MAX_SLOWDOWN_FACTOR: f64 = 3.0;

/// `clampSlowdown`: within [1, 3], one decimal.
pub fn clamp_slowdown(factor: f64) -> f64 {
    if !factor.is_finite() {
        return 1.0;
    }
    (factor.clamp(1.0, MAX_SLOWDOWN_FACTOR) * 10.0 + 0.5).floor() / 10.0
}

/// `gateSlowdownLine`.
pub fn gate_slowdown_line(factor: f64, reason: &str) -> String {
    format!("{GATE_SLOWDOWN_PREFIX} x{:.1}: {reason}", clamp_slowdown(factor))
}

static SLOWDOWN: LazyLock<Option<regex::Regex>> = LazyLock::new(|| regex::Regex::new(r"\[slot\] slower x([0-9]+(?:\.[0-9]+)?)").ok());

/// `parseGateSlowdown`.
pub fn parse_gate_slowdown(text: &str) -> Option<f64> {
    let number = SLOWDOWN.as_ref()?.captures(text)?.get(1)?.as_str();
    Some(clamp_slowdown(number.parse().unwrap_or(f64::NAN)))
}
