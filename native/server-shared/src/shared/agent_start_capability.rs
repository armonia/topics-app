//! `shared/agent-start-capability.ts`: the persisted capability fields.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::shared::types::wire_enum;

wire_enum! {
    AgentStartSubjectType {
        Device = "device",
        Person = "person",
        Org = "org",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStartCapabilityContract {
    pub id: String,
    pub subject_type: AgentStartSubjectType,
    pub subject_id: String,
    pub project_id: String,
    pub machine_id: String,
    pub machine_name: Option<String>,
    pub repository_key: String,
    pub model: String,
    pub effort: String,
    pub max_duration_minutes: f64,
    /// Always 1.
    pub max_attempts: f64,
    /// Always 1.
    pub fanout: f64,
    pub granted_by_person_id: String,
    pub granted_at: f64,
    pub expires_at: Option<f64>,
    pub revoked_at: Option<f64>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}
