//! `shared/live-work.ts`: what a chat has at work now.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::background_work::ListenAddress;

pub const LIVE_WORK_ENDED_TTL_MS: i64 = 60_000;

/// "working", "waiting", "awaiting" or "ended".
pub type LiveAgentState = String;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkWeight {
    pub used_tokens: Option<f64>,
    pub window_tokens: Option<f64>,
    pub estimated: bool,
    pub billable_tokens: f64,
    pub cache_read_tokens: f64,
    pub cost_cents: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LiveAgentRow {
    pub kind: String,
    pub id: String,
    pub name: String,
    pub runtime: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_key: Option<String>,
    pub state: LiveAgentState,
    pub preview: String,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gone_in_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weight: Option<WorkWeight>,
    /// The estimate it left with; read against the time since `started_at`, waits included.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimate: Option<topics_server_core::estimate::EstimatePlan>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveCommandRow {
    pub kind: String,
    pub id: String,
    pub name: String,
    pub command: String,
    pub preview: String,
    pub started_at: String,
    pub listen: Vec<ListenAddress>,
    pub wakes: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum LiveWorkRow {
    Command(LiveCommandRow),
    Agent(Box<LiveAgentRow>),
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct LiveWork {
    pub rows: Vec<LiveWorkRow>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChildAgentRow {
    #[serde(flatten)]
    pub row: LiveAgentRow,
    #[serde(default)]
    pub parent_topic_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct LiveChildren {
    pub agents: Vec<ChildAgentRow>,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentsAtWork {
    pub at_work: usize,
    pub via_children: usize,
}

pub fn agents_at_work_under(agents: &[ChildAgentRow], topic_id: &str) -> usize {
    agents_at_work_breakdown(agents, topic_id).at_work
}

pub fn agents_at_work_breakdown(agents: &[ChildAgentRow], topic_id: &str) -> AgentsAtWork {
    let mut by_parent: HashMap<&str, Vec<&ChildAgentRow>> = HashMap::new();
    for a in agents.iter().filter(|a| a.row.state != "ended") {
        by_parent.entry(a.parent_topic_id.as_str()).or_default().push(a);
    }
    let mut stack: Vec<(&ChildAgentRow, usize, &str)> =
        by_parent.get(topic_id).map(Vec::as_slice).unwrap_or_default().iter().map(|a| (*a, 1, a.row.id.as_str())).collect();
    let (mut at_work, mut nested) = (0, false);
    let mut carriers = HashSet::new();
    let mut seen = HashSet::from([topic_id]);
    while let Some((a, depth, root)) = stack.pop() {
        if !seen.insert(a.row.id.as_str()) {
            continue;
        }
        if a.row.state == "working" {
            at_work += 1;
            carriers.insert(root);
            nested |= depth > 1;
        }
        for c in by_parent.get(a.row.id.as_str()).map(Vec::as_slice).unwrap_or_default() {
            stack.push((c, depth + 1, root));
        }
    }
    AgentsAtWork { at_work, via_children: if nested { carriers.len() } else { 0 } }
}
