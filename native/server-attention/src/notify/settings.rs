//! `server/services/attention-settings.ts`, on the settings object as
//! `getAppSettings` gives it.

use serde_json::{Map, Value};

use super::text;
use crate::ports::FinishedPhrases;

/// What the badges count.
pub fn resolve_dock_count(settings: &Map<String, Value>) -> &'static str {
    match settings.get("dockCount").and_then(Value::as_str) {
        Some("needs-you") => "needs-you",
        _ => "lit",
    }
}

/// Hours after which a finished subject becomes seen; 0 = never.
pub fn resolve_finished_seen_after_hours(settings: &Map<String, Value>) -> f64 {
    settings.get("finishedSeenAfterHours").and_then(Value::as_f64).filter(|n| n.is_finite() && *n > 0.0).unwrap_or(0.0)
}

/// The phrases that mark a chat as done: the defaults when unset, none on `off`.
pub fn resolve_finished_session_phrases(phrases: &dyn FinishedPhrases, settings: &Map<String, Value>) -> Result<Vec<String>, String> {
    match settings.get("finishedSessionPhrases") {
        None | Some(Value::Null) => Ok(phrases.default_phrases()),
        Some(Value::String(raw)) if text::trim(raw).to_lowercase() == "off" => Ok(Vec::new()),
        Some(Value::String(raw)) => Ok(phrases.parse_phrases(raw)),
        Some(_) => Err("raw.trim is not a function".into()),
    }
}
