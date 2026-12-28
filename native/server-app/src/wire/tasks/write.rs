//! `WritePorts` for the board.

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle;
use topics_server_fleet::api::commands::Commands;
use topics_server_tasks::ports::WritePorts;
use topics_server_tasks::side::runs::tab_teardown::{task_subtree_ids, teardown_archived_task_browser_state};
use topics_server_tasks::Task;

use super::around::not_wired;
use super::Board;
use crate::wire::landing::LandingDesk;
use crate::App;

impl Board {
    /// The same board for a job on another thread.
    pub(super) fn detached(&self) -> Board {
        Board { app: std::sync::Arc::<App>::clone(&self.app), side: self.side.clone(), claims: self.claims.clone(), runtime: self.runtime.clone() }
    }
}

impl WritePorts for Board {
    /// `serializeReviewChecks`.
    fn serialize_review_checks(&self, checks: &Value) -> Option<String> {
        let clean: Vec<Value> = checks
            .as_array()?
            .iter()
            .filter_map(|c| {
                let cmd = c["cmd"].as_str().map(str::trim).filter(|c| !c.is_empty())?;
                let name = c["name"].as_str().filter(|n| !n.trim().is_empty()).unwrap_or(cmd).trim();
                Some(json!({ "name": name, "cmd": cmd }))
            })
            .take(6)
            .collect();
        (!clean.is_empty()).then(|| topics_server_core::js::stringify(&Value::Array(clean)))
    }

    fn on_checks_pass(&self, task: &Task) {
        let card = serde_json::to_value(task).unwrap_or_default();
        // The review reads the card: it is told after this write.
        self.detach("scheduled review", move |board| {
            if let Some(Err(why)) = board.find::<LandingDesk>().map(|desk| desk.start_scheduled_pass_on_green(&card)) {
                eprintln!("[scheduled-review] not started on green: {why}");
            }
        });
    }

    fn known_project_paths(&self, db: &Connection) -> Vec<String> {
        let mut paths: Vec<String> = Vec::new();
        for sql in [
            "SELECT path FROM projects",
            "SELECT abs_path FROM worktrees",
            "SELECT DISTINCT project_path FROM topics WHERE project_path IS NOT NULL AND project_path <> ''",
        ] {
            // A table an older database lacks adds nothing, as `safeAll` does.
            let Ok(mut query) = db.prepare(sql) else { continue };
            let Ok(rows) = query.query_map([], |r| r.get::<_, Option<String>>(0)) else { continue };
            for path in rows.flatten().flatten().filter(|p| !p.is_empty()) {
                if !paths.contains(&path) {
                    paths.push(path);
                }
            }
        }
        paths
    }

    /// The merge queue's gate and the land queue do not exist: every land asked
    /// from the board is refused, never answered as queued.
    fn gate_land_action(&self, _db: &Connection, _project_id: &str, _task_id: &str, _force: &Value) -> Value {
        json!({ "response": { "status": 501, "body": { "error": not_wired("server-landing::enqueueLand") } } })
    }

    /// Never reached while `gate_land_action` refuses.
    fn enqueue_land(&self, project_id: &str, task_id: &str, force: bool, signer: &str) -> Value {
        let Some(desk) = self.find::<LandingDesk>() else { return json!({ "error": not_wired("server-landing::LandingDesk") }) };
        match desk.enqueue_land(project_id, task_id, force, signer) {
            Ok(ticket) => serde_json::to_value(ticket).unwrap_or(Value::Null),
            Err(error) => json!({ "error": error }),
        }
    }

    fn board_broadcast(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }

    fn on_enter_todo(&self, project_id: &str, task_id: &str) {
        let (project, task) = (project_id.to_string(), task_id.to_string());
        // The engine reads and writes the card: it is told after this write.
        self.detach("dispatcher", move |board| match board.find::<Handle>() {
            Some(dispatcher) => dispatcher.on_enter_todo(&project, &task),
            None => {
                not_wired(&format!("server-dispatcher::engine::Handle (card {task} waits in Todo)"));
            }
        });
    }

    fn teardown_task_browser_state(&self, task_id: &str) -> Vec<String> {
        let ids = self.side(|c| Ok(task_subtree_ids(c, task_id))).and_then(Result::ok).unwrap_or_default();
        let (board, task) = (self.detached(), task_id.to_string());
        self.later("browser tabs teardown", move |db| {
            if let Err(error) = teardown_archived_task_browser_state(db, &board, &task) {
                eprintln!("[tasks] browser tabs teardown of {task}: {error}");
            }
        });
        ids
    }

    fn stop_card_processes(&self, task_id: &str) {
        let task = task_id.to_string();
        self.detach("card processes", move |board| match board.find::<Commands>() {
            // TERM is out before the call returns; the handles are let go.
            Some(commands) => drop(commands.stop_card_command_processes(&task)),
            None => {
                not_wired(&format!("server-fleet::Commands::stop_card_command_processes (card {task})"));
            }
        });
    }
}
