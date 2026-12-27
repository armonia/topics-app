//! The cards an answer may approve: `PersonOkLand` of `server-landing` on the
//! board of this process (`server/services/person-ok-land.ts`).

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_landing::api::{LandingPhase, LandingTicket};
use topics_server_landing::github::land_gate::Refusal;
use topics_server_landing::github::person_ok_land::PersonOkLand;
use topics_server_landing::ports::ChatBoards;
use topics_server_tasks::pure::board_base::project_id_for_path;
use topics_server_tasks::side::cards::task_id_prefix::{resolve_task_id_ref, TaskIdRef};
use topics_server_tasks_api::TasksApi;

use super::super::topics::host::Host;
use crate::wire::landing::{BoardCards, LandingDesk};
use crate::wire::tasks::Board;
use crate::wire::tasks_api::{checks_refusal, queue_gate};
use crate::App;

/// `UNASSIGNED_PROJECT_ID`: the board of the cards without a project.
const UNASSIGNED: &str = "_none";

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

/// Blocking. The ok lands by the road of the board's button: the card's checks,
/// the merge queue's gate, then the land queue.
pub(super) fn person_ok(app: Arc<App>, board: Arc<Board>, host: Host) -> PersonOkLand {
    let ctx = host.ctx.clone();
    let landing = app.clone();
    PersonOkLand {
        cards: Arc::new(BoardCards { board: board.clone(), events: ctx }),
        chats: Arc::new(SessionBoards { board, host }),
        gate: Box::new(move |project_id, task_id, force| gate(&app, project_id, task_id, force)),
        enqueue_land: Box::new(move |project_id, task_id| {
            let queued = match landing.services.find::<LandingDesk>() {
                Some(desk) => desk.enqueue_land(project_id, task_id, false, ""),
                None => Err("not wired: server-landing::LandingDesk".to_string()),
            };
            queued.unwrap_or_else(|error| {
                eprintln!("[person-ok] {task_id} not queued: {error}");
                LandingTicket { task_id: task_id.to_string(), phase: LandingPhase::Failed, ahead: 0, queued_at: String::new(), settled_at: None, error: Some(error), outcome: None, reason: None }
            })
        }),
    }
}

/// The checks of the card, then the desk, then the merge queue. `None` lets it land.
fn gate(app: &App, project_id: &str, task_id: &str, force: bool) -> Option<Refusal> {
    let refused = |why: String| Some(Refusal { status: 409, body: json!({ "error": why }) });
    let (Some(api), Some(desk)) = (app.services.find::<TasksApi>(), app.services.find::<LandingDesk>()) else {
        return refused("not wired: server-landing::LandingDesk".to_string());
    };
    if let Some(refusal) = checks_refusal(&api, project_id, task_id, force) {
        return Some(refusal);
    }
    if let Some(why) = desk.land_blocker(task_id) {
        return refused(why);
    }
    match queue_gate(app, project_id, task_id, force) {
        Ok(passed) => passed.err(),
        Err(error) => refused(error.to_string()),
    }
}

pub(super) fn approvable(app: Arc<App>, board: Arc<Board>, host: Host, session_key: &str, ids: &[String]) -> Value {
    json!(person_ok(app, board, host).approvable_cards(session_key, ids))
}
