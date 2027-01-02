//! `shared/agents-health.ts`: a health problem and a registry issue.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::shared::types::wire_enum;

wire_enum! {
    HealthSeverity {
        Error = "error",
        Warning = "warning",
    }
}

wire_enum! {
    HealthSection {
        Jobs = "jobs",
        Chats = "chats",
        Harness = "harness",
        Memory = "memory",
        Tools = "tools",
        Identity = "identity",
        Rules = "rules",
        Projects = "projects",
        Notifications = "notifications",
        Board = "board",
        Performance = "performance",
    }
}

wire_enum! {
    RegistryIssueType {
        SourceContradiction = "source-contradiction",
        JobWithoutAgent = "job-without-agent",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthDestination {
    pub section: HealthSection,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "ref")]
    pub r#ref: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `type` is the generic parameter of the TypeScript, a string by default.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct HealthProblem {
    pub id: String,
    #[serde(rename = "type")]
    pub r#type: String,
    pub severity: HealthSeverity,
    pub sentence: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vars: Option<IndexMap<String, String>>,
    pub destination: HealthDestination,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RegistryJob {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RegistryIssue {
    pub agent: Option<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "type")]
    pub r#type: Option<RegistryIssueType>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "ref")]
    pub r#ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sources: Option<(String, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jobs: Option<Vec<RegistryJob>>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}
