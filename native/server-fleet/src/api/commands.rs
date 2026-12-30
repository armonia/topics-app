//! Commands started from the app: their process groups, logs and registry.
//!
//! [`Commands`] is the registry of `routes/processes-*.ts`; `routes/processes.ts`
//! (another slice) is its caller. It writes no database table.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub use crate::commands::groups::{capture_process_group, process_group_alive, process_group_identity_matches, read_process_group_identity, GroupHooks, ProcessGroups};
pub use crate::commands::lifecycle::{card_id_for_topic, GroupRow};
pub use crate::commands::detection::{next_detection_delay, DetectionProbes, DetectionSession, Listener, DETECTION_INTERVAL_MAX_MS, DETECTION_INTERVAL_MS, GHOST_CWD_PROBE_MIN_INTERVAL_MS};
pub use crate::commands::listening::{listening_ports, parse_lsof, parse_ss, ports_in_use, reachable_from_network, ListeningPort, PORT_CACHE_TTL};
#[cfg(target_os = "linux")]
pub use crate::commands::askpass::{Channel as PasswordChannel, Events as PasswordEvents};
pub use crate::commands::askpass::{PasswordPrompt, Trust as AskpassTrust, HELPER_PATHS as ASKPASS_HELPER_PATHS};
pub use crate::commands::hooks::{pre_tool, Verdict};
pub use crate::commands::persist::readopt_verdict;
pub use crate::commands::scripts::StartScript;
pub use crate::commands::shells::{read_commands, shell_banner, shell_process_key, NewShell, ShellProbes};
pub use crate::commands::state::{AgentRun, CardRun, Status};
pub use crate::commands::text::{augment_env, augment_path, is_command_cut, is_command_in_reply, read_file_end, real_home, strip_ansi, wrap_pty, FileTail};
pub use crate::commands::process::{command_argv, command_group_argv, confine_command_cwd, ended_while_away, has_command_shell, job_argv, read_exit_code, Platform, WatchdogCap, WATCHDOG_TERM_HANDLER, WATCHDOG_TICK_SEC};
pub use crate::commands::state::{CommandMeta, Commands, Follow, ForgottenEnd, ForgottenOwner, JobCommandEnd, JobRef, ScriptProcess, ShellMeta, StdoutFile, MAX_FORGOTTEN, MAX_LOG_FILE_BYTES, MAX_OUTPUT_BYTES, MAX_RECENT, SAVE_STATE_COALESCE_MS, SCRIPTS_CACHE_TTL};
pub use crate::commands::{public_row, CommandWakeState, JobCommandSpec, StartCommand, StartError, Started};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandProcessGroup {
    pub process_id: String,
    pub owner_key: String,
    pub card_id: Option<String>,
    pub topic_id: Option<String>,
    pub pgid: i64,
    pub leader_pid: i64,
    pub leader_start_time: String,
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retiring_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_failed: Option<bool>,
    /// Keys this version does not know, kept when the row is written back.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `start_time` is opaque: clock ticks on Linux, `seconds:microseconds` on macOS.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessGroupIdentity {
    pub pid: i64,
    pub pgid: i64,
    pub start_time: String,
}

pub const COMMAND_GROUP_TERM_GRACE_MS: u64 = 10_000;
pub const COMMAND_GROUP_CONFIRM_MS: u64 = 1_500;
