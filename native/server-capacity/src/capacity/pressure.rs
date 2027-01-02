//! The cap "by resources": which question the brake asks and the colour of the
//! live reading (`shared/dispatch-pressure.ts`).

use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CapMode {
    /// How many agents may run together. The default.
    Count,
    /// How much of the machine Topics may take.
    Resources,
}

/// What is written against what applies: an unreadable mode is the default.
pub fn cap_mode(written: Option<&str>) -> CapMode {
    if written == Some("resources") {
        CapMode::Resources
    } else {
        CapMode::Count
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ThresholdBand {
    Green,
    Amber,
    Red,
}

/// How close a reading is to its budget. A budget of zero means not measured.
pub fn live_pressure_band(value: f64, threshold: f64) -> ThresholdBand {
    if !value.is_finite() || threshold <= 0.0 {
        ThresholdBand::Green
    } else if value >= threshold {
        ThresholdBand::Red
    } else if value >= threshold * 0.75 {
        ThresholdBand::Amber
    } else {
        ThresholdBand::Green
    }
}

/// What a writer may change of the machine-wide cap: an absent field stays as it is.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalCapPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<CapMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub budget_share: Option<f64>,
    /// Free memory a new check needs before it is spawned; `0` switches that brake off.
    #[serde(rename = "checksMemFloorGB", skip_serializing_if = "Option::is_none")]
    pub checks_mem_floor_gb: Option<f64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_explicit_opt_in_changes_the_mode() {
        assert_eq!(cap_mode(None), CapMode::Count);
        assert_eq!(cap_mode(Some("count")), CapMode::Count);
        assert_eq!(cap_mode(Some("resource")), CapMode::Count);
        assert_eq!(cap_mode(Some("resources")), CapMode::Resources);
    }

    #[test]
    fn the_colour_comes_from_the_budget() {
        assert_eq!(live_pressure_band(2.0, 9.6), ThresholdBand::Green);
        assert_eq!(live_pressure_band(7.5, 9.6), ThresholdBand::Amber);
        assert_eq!(live_pressure_band(9.6, 9.6), ThresholdBand::Red);
        assert_eq!(live_pressure_band(5.0, 0.0), ThresholdBand::Green);
        assert_eq!(live_pressure_band(f64::NAN, 9.6), ThresholdBand::Green);
    }
}
