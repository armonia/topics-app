//! `shared/consumption-tree.ts`: the machine's load as a tree, on the wire.
//! One row shape at every depth; `None` means NOT MEASURED, never zero.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum NodeState {
    Working,
    Waiting,
    Queued,
    Idle,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct QueueReason {
    /// `check-slot`, `memory` or `node`.
    pub code: &'static str,
    pub position: Option<usize>,
}

/// What the row opens and stops.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeOpen {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub card_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub board_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumptionNode {
    /// Stable across readings.
    pub id: String,
    pub kind: &'static str,
    /// A proper name; `None` when the kind says it all.
    pub title: Option<String>,
    /// A command's whole line, as the process table has it. Only for the server's
    /// own reading: it may carry a secret, so it is never sent.
    #[serde(skip)]
    pub line: Option<String>,
    /// % of the whole machine.
    pub cpu_pct: Option<f64>,
    #[serde(rename = "memMB")]
    pub mem_mb: Option<f64>,
    pub started_at: Option<f64>,
    pub state: Option<NodeState>,
    pub reason: Option<QueueReason>,
    /// Points of the weekly quota spent in the last 24 h, in %.
    pub quota_pct: Option<f64>,
    /// `cloud` or `pc`: shown under its session, never added to this machine.
    pub elsewhere: Option<&'static str>,
    pub count: Option<usize>,
    pub open: Option<NodeOpen>,
    pub children: Vec<ConsumptionNode>,
}

impl ConsumptionNode {
    pub fn new(id: impl Into<String>, kind: &'static str) -> Self {
        Self {
            id: id.into(),
            kind,
            title: None,
            line: None,
            cpu_pct: None,
            mem_mb: None,
            started_at: None,
            state: None,
            reason: None,
            quota_pct: None,
            elsewhere: None,
            count: None,
            open: None,
            children: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumptionTreeAnswer {
    pub at: i64,
    /// The seconds the CPU was measured over; `None` on a first reading.
    pub window_s: Option<f64>,
    pub root: Option<ConsumptionNode>,
    /// How far the raw readings added up past the measured total.
    pub over_pct: Option<f64>,
}
