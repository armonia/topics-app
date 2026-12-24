//! `shared/agent-owned.ts`: a chat no person opened.

use serde::{Deserialize, Serialize};

use crate::shared::types::Topic;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOwnershipFields {
    pub subagent_of: Option<String>,
    pub parent_id: Option<String>,
    pub mcp_policy: Option<String>,
}

impl From<&Topic> for AgentOwnershipFields {
    fn from(topic: &Topic) -> Self {
        AgentOwnershipFields {
            subagent_of: topic.subagent_of.clone(),
            parent_id: topic.parent_id.clone(),
            mcp_policy: topic.mcp_policy.clone().flatten(),
        }
    }
}

pub fn is_agent_owned_topic(topic: Option<&AgentOwnershipFields>) -> bool {
    let set = |v: &Option<String>| v.as_deref().is_some_and(|v| !v.is_empty());
    topic.is_some_and(|t| set(&t.subagent_of) || set(&t.parent_id) || t.mcp_policy.as_deref() == Some("bridge-only"))
}
