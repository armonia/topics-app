//! What the merge queue says before an approval or a land asked by a person
//! (`approval-merge-group-gate.ts` of `createApprovalCiGate`), and the card as
//! the gates of `server-landing` read and annotate it.

use std::sync::Arc;

use serde_json::json;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::Ctx;
use topics_server_landing::github::approval_merge_group_gate::{ApprovalCiGate, ApprovalCiVerdict};
use topics_server_landing::history::delivery_branch_ref::DeliveryBranchDeps;
use topics_server_landing::ports::{ApprovalBoard, Card, CardNote, Cards};
use topics_server_tasks::AddCommentArgs;

use super::{LandingDesk, LandingHost};
use crate::wire::tasks::Board;

/// The board as the gates of a land ask for it.
pub(crate) struct BoardCards {
    pub(crate) board: Arc<Board>,
    pub(crate) events: Ctx,
}

impl Cards for BoardCards {
    fn card(&self, task_id: &str, project_id: Option<&str>) -> Option<Card> {
        let found = self.board.read(|svc| svc.get(task_id, project_id)).map_err(|e| eprintln!("[land-gate] card {task_id}: {}", e.message)).ok()??;
        serde_json::to_value(found.task).ok().map(Card)
    }

    fn add_comment(&self, note: &CardNote<'_>) -> Result<(), String> {
        let args = AddCommentArgs {
            task_id: note.task_id.into(),
            author: note.author.into(),
            content: note.content.into(),
            kind: note.kind.map(str::to_string),
            project_id: note.project_id.map(str::to_string),
            origin: note.origin.map(str::to_string),
            ..Default::default()
        };
        self.board.write(move |svc| svc.add_comment(&args)).map(drop).map_err(|e| e.message)
    }

    fn publish(&self, project_id: &str, card: &Card) {
        self.events.events.publish(json!({ "type": "task:updated", "projectId": project_id, "task": card.0 }));
    }
}

impl ApprovalBoard for LandingHost {
    /// `landedOnMain`: landed, and somebody saw it on main.
    fn landed_on_main(&self, card: &Card) -> bool {
        if card.0["landingState"] != "landed" {
            return false;
        }
        let Some(id) = card.0["id"].as_str() else { return false };
        self.read(|db| db.query_row("SELECT landing_witnessed FROM tasks WHERE id = ?1", [id], |r| r.get::<_, Option<i64>>(0)).optional())
            .is_ok_and(|w| w.flatten() == Some(1))
    }

    fn repo_path(&self, project_id: &str) -> Option<String> {
        self.board_repo_path(project_id)
    }

    fn mark_approved_over_red(&self, task_id: &str) {
        let marked = self.board().map_err(|t| t.0).and_then(|board| super::records::path_mark(&board, task_id, "approved_over_red"));
        if let Err(why) = marked {
            eprintln!("[land-gate] {task_id}: approval over red not written: {why}");
        }
    }
}

impl LandingDesk {
    /// The merge queue's answer about this card's branch. An error means the
    /// question could not be asked at all, and nothing may land.
    pub(crate) fn approval_gate(&self, project_id: &str, task_id: &str, force: bool) -> Result<ApprovalCiVerdict, String> {
        let board = self.host.board().map_err(|t| t.0)?;
        let gate = ApprovalCiGate {
            cards: Arc::new(BoardCards { board, events: self.host.ctx.clone() }),
            board: Arc::new(self.host.clone()),
            runner: self.host.runner.clone(),
            github: Arc::new(self.host.github()),
        };
        Ok(gate.check(project_id, task_id, force))
    }

    /// Why a land of this card would be refused at the desk, before anything is written.
    pub(crate) fn land_blocker(&self, task_id: &str) -> Option<String> {
        self.land_refusal(task_id)
    }
}
