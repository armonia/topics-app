//! The cards an answer may approve: `PersonOkLand` of `server-landing` on the
//! board of this process (`server/services/person-ok-land.ts`).

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_landing::api::{LandingPhase, LandingTicket};
use topics_server_landing::github::land_gate::Refusal;
use topics_server_landing::github::person_ok_land::PersonOkLand;
use topics_server_landing::ports::{Card, CardNote, Cards, ChatBoards};
use topics_server_tasks::pure::board_base::project_id_for_path;
use topics_server_tasks::side::cards::task_id_prefix::{resolve_task_id_ref, TaskIdRef};
use topics_server_tasks::AddCommentArgs;

use super::super::topics::host::Host;
use crate::wire::tasks::Board;

/// `UNASSIGNED_PROJECT_ID`: the board of the cards without a project.
const UNASSIGNED: &str = "_none";

/// Why a person's ok does not land yet: the land queue is not there.
const NO_LAND: &str = "not wired: server-landing::enqueueLand";

struct BoardCards {
    board: Arc<Board>,
    events: topics_server_core::Ctx,
}

impl Cards for BoardCards {
    fn card(&self, task_id: &str, project_id: Option<&str>) -> Option<Card> {
        let found = self.board.read(|svc| svc.get(task_id, project_id)).map_err(|e| eprintln!("[person-ok] card {task_id}: {}", e.message)).ok()??;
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

/// `resolveSession(sessionKey)?.projectId` of `routes/tasks.ts`.
struct SessionBoards {
    board: Arc<Board>,
    host: Host,
}

impl ChatBoards for SessionBoards {
    fn full_id(&self, reference: &str, board: Option<&str>) -> String {
        match self.host.read(|db| Ok(resolve_task_id_ref(db, reference, board))) {
            Some(Ok(TaskIdRef::Id(id))) => id,
            _ => reference.to_string(),
        }
    }

    fn board_of_session(&self, session_key: &str) -> Option<String> {
        // The coordinator never gains the ordinary session surface.
        if self.host.is_global_orchestrator_session(session_key) {
            return None;
        }
        let topic = self.host.topic_by_session_key(session_key);
        let topic_id = topic.as_ref().and_then(|t| t["id"].as_str()).filter(|i| !i.is_empty()).map(str::to_string);
        // A dispatched agent's board is that of the card bound to its topic.
        let bound = || topic_id.as_deref().and_then(|id| self.board.read(|svc| svc.board_project_for_topic(id)).ok().flatten());
        if let Some(path) = topic.as_ref().and_then(|t| t["projectPath"].as_str()).filter(|p| !p.is_empty()) {
            return Some(bound().unwrap_or_else(|| project_id_for_path(path)));
        }
        let cwd: Option<String> = self
            .host
            .read(|db| db.query_row("SELECT cwd FROM terminal_sessions WHERE id = ? AND status = 'active'", [session_key], |r| r.get::<_, Option<String>>(0)).optional())
            .flatten()
            .flatten()
            .filter(|c| !c.is_empty());
        if let Some(cwd) = cwd {
            return Some(project_id_for_path(&cwd));
        }
        topic.map(|_| bound().unwrap_or_else(|| UNASSIGNED.to_string()))
    }
}

/// Blocking. The land is refused until its queue exists: the ok is written on
/// the card, which stays in review with a line that says why.
pub(super) fn person_ok(board: Arc<Board>, host: Host) -> PersonOkLand {
    let ctx = host.ctx.clone();
    PersonOkLand {
        cards: Arc::new(BoardCards { board: board.clone(), events: ctx }),
        chats: Arc::new(SessionBoards { board, host }),
        gate: Box::new(|_, _, _| Some(Refusal { status: 501, body: json!({ "error": NO_LAND }) })),
        // Never reached: the gate above always refuses.
        enqueue_land: Box::new(|_, task| LandingTicket {
            task_id: task.to_string(),
            phase: LandingPhase::Failed,
            ahead: 0,
            queued_at: String::new(),
            settled_at: None,
            error: Some(NO_LAND.to_string()),
            outcome: None,
            reason: None,
        }),
    }
}

pub(super) fn approvable(board: Arc<Board>, host: Host, session_key: &str, ids: &[String]) -> Value {
    json!(person_ok(board, host).approvable_cards(session_key, ids))
}
