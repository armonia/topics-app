//! Public surface of the schedule area.

use serde::{Deserialize, Serialize};

pub use crate::schedule::cron::{
    first_occurrence, is_local_zone, is_repeated_wall_time, next_cron_occurrence, next_occurrence, resolve_zone,
    validate_schedule, zone_used_by, ValidateOptions, EVERY_FIRST_RUN_CAP_MINUTES, LOCAL_TIME_ZONE,
};
pub use crate::schedule::engine::{Engine, Executor, StartResult, TickResult};
pub use crate::schedule::jobs::{JobsError, JobsService};

/// What a schedule means (`shared/schedule.ts`). `at` is an ISO instant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum JobSchedule {
    Cron { expr: String, tz: String },
    Every { minutes: f64 },
    At { at: String },
}

impl JobSchedule {
    /// A one-time schedule whose instant is gone: nothing can switch it on any more.
    pub fn is_spent_one_time(&self, now: i64) -> bool {
        matches!(self, JobSchedule::At { at } if crate::schedule::time::parse_date(at, "UTC").is_some_and(|at| at <= now))
    }
}

/// A schedule that cannot run, with Bun's message.
#[derive(Debug, Clone, PartialEq)]
pub struct ScheduleError(pub String);

impl std::fmt::Display for ScheduleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ScheduleError {}
