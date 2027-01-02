//! Status changes (`server/services/tasks/status.ts`): the gates of `update`,
//! the dispatcher's claim and release, the waits, the parked steps and the caps.

mod caps;
mod lifecycle;
mod parked;
mod parked_wait;
mod pr_blocker;
mod update;
mod waits;

pub(crate) use caps::*;
pub(crate) use lifecycle::*;
pub use lifecycle::{WaitBranch, WaitSeat};
pub use waits::Sweep;
pub(crate) use parked::*;
pub(crate) use parked_wait::PARKED_WAIT_NOTE;
pub(crate) use pr_blocker::*;
pub(crate) use update::update;
pub(crate) use waits::*;

use topics_server_core::rusqlite::types::Value as Sql;

use parked::has_live_turn;

use crate::api::{Result, Task, TaskService};
use crate::service::{core, mapping};

/// The card after a write.
fn reread(svc: &TaskService, task_id: &str) -> Result<Task> {
    mapping::task_by_id(svc, task_id)
}

/// The row of a card that must exist.
fn required(svc: &TaskService, task_id: &str) -> Result<core::Row> {
    core::get_task_row(svc, task_id)?.ok_or_else(|| core::not_found(task_id))
}

fn sql_text(value: Option<impl Into<String>>) -> Sql {
    value.map_or(Sql::Null, |v| Sql::Text(v.into()))
}

/// A JavaScript number as a bound parameter.
fn sql_number(value: f64) -> Sql {
    if value.fract() == 0.0 && value.abs() < 9.0e15 {
        Sql::Integer(value as i64)
    } else {
        Sql::Real(value)
    }
}
