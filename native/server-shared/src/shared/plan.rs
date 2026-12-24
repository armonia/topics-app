//! `shared/plan.ts`: the shapes of `/api/plan`. A `status` is a `TaskStatus`.

use std::collections::BTreeMap;

pub const PLAN_SOURCE_KINDS: [&str; 7] = ["topic", "pr", "branch", "commit", "check", "cron", "other"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanSignal {
    Duplicate,
    DeliveredButOpen,
    NoOwner,
    Stale,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlanSourceKind {
    Topic,
    Pr,
    Branch,
    Commit,
    Check,
    Cron,
    Other,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanSource {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub kind: PlanSourceKind,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic_id: Option<Option<String>>,
    pub implicit: bool,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanCard {
    pub id: String,
    pub text: String,
    pub status: String,
    pub stage: Option<String>,
    pub dispatch_state: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub grouping: bool,
    pub project_id: String,
    pub assigned_topic_id: Option<String>,
    pub origin_topic_id: Option<String>,
    pub updated_at: String,
    pub signals: Vec<PlanSignal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duplicate_of: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<PlanCard>>,
    pub sources: Vec<PlanSource>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PlanActivityState {
    Working,
    Review,
    Todo,
    Stale,
    Done,
    Empty,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct PlanActivity {
    pub state: PlanActivityState,
    pub count: i64,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanCounts {
    pub total: i64,
    pub done: i64,
    pub by_status: BTreeMap<String, i64>,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct PlanProgress {
    #[serde(flatten)]
    pub counts: PlanCounts,
    pub ratio: f64,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanMilestone {
    pub id: String,
    pub area_id: String,
    pub title: String,
    pub expected_result: Option<String>,
    pub completion_criteria: Option<String>,
    pub owner: Option<String>,
    pub status: String,
    pub target_date: Option<String>,
    pub position: f64,
    pub progress: PlanProgress,
    pub activity: PlanActivity,
    pub signals: Vec<PlanSignal>,
    pub sources: Vec<PlanSource>,
    pub tasks: Vec<PlanCard>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanArea {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub position: f64,
    pub progress: PlanProgress,
    pub milestones: Vec<PlanMilestone>,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct PlanUnplaced {
    pub progress: PlanProgress,
    pub tasks: Vec<PlanCard>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanProject {
    pub project_id: String,
    pub name: String,
    pub path: Option<String>,
    pub open_count: i64,
    pub open_sub_count: i64,
    pub progress: PlanProgress,
    pub activity: PlanActivity,
    pub areas: Vec<PlanArea>,
    pub unplaced: PlanUnplaced,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanTree {
    pub projects: Vec<PlanProject>,
    pub include_done: bool,
}
