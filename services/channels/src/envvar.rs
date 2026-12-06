//! Environment variables with a neutral prefix and a legacy alias.
//!
//! Every setting is read as `CHANNELS_<NAME>` first and, when absent, as the legacy `JARVIS_<NAME>`.
//! Callers pass the legacy name; the neutral one is derived (`JARVIS_CHANNELS_HOME` -> `CHANNELS_HOME`).

use std::env::VarError;
use std::ffi::OsString;

const LEGACY: &str = "JARVIS_";
const NEUTRAL: &str = "CHANNELS_";

/// The neutral twin of a legacy name; a name that does not carry the legacy prefix is returned as is.
pub fn neutral(legacy: &str) -> String {
    match legacy.strip_prefix(LEGACY) {
        Some(rest) if rest.starts_with(NEUTRAL) => rest.to_string(),
        Some(rest) => format!("{NEUTRAL}{rest}"),
        None => legacy.to_string(),
    }
}

/// `std::env::var` that prefers the neutral name and falls back to the legacy one.
pub fn var(legacy: &str) -> Result<String, VarError> {
    std::env::var(neutral(legacy)).or_else(|_| std::env::var(legacy))
}

/// `std::env::var_os` with the same alias rule.
pub fn var_os(legacy: &str) -> Option<OsString> {
    std::env::var_os(neutral(legacy)).or_else(|| std::env::var_os(legacy))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_neutral_names() {
        assert_eq!(neutral("JARVIS_TURN_ID"), "CHANNELS_TURN_ID");
        assert_eq!(neutral("JARVIS_CHANNELS_HOME"), "CHANNELS_HOME");
        assert_eq!(neutral("HOME"), "HOME");
    }

    #[test]
    fn neutral_wins_over_legacy() {
        // SAFETY: names are unique to this test, no other thread reads them.
        unsafe {
            std::env::set_var("JARVIS_ALIAS_PROBE", "legacy");
            assert_eq!(var("JARVIS_ALIAS_PROBE").unwrap(), "legacy");
            std::env::set_var("CHANNELS_ALIAS_PROBE", "neutral");
            assert_eq!(var("JARVIS_ALIAS_PROBE").unwrap(), "neutral");
            std::env::remove_var("JARVIS_ALIAS_PROBE");
            std::env::remove_var("CHANNELS_ALIAS_PROBE");
        }
        assert!(var("JARVIS_ALIAS_PROBE").is_err());
    }
}
