//! `annotateDeliveryClaims` of `server-landing`: the verifier's note under a
//! delivery whose claims do not hold.

use std::sync::{Arc, Mutex, PoisonError};

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_landing::ports::{BoardRules, BoardWrite, BounceVerdict, NewComment, ReportRoots, StatusEvent, TaskBoard};
use topics_server_landing::records::{Records, UnpublishedQuestion};
use topics_server_tasks::ports::{Clock, WritePorts};
use topics_server_tasks::pure::{board_base, comment_author};
use topics_server_tasks::AddCommentArgs;

use super::around::not_wired;
use super::Board;
use crate::wire::landing::LandingDesk;

/// The part of the board the claim note touches. While the delivery is being
/// written it only collects; the late half (`writer`) writes by itself.
#[derive(Default)]
struct Slot {
    writer: Option<Arc<Board>>,
    dropped: Mutex<Vec<(String, String)>>,
    notes: Mutex<Vec<Value>>,
}

fn unused(what: &str) {
    not_wired(&format!("server-landing::TaskBoard::{what}"));
}

impl TaskBoard for Slot {
    fn write(&self, changes: &[BoardWrite<'_>]) -> Result<Vec<usize>, String> {
        for change in changes {
            let BoardWrite::DropNotes { task_id, prefix } = change else { return Err(not_wired("server-landing::BoardWrite")) };
            self.dropped.lock().unwrap_or_else(PoisonError::into_inner).push((task_id.to_string(), prefix.to_string()));
        }
        Ok(vec![0; changes.len()])
    }
    fn add_comment(&self, comment: &NewComment<'_>) -> Result<(), String> {
        let note = serde_json::to_value(comment).map_err(|e| e.to_string())?;
        let Some(board) = &self.writer else {
            self.notes.lock().unwrap_or_else(PoisonError::into_inner).push(note);
            return Ok(());
        };
        let args: AddCommentArgs = serde_json::from_value(note).map_err(|e| e.to_string())?;
        board.write(move |svc| svc.add_comment(&args)).map(drop).map_err(|e| e.to_string())
    }
    fn late_note_written(&self, id: &str, project_id: Option<&str>) {
        let Some(board) = &self.writer else { return };
        match board.read(|svc| svc.get(id, project_id)) {
            Ok(Some(found)) => board.app.ctx.events.publish(json!({ "type": "task:updated", "projectId": project_id, "task": found.task })),
            Ok(None) => {}
            Err(error) => eprintln!("[tasks] late delivery note: {error}"),
        }
    }
    fn rejected_previews(&self, raw: Option<&str>) -> Vec<String> {
        topics_server_review::api::evidence::rejected_paths(raw)
    }
    fn card(&self, _id: &str) -> Option<Value> {
        unused("card");
        None
    }
    fn card_with_counts(&self, _id: &str) -> Option<Value> {
        unused("card_with_counts");
        None
    }
    fn card_in_full(&self, _id: &str) -> Option<Value> {
        unused("card_in_full");
        None
    }
    fn log_status(&self, _event: &StatusEvent<'_>) {
        unused("log_status");
    }
    fn ask_parked_children(&self, _id: &str) -> Option<Value> {
        unused("ask_parked_children");
        None
    }
    fn has_active_children(&self, _id: &str) -> bool {
        unused("has_active_children");
        true
    }
    fn child_left_flight(&self, _parent: &str, _by: &str) {
        unused("child_left_flight");
    }
    fn release_waits_on(&self, _blocker: &str, _at: &str) {
        unused("release_waits_on");
    }
    fn cap_review_bounce(&self, _id: &str, _to: &str, _by: &str) -> Result<BounceVerdict, String> {
        Err(not_wired("server-landing::TaskBoard::cap_review_bounce"))
    }
    fn agent_ask_on_thread(&self, _id: &str) -> Option<String> {
        unused("agent_ask_on_thread");
        None
    }
    fn write_system_delivery_ask(&self, _id: &str, _ask: Option<&str>, _fallback: Option<&str>) {
        unused("write_system_delivery_ask");
    }
    fn promote_review_preview(&self, _id: &str) {
        unused("promote_review_preview");
    }
    fn ensure_delivery_sheet(&self, _id: &str) {
        unused("ensure_delivery_sheet");
    }
    fn duplicate_preview_of(&self, _id: &str, _preview: &str) -> Option<String> {
        unused("duplicate_preview_of");
        None
    }
    fn notifications_seen(&self, _id: &str) {
        unused("notifications_seen");
    }
}

struct Rules(String);

impl BoardRules for Rules {
    fn agent_author_sql(&self) -> &str {
        &self.0
    }
    fn status_event_enters(&self, content: &str, status: &str) -> bool {
        board_base::status_event_enters(content, status)
    }
    fn recorded_human(&self, by: &str) -> &'static str {
        if comment_author::recorded_actor("human", Some(by)) == "human" { "human" } else { "agent" }
    }
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool {
        board_base::is_agent_working(dispatch_state)
    }
    fn snapshot_columns(&self) -> &'static [&'static str] {
        &[]
    }
    fn is_delivery_sheet(&self, path: &str) -> bool {
        topics_server_shared::shared::media_kind::is_delivery_sheet_path(Some(path))
    }
    fn is_auto_preview(&self, path: &str) -> bool {
        topics_server_shared::shared::media_kind::is_auto_captured_preview(Some(path))
    }
    fn question_to_prose(&self, content: &str) -> String {
        content.to_string()
    }
}

