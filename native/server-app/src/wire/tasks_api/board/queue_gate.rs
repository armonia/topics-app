//! The merge queue's gate over an approval or a land a person asks for
//! (`createApprovalCiGate`, `passQueueGate`): the rule is in `server-landing`,
//! here is the board it asks.

use std::sync::Arc;

use serde_json::{json, Value};
use topics_server_landing::github::land_gate::{pass_queue_gate, Refusal};
use topics_server_landing::ports::{ApprovalBoard, Card, CardNote, Cards};
use topics_server_tasks::AddCommentArgs;
use topics_server_tasks_api::{Answer, TasksApi};

use super::review::landed_on_main;
use super::{board_repo_path, card, missing, with_service, Env};
use crate::wire::landing::LandingDesk;

struct QueueBoard(Env);

impl Cards for QueueBoard {
    fn card(&self, task_id: &str, project_id: Option<&str>) -> Option<Card> {
        card(&self.0, task_id, project_id).ok().filter(|task| !task.is_null()).map(Card)
    }
    fn add_comment(&self, note: &CardNote<'_>) -> Result<(), String> {
        let note = AddCommentArgs {
            task_id: note.task_id.into(),
            project_id: note.project_id.map(Into::into),
            author: note.author.into(),
            kind: note.kind.map(Into::into),
            content: note.content.into(),
            ..Default::default()
        };
        with_service(&self.0, move |_, svc, _| svc.add_comment(&note).map(drop)).map_err(|e| e.to_string())
    }
    fn publish(&self, project_id: &str, card: &Card) {
        self.0.app.ctx.events.publish(json!({ "type": "task:updated", "projectId": project_id, "task": card.0 }));
    }
}

impl ApprovalBoard for QueueBoard {
    /// Unreadable: not landed, so the queue is asked.
    fn landed_on_main(&self, card: &Card) -> bool {
        landed_on_main(&self.0, &card.0).unwrap_or(false)
    }
    fn repo_path(&self, project_id: &str) -> Option<String> {
        board_repo_path(&self.0, project_id).ok().flatten()
    }
    fn mark_approved_over_red(&self, task_id: &str) {
        let written = super::super::call(&self.0, "record_path_event", vec![json!(task_id), json!("approved_over_red")]);
        if let Err(error) = written {
            eprintln!("[review] {task_id}: approval over a red of the queue not recorded: {error}");
        }
    }
}

/// `{response: {status, body}}` to refuse, else the `force` the land must get and
/// the line to show. GitHub is asked: seconds, not for async threads.
pub(super) fn pass(env: &Env, project_id: &str, task_id: &str, force: &Value) -> Answer {
    let Some(desk) = env.app.services.find::<LandingDesk>() else { return missing("server-landing::LandingDesk (merge queue gate)") };
    let api = env.app.services.get::<TasksApi>();
    let board = Arc::new(QueueBoard(Env { app: env.app.clone() }));
    let gate = desk.approval_gate(board.clone(), board);
    // Checks nobody can read count as red: the person's `force` is then kept.
    let checks = |project: &str, task: &str, force: bool| match api.checks_red_gate(project, task, &json!(force)) {
        Ok(None) => None,
        Ok(Some(reply)) => Some(Refusal { status: reply.status, body: serde_json::from_slice(&reply.body).unwrap_or(Value::Null) }),
        Err(error) => Some(Refusal { status: 500, body: json!({ "error": error.to_string() }) }),
    };
    Ok(match pass_queue_gate(&checks, Some(&|p, t, f| gate.check(p, t, f)), project_id, task_id, *force == json!(true)) {
        Ok(passed) => json!({ "force": passed.force, "warning": passed.warning }),
        Err(refusal) => json!({ "response": { "status": refusal.status, "body": refusal.body } }),
    })
}
