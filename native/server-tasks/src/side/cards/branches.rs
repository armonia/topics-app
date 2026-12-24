//! `server/services/card-own-branches.ts`: the branches that are a card's own.

use serde::Deserialize;

fn unique<'a>(names: impl Iterator<Item = &'a Option<String>>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for name in names.flatten().filter(|n| !n.is_empty()) {
        if !out.contains(name) {
            out.push(name.clone());
        }
    }
    out
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CardBranches {
    pub delivery_branch: Option<String>,
    pub prior_branch: Option<String>,
    pub past_delivery_branches: Option<Vec<String>>,
    pub assigned_topic_id: Option<String>,
    pub chat_id: Option<String>,
}

pub struct OwnBranchWiring<'a> {
    pub card: Option<CardBranches>,
    pub attempt_branches: Vec<Option<String>>,
    pub worktree_branch: Option<String>,
    pub session_key_of_topic: &'a dyn Fn(&str) -> Option<String>,
    pub child_branches_of: &'a dyn Fn(&str) -> Vec<Option<String>>,
}

pub fn card_own_branches_of(wiring: OwnBranchWiring) -> Vec<String> {
    let task = wiring.card.unwrap_or_default();
    let keys: Vec<Option<String>> = [&task.assigned_topic_id, &task.chat_id]
        .into_iter()
        .map(|id| id.as_deref().filter(|i| !i.is_empty()).and_then(wiring.session_key_of_topic))
        .collect();
    let children: Vec<Option<String>> = unique(keys.iter()).iter().flat_map(|k| (wiring.child_branches_of)(k)).collect();
    let past: Vec<Option<String>> = task.past_delivery_branches.unwrap_or_default().into_iter().map(Some).collect();
    let delivery = [task.delivery_branch, task.prior_branch];
    unique(wiring.attempt_branches.iter().chain(&delivery).chain(&past).chain(std::iter::once(&wiring.worktree_branch)).chain(&children))
}
