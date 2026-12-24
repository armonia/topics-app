//! Public surface of the schedule area.

use serde::{Deserialize, Serialize};

/// What a schedule means (`shared/schedule.ts`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum JobSchedule {
    Cron { expr: String, tz: String },
    Every { minutes: i64 },
    At { at: String },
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
