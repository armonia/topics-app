//! `WritePorts` for the board.

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_tasks::ports::WritePorts;
use topics_server_tasks::side::runs::tab_teardown::{task_subtree_ids, teardown_archived_task_browser_state};
use topics_server_tasks::Task;

use super::Board;
use crate::App;

impl Board {
    /// The same board for a job on another thread.
    pub(super) fn detached(&self) -> Board {
        Board { app: std::sync::Arc::<App>::clone(&self.app), side: self.side.clone() }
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
        eprintln!("[tasks] not wired: server_landing startScheduledPassOnGreen (card {})", task.id);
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

    fn gate_land_action(&self, _db: &Connection, _project_id: &str, _task_id: &str, _force: &Value) -> Value {
        eprintln!("[tasks] not wired: server_landing gateThenLoadBeforeLand");
        json!({ "response": { "status": 501, "body": { "error": "not wired: server_landing gateThenLoadBeforeLand" } } })
    }

    /// Never reached while `gate_land_action` refuses.
    fn enqueue_land(&self, _project_id: &str, _task_id: &str, _force: bool, _signer: &str) -> Value {
        eprintln!("[tasks] not wired: server_landing enqueueLand");
        Value::Null
    }

    fn board_broadcast(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }

    fn on_enter_todo(&self, _project_id: &str, task_id: &str) {
        // The dispatcher is not translated: the card waits in Todo.
        eprintln!("[tasks] not wired: server_dispatcher::Dispatch::on_enter_todo (card {task_id})");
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
        eprintln!("[tasks] not wired: server_fleet::processes stopCardProcesses (card {task_id})");
    }
}