/// Where a report is checked: committed rows, read on the side pool.
struct Roots(Board);

impl ReportRoots for Roots {
    fn root_for(&self, _task: &str, project: Option<&str>, topic: Option<&str>) -> Option<String> {
        self.0.repo_root_for(project, topic)
    }
    fn repo_roots(&self) -> Vec<String> {
        let mut roots = self.0.side(|c| Ok(self.0.known_project_paths(c))).unwrap_or_default();
        roots.retain(|p| std::path::Path::new(p).exists());
        roots
    }
    fn project_dirs(&self) -> Vec<String> {
        Vec::new()
    }
    fn server_root(&self) -> String {
        self.0.app.root.to_string_lossy().into_owned()
    }
}

impl Board {
    /// `unpublishedDelivery`, up to the point where git is asked.
    pub(in crate::wire) fn unpublished_question(&self, db: &Connection, task_id: &str, project_id: Option<&str>, summary: Option<&str>) -> Option<UnpublishedQuestion> {
        let slot = Slot::default();
        let rules = Rules(comment_author::agent_author_sql(Some("author")));
        let now = || self.now();
        let roots = Roots(self.detached());
        Records { db, board: &slot, rules: &rules, now: &now }.unpublished_question(task_id, project_id, summary, &roots)
    }

    /// The `addComment` arguments of the note, when git has nothing to say. A note
    /// that needs git is written later, on a thread of its own.
    pub(super) fn claim_notes(&self, db: &Connection, task_id: &str, project_id: Option<&str>) -> Vec<Value> {
        let slot = Slot::default();
        let rules = Rules(comment_author::agent_author_sql(Some("author")));
        let now = || self.now();
        let roots = Roots(self.detached());
        let late = Records { db, board: &slot, rules: &rules, now: &now }.annotate_delivery_claims(task_id, project_id, &self.claims, &roots);
        for (task, prefix) in slot.dropped.into_inner().unwrap_or_else(PoisonError::into_inner) {
            if let Err(error) = db.execute("DELETE FROM task_comments WHERE task_id = ? AND kind = 'review-note' AND content LIKE ?", [&task, &format!("{prefix}%")]) {
                eprintln!("[tasks] old claim note: {error}");
            }
        }
        if let Some(late) = late {
            self.detach("late delivery note", move |board| {
                let Some(desk) = board.find::<LandingDesk>() else {
                    not_wired("server-landing::LandingDesk (late delivery note)");
                    return;
                };
                let writer = Arc::new(board.detached());
                let slot = Slot { writer: Some(writer), ..Default::default() };
                late.finish(&slot, &board.claims, desk.runner().as_ref());
            });
        }
        slot.notes.into_inner().unwrap_or_else(PoisonError::into_inner)
    }
}
