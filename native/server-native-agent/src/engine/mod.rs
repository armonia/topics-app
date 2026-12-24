//! The turn loop, compaction and the history it works on.

use crate::api::AgentMessage;

pub const DROPPED: &str = "[risultato rimosso per fare spazio: la conversazione era troppo lunga]"; // allow-italian: text the model reads

pub fn estimate_tokens(_messages: &[AgentMessage], _chars_per_token: Option<f64>) -> u64 {
    0
}

pub fn compact_to_budget(messages: &[AgentMessage], _budget_tokens: u64) -> Vec<AgentMessage> {
    messages.to_vec()
}

pub async fn run_agent_turn() {}
