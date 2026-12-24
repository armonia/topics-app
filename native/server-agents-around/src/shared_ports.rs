//! The ports of this crate that `server-shared` answers by itself: what a
//! neighbour hands to the gates, stores and grammars of this crate. The others
//! (cards, git, paid runtimes, screenshots) belong to the owner of that state.

use std::io;
use std::path::Path;

use serde_json::Value;
use topics_server_shared::api::process_env;
use topics_server_shared::server::{atomic_write, device_time_zone};
use topics_server_shared::services::app_settings::AppSettings;
use topics_server_shared::shared::{created_by, direct_endpoints, free_models, project_family};

use crate::ports::{AgentAuth, AtomicWrite, CreatedByGrammar, EndpointValidation, FreeGateOutcome, FreeModelRules, MergeModes, WallClock};
use crate::services::free_gate::FreeGateVerdict;

/// The shared rules.
pub struct SharedRules;

impl AtomicWrite for SharedRules {
    fn write_file_atomic(&self, path: &Path, data: &[u8], mode: u32) -> io::Result<()> {
        atomic_write::write_file_atomic(path, data, Some(mode))
    }
}

impl EndpointValidation for SharedRules {
    fn validate(&self, input: &Value) -> Option<Value> {
        match direct_endpoints::validate_direct_endpoint(input) {
            direct_endpoints::ValidationResult::Ok { value, .. } => serde_json::to_value(value).ok(),
            _ => None,
        }
    }
}

impl CreatedByGrammar for SharedRules {
    fn parse_created_by(&self, value: &str) -> Option<String> {
        created_by::parse_created_by(&Value::from(value))
    }
    fn human(&self) -> String {
        created_by::CREATED_BY_HUMAN.into()
    }
    fn api_caller(&self) -> String {
        created_by::API_CALLER_CREATED_BY.into()
    }
}

/// The hard gate of the agent routes: the daemon token, read on every call.
/// Headers as `(name, value)` in wire order.
pub fn authorized<'a>(headers: impl IntoIterator<Item = (&'a str, &'a [u8])>, topics_home: &str) -> bool {
    topics_server_shared::server::agent_auth::agent_auth_ok(&topics_gate::Headers::from_wire(headers), topics_home)
}

impl AgentAuth for SharedRules {
    fn agent_auth_ok(&self, headers: &[(String, String)]) -> bool {
        let pairs = headers.iter().map(|(name, value)| (name.as_str(), value.as_bytes()));
        authorized(pairs, &topics_server_core::dirs::topics_home().to_string_lossy())
    }
}

impl MergeModes for SharedRules {
    fn is_merge_mode(&self, value: &str) -> bool {
        project_family::is_merge_mode(&Value::from(value))
    }
}

/// The user's wall clock, in the zone of the settings.
pub struct SettingsClock<'a>(pub &'a AppSettings);

impl WallClock for SettingsClock<'_> {
    fn next_wall_clock_after(&self, after_ms: f64, minutes_of_day: u32) -> f64 {
        let zone = device_time_zone::device_time_zone(self.0, &process_env());
        device_time_zone::next_wall_clock_after(after_ms as i64, i64::from(minutes_of_day), &zone).map_or(f64::NAN, |ms| ms as f64)
    }
}

impl FreeModelRules for SharedRules {
    fn is_free_task_model(&self, model: Option<&str>) -> bool {
        free_models::is_free_task_model(model)
    }
    fn count_free_gate_rejections(&self, comments: &[Option<String>]) -> usize {
        free_models::count_free_gate_rejections(comments.iter().map(Option::as_deref))
    }
    /// The gate asks only once the checks passed (`checksOk: true` of Bun).
    fn free_gate_outcome(&self, verifier: Option<&FreeGateVerdict>, prior_rejections: usize) -> FreeGateOutcome {
        let verifier = verifier.map(|v| free_models::FreeVerifier { approve: v.approve, reason: Some(v.reason.clone()) });
        let out = free_models::free_gate_outcome(&free_models::FreeGateArgs { checks_ok: true, verifier, prior_rejections: prior_rejections as f64 });
        FreeGateOutcome { pass: out.pass, comments: out.comments, fallback_model: out.fallback_model }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_shared_rules_answer_the_ports() {
        let rules = SharedRules;
        assert!(rules.is_merge_mode("accorpa") && !rules.is_merge_mode("auto"));
        assert_eq!(rules.parse_created_by("human").as_deref(), Some("human"));
        assert!(rules.validate(&json!({ "id": "x" })).is_none());
        let out = rules.free_gate_outcome(Some(&FreeGateVerdict { approve: true, reason: String::new() }), 0);
        assert!(out.pass);
    }
}
