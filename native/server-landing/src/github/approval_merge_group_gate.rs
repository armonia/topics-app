//! The approval asks the merge queue first.
//!
//! A branch the queue already saw fail, unchanged since, is refused with the
//! specs and the run. `force` overrides that refusal ONLY. Skipped e2e on a
//! `client/src` change never blocks: it is written on the card.

use std::sync::Arc;

use serde_json::json;

use super::approval_merge_group::{read_approval_ci, MergeGroupRed};
use super::land_gate::Refusal;
use super::text::filled;
use crate::ports::{ApprovalBoard, CardNote, Cards, GithubPulls, Runner};

pub const MERGE_GROUP_RED_CODE: &str = "merge_group_red";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ApprovalCiVerdict {
    pub refusal: Option<Refusal>,
    pub warning: Option<String>,
    /// The red was overridden: a pull request the queue threw out goes back in.
    pub queue_red_forced: bool,
}

pub fn merge_group_refusal(red: &MergeGroupRed) -> String {
    let what = if red.tests.is_empty() {
        format!("job {}, step \"{}\"", red.job, red.step)
    } else {
        let named = |t: &super::approval_merge_group::FailedTest| match t
            .title
            .as_deref()
            .filter(|t| !t.is_empty())
        {
            Some(title) => format!("{} › {title}", t.file),
            None => t.file.clone(),
        };
        red.tests.iter().map(named).collect::<Vec<_>>().join("\n")
    };
    format!(
        "La PR #{} è già caduta nella merge queue su questo stesso ramo (job {}):\n{what}\nrun: {}\nServe un commit che lo corregga; per approvare comunque e rimettere la PR in coda, ripeti con force.", // allow-italian: shown to the person approving
        red.pr, red.job, red.url
    )
}

pub fn skipped_e2e_warning(pr: u64) -> String {
    format!("La PR #{pr} tocca client/src e la sua CI ha saltato gli e2e: «controlli verdi» non li comprende, girano per la prima volta nella merge queue.")
    // allow-italian: line shown on the board
}

/// The gate itself; `force` is `force === true` of the request.
pub struct ApprovalCiGate {
    pub cards: Arc<dyn Cards>,
    pub board: Arc<dyn ApprovalBoard>,
    pub runner: Arc<dyn Runner>,
    pub github: Arc<dyn GithubPulls>,
}

impl ApprovalCiGate {
    pub fn check(&self, project_id: &str, task_id: &str, force: bool) -> ApprovalCiVerdict {
        let clear = ApprovalCiVerdict::default();
        // Whatever the column: the land quick replies are drawn outside review too.
        let Some(card) = self.cards.card(task_id, Some(project_id)) else {
            return clear;
        };
        let Some(branch) = card.text("deliveryBranch").filter(|b| !b.is_empty()) else {
            return clear;
        };
        if self.board.landed_on_main(&card) {
            return clear;
        }
        let Some(cwd) = self.board.repo_path(project_id).filter(|p| !p.is_empty()) else {
            return clear;
        };
        let facts = read_approval_ci(
            &*self.runner,
            &|cwd| self.github.repo(cwd),
            &cwd,
            branch,
            filled(card.text("deliveryCommit")),
        );
        if let (Some(red), false) = (&facts.red, force) {
            let body = json!({ "error": merge_group_refusal(red), "code": MERGE_GROUP_RED_CODE, "pr": red.pr, "run": red.url, "job": red.job, "tests": red.tests });
            return ApprovalCiVerdict {
                refusal: Some(Refusal { status: 409, body }),
                ..clear
            };
        }
        let queue_red_forced = facts.red.is_some();
        if queue_red_forced {
            self.board.mark_approved_over_red(task_id);
        }
        let warning = facts.e2e_skipped_pr.map(skipped_e2e_warning);
        if let Some(warning) = &warning {
            let note = CardNote {
                task_id,
                author: "system",
                kind: Some("service"),
                project_id: Some(project_id),
                origin: None,
                content: warning,
            };
            match self.cards.add_comment(&note) {
                Ok(()) => {
                    if let Some(card) = self.cards.card(task_id, Some(project_id)) {
                        self.cards.publish(project_id, &card);
                    }
                }
                Err(why) => eprintln!("[review] skipped-e2e line not written on {task_id}: {why}"),
            }
        }
        ApprovalCiVerdict {
            refusal: None,
            warning,
            queue_red_forced,
        }
    }
}
