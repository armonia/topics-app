//! `server/services/worktree-cap.ts`: which worktrees go first over the cap.
//! Only an order: what may be removed is still decided by the sweep.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapRow {
    pub id: String,
    pub project_id: String,
    pub created_at_ms: i64,
    /// `pending`, `ready` or `error`.
    pub status: String,
    pub in_root: bool,
    /// A live turn, a session inside or a card at work: never touched.
    pub exempt: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapPlan {
    pub project_id: String,
    pub count: usize,
    pub max: usize,
    pub excess: usize,
    /// To slim first, the oldest first.
    pub slim: Vec<String>,
    /// To try to remove, the oldest first, until `excess` are gone.
    pub reap: Vec<String>,
}

pub fn plan_over_cap(rows: &[CapRow], max: usize) -> Vec<CapPlan> {
    let mut by_project: BTreeMap<&str, Vec<&CapRow>> = BTreeMap::new();
    for row in rows.iter().filter(|r| r.in_root && r.status != "error") {
        by_project.entry(&row.project_id).or_default().push(row);
    }
    let mut plans: Vec<CapPlan> = by_project
        .into_iter()
        .filter(|(_, list)| list.len() > max)
        .map(|(project_id, mut list)| {
            let count = list.len();
            list.retain(|r| !r.exempt && r.status == "ready");
            list.sort_by(|a, b| (a.created_at_ms, &a.id).cmp(&(b.created_at_ms, &b.id)));
            let candidates: Vec<String> = list.into_iter().map(|r| r.id.clone()).collect();
            CapPlan { project_id: project_id.to_owned(), count, max, excess: count - max, slim: candidates.clone(), reap: candidates }
        })
        .collect();
    // A stable sort over the order of the project ids.
    plans.sort_by_key(|plan| std::cmp::Reverse(plan.excess));
    plans
}
