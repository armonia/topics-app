//! `shared/grouping-parent.ts`: a backlog card a person only groups others under.

#[derive(Clone, Debug, Default, serde::Deserialize)]
pub struct GroupingParentFields {
    pub status: String,
    #[serde(default)]
    pub dispatch_attempts: Option<f64>,
    #[serde(default)]
    pub in_progress_at: Option<String>,
    #[serde(default)]
    pub delivered_by: Option<String>,
    #[serde(default)]
    pub delivered_reason: Option<String>,
    #[serde(default)]
    pub dispatch_state: Option<String>,
}

pub fn is_grouping_parent(t: &GroupingParentFields, open_children: i64) -> bool {
    let asked_by_rake = t.delivered_reason.as_deref() == Some("parked_children");
    open_children > 0
        && t.status == "backlog"
        && t.dispatch_attempts.unwrap_or(0.0) == 0.0
        && t.in_progress_at.is_none()
        && (t.delivered_by.is_none() || asked_by_rake)
        && t.dispatch_state.as_deref().is_none_or(|s| s == "needs_input" && asked_by_rake)
}
