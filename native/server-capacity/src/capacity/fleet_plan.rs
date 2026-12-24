//! What a card is expected to take on a machine of the fleet, in MB.

use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CardWorkKind {
    Native,
    Cli,
    Heavy,
}

/// A card waiting on a full machine this long may be taken by another one.
pub const STEAL_AFTER_MS: f64 = 600_000.0;
/// After a steal, the machine it left is skipped this long.
pub const STEAL_SKIP_MS: f64 = 1_800_000.0;
/// A measured peak below this is a probe that saw nothing.
pub const MIN_MEASURED_MB: f64 = 64.0;

pub fn work_kind_mb(kind: CardWorkKind) -> f64 {
    match kind {
        CardWorkKind::Native => 1024.0,
        CardWorkKind::Cli => 4096.0,
        CardWorkKind::Heavy => 6144.0,
    }
}

/// The measured peak when there is one, else the price of the kind.
pub fn predict_card_mb(kind: CardWorkKind, measured_peak_mb: Option<f64>) -> f64 {
    match super::num::finite(measured_peak_mb) {
        Some(measured) if measured >= MIN_MEASURED_MB => measured.ceil(),
        _ => work_kind_mb(kind),
    }
}

pub fn work_kind_of(dispatch_weight: Option<&str>, native_engine: bool) -> CardWorkKind {
    if dispatch_weight == Some("heavy") {
        CardWorkKind::Heavy
    } else if native_engine {
        CardWorkKind::Native
    } else {
        CardWorkKind::Cli
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_card_is_priced_by_its_peak_or_by_its_kind() {
        assert_eq!(predict_card_mb(CardWorkKind::Cli, Some(700.2)), 701.0);
        assert_eq!(predict_card_mb(CardWorkKind::Cli, Some(64.0)), 64.0);
        for unread in [None, Some(63.9), Some(f64::NAN), Some(f64::INFINITY)] {
            assert_eq!(predict_card_mb(CardWorkKind::Native, unread), 1024.0);
        }
    }

    #[test]
    fn a_heavy_card_is_heavy_on_any_engine() {
        assert_eq!(work_kind_of(Some("heavy"), true), CardWorkKind::Heavy);
        assert_eq!(work_kind_of(Some("light"), true), CardWorkKind::Native);
        assert_eq!(work_kind_of(None, false), CardWorkKind::Cli);
    }
}
