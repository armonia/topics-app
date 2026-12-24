//! Commands started from the app: their process groups, logs and registry.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandProcessGroup {
    pub process_id: String,
    pub owner_key: String,
    pub card_id: Option<String>,
    pub topic_id: Option<String>,
    pub pgid: i32,
    pub leader_pid: i32,
    pub leader_start_time: String,
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retiring_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_failed: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessGroupIdentity {
    pub pid: i32,
    pub pgid: i32,
    pub start_time: u64,
}

pub const COMMAND_GROUP_TERM_GRACE_MS: u64 = 10_000;
pub const COMMAND_GROUP_CONFIRM_MS: u64 = 1_500;
