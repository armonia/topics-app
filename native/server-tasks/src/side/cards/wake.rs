//! `server/services/tasks-wake.ts`: cards parked until a time go back to todo.

use topics_server_core::rusqlite::Connection;

use super::CardService;
use crate::api::{Actor, Result, Task, UpdateArgs, UpdateTaskPatch};

pub fn release_waking_tasks(db: &Connection, svc: &dyn CardService, now: &str) -> Result<Vec<Task>> {
    let mut query = db.prepare("SELECT id, project_id FROM tasks WHERE status = 'backlog' AND wake_at IS NOT NULL AND wake_at <= ?1 AND archived = 0")?;
    let due = query.query_map([now], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?.collect::<std::result::Result<Vec<_>, _>>()?;
    let mut released = Vec::new();
    for (id, project) in due {
        let args = UpdateArgs {
            task_id: id.clone(),
            actor: Actor::Agent,
            by: "schedule".into(),
            project_id: Some(project),
            patch: UpdateTaskPatch { status: Some("todo".into()), ..Default::default() },
            ..Default::default()
        };
        match svc.update(&args) {
            Ok(task) => released.push(task),
            Err(error) => eprintln!("[wake-card] release failed: {id} {error}"),
        }
    }
    Ok(released)
}

/// `wakeBeat`: release what is due, then announce whatever the beat produced.
pub fn wake_beat<R>(release: impl FnOnce() -> Result<()>, announce: impl FnOnce(R), result: R) {
    if let Err(error) = release() {
        eprintln!("[wake-card] beat failed: {error}");
    }
    announce(result);
}
