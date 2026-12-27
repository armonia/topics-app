//! Which branch a land publishes, and where.

use serde::{Deserialize, Serialize};

use super::text::filled;
use super::types::{LandSkipCode, TaskMergeTarget};
use crate::ports::{Answer, CommitFacts, DeclaredDelivery};

/// The columns of a card that name its branches.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DeclaredTask {
    pub project_id: String,
    pub delivery_branch: Option<String>,
    pub prior_branch: Option<String>,
    pub past_delivery_branches: Option<Vec<String>>,
}

/// What the card says it delivered, when its agent is gone. Every branch it ever
/// carried is its own history, never another session's.
pub fn declared_delivery_for(
    commits: &dyn CommitFacts,
    task: &DeclaredTask,
    repo_path: Option<String>,
) -> Answer<DeclaredDelivery> {
    let branch = commits.carried_branch(
        task.delivery_branch.as_deref(),
        task.prior_branch.as_deref(),
    )?;
    let past = task
        .past_delivery_branches
        .iter()
        .flatten()
        .map(String::as_str);
    let mut own_refs: Vec<String> = Vec::new();
    for name in [
        task.delivery_branch.as_deref(),
        task.prior_branch.as_deref(),
    ]
    .into_iter()
    .flatten()
    .chain(past)
    {
        if let Some(name) = filled(Some(name)) {
            if commits.is_plain_branch(name)? && !own_refs.iter().any(|r| r == name) {
                own_refs.push(name.to_owned());
            }
        }
    }
    Ok(DeclaredDelivery {
        repo_path,
        branch,
        own_refs,
    })
}

/// The branch of a land, or why there is none.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct MergeTargetChoice {
    pub target: Option<TaskMergeTarget>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<LandSkipCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// The live worktree, else the branch the card declares: an agent is released
/// all the time, and its branch must still land.
pub fn choose_merge_target(
    live: Option<TaskMergeTarget>,
    declared: Option<&DeclaredDelivery>,
    default_branch: &dyn Fn(&str) -> Answer<String>,
) -> Answer<MergeTargetChoice> {
    let none = |code, reason: String| MergeTargetChoice {
        code: Some(code),
        reason: Some(reason),
        ..MergeTargetChoice::default()
    };
    if live.is_some() {
        return Ok(MergeTargetChoice {
            target: live,
            via: Some("worktree"),
            ..MergeTargetChoice::default()
        });
    }
    let Some(branch) = declared.and_then(|d| filled(d.branch.as_deref())) else {
        return Ok(none(
            LandSkipCode::NoBranch,
            "la card non ha un worktree e non dichiara un ramo di consegna: non c'è niente da atterrare (girata in-place, o mai dispatchata)".into(), // allow-italian: shown on the card
        ));
    };
    let Some(repo_path) = declared.and_then(|d| filled(d.repo_path.as_deref())) else {
        return Ok(none(
            LandSkipCode::RepoUnresolved,
            format!("la card consegna il ramo `{branch}` ma non si trova il checkout del suo progetto: il ramo NON è su main"), // allow-italian: shown on the card
        ));
    };
    let target = TaskMergeTarget {
        repo_path: repo_path.to_owned(),
        branch: branch.to_owned(),
        default_branch: default_branch(repo_path)?,
    };
    Ok(MergeTargetChoice {
        target: Some(target),
        via: Some("delivery"),
        ..MergeTargetChoice::default()
    })
}
