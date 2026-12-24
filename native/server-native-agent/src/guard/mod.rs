//! What a tool may do on this machine, and the guards against deletions.

use serde_json::{Map, Value};

use crate::api::AutonomyLevel;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolDecision {
    Allow,
    Deny { reason: String },
}

/// What this turn may remove or overwrite beyond the generic temp exception.
#[derive(Debug, Clone, Default)]
pub struct TurnScope {
    pub temp_dir: Option<String>,
    pub created_paths: std::collections::HashSet<String>,
    /// The `bash` call's own cwd, to resolve a relative `rm` target against.
    pub cwd: Option<String>,
    /// The checkout the production server runs from.
    pub live_checkout: Option<String>,
}

pub fn decide(_tool: &str, _input: &Map<String, Value>, _level: AutonomyLevel, _scope: Option<&TurnScope>) -> ToolDecision {
    // Closed until the port lands.
    ToolDecision::Deny { reason: "not ported yet".into() }
}
