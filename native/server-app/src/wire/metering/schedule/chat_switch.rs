//! The scheduled jobs of a chat answer (SCHED-16), on the connection the job
//! routes write with. Blocking: call it off the async workers.

use serde_json::Value;
use topics_server_metering::schedule::chat_switch as rules;

use super::Schedule;
use crate::App;

/// `None`: this server has no jobs service.
pub(crate) fn look(app: &App, ids: &[String], asked_at: Option<f64>) -> Option<Result<Vec<Value>, String>> {
    let schedule = app.services.find::<Schedule>()?;
    Some(schedule.db.run(|db| rules::look(&schedule.jobs, db, ids, asked_at).map_err(|e| e.message)))
}

pub(crate) fn switch_on(app: &App, ids: &[String], asked_at: Option<f64>, author: &str) -> Result<Vec<Value>, String> {
    let schedule = app.services.find::<Schedule>().ok_or("no scheduled jobs here")?;
    schedule.db.run(|db| rules::switch_on(&schedule.jobs, db, ids, asked_at, author).map_err(|e| e.message))
}
