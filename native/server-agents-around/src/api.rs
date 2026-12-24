//! Public types and functions of the crate. Bodies move into the area modules;
//! this file keeps the surface.
#![allow(unused_variables)]

use serde_json::Value;

// --- agents: sub-agents, provider blocks, wakes ------------------------------

pub struct SubagentLaunch {
    pub model: Option<String>,
    pub model_source: &'static str,
    pub model_note: Option<String>,
    pub agent: Option<String>,
    pub effort: Option<String>,
    pub effort_source: &'static str,
    pub args: Vec<String>,
}
pub struct WakeEntry {
    pub at: f64,
    pub urgent: bool,
}
pub struct WakeWindows {
    pub urgent_ms: f64,
    pub quiet_ms: f64,
    pub max_ms: f64,
}
pub fn resolve_subagent_launch(input: &Value) -> SubagentLaunch { unimplemented!() }
pub fn wake_deadline(entries: &[WakeEntry], windows: &WakeWindows) -> Option<f64> { unimplemented!() }
pub fn format_sub_agent_exit_message(info: &Value, language: &str) -> String { unimplemented!() }

// --- terminals: live terminals ----------------------------------------------

pub use crate::terminals::fleet_summary::{
    parse_cpu_time_seconds, parse_ps_rows, project_for_cwd, summarize_fleet, FleetOptions, FleetScriptRef, FleetSessionRef, OtherAttribution, PsRow,
};
pub use crate::terminals::fseventsd_alarm::{fseventsd_alarm_active, reduce_seats_for_alarm, FseventsdSeatBrake, FSEVENTSD_ALARM_FRESH_MS};
pub use crate::terminals::pty_bridge_platform::{
    ai_bridge_socket_path, augmented_path, bridge_outside_gui_session, gui_session_name, launchctl_manager_name, node_platform,
    orphan_spawn_helper_pids, parse_probe_frame, path_augmentation, pid_path_for, socket_is_file, trivial_spawn, AugmentedPath, TrivialSpawn,
};
pub use crate::terminals::sse_ping::{is_sse_comment_only, start_sse_ping, SseNudge, SsePing, SSE_NUDGE_DELAYS_MS, SSE_PING_MS};
pub use crate::terminals::swap_freeze_ledger::{FileLedgerIo, LedgerBatch, LedgerIo, LedgerPidRef, LedgerTree, SwapFreezeLedger};
pub use crate::terminals::terminal_activity::{
    claude_session_pty_idle_ms, clear_activity, mark_activity, next_idle_deadline, tick, ActivityMarks, TERMINAL_IDLE_MS,
};
pub use crate::terminals::terminal_bridge_send::{
    is_paste_tui, is_plain_text, normalize_line_breaks, resolve_terminal_send, send_terminal_kill, send_to_bridge, BridgeWriter, DroppedInput,
    TerminalSend, PASTE_MIN_BYTES,
};
pub use crate::terminals::terminal_bridge_socket::{
    bridge_failure_detail, bridge_log_path, bridge_pid_path, is_pty_bridge_disabled, pty_bridge_unavailable, socket_path, ActiveBridge,
    BridgeClient, BridgeConfig, PendingBuffers,
};
pub use crate::terminals::terminal_queries::{
    agent_pty_cli_pids, claude_sessions_for_detection, count_attached_sessions, count_busy_agent_terminals, fleet_session_refs,
    terminal_owners, terminal_session_snapshot, topics_live_terminals, topics_terminal_screen, write_topics_terminal, TerminalWrite,
    PASTE_ENTER_DELAY_MS,
};
pub use crate::terminals::terminal_screen::{render_screen, screen_to_text, trim_trailing_blank, TerminalScreen};
pub use crate::terminals::terminal_state::{TerminalActivity, TerminalSession, TerminalState};
pub use crate::terminals::terminal_suspend_key::{bridge_write_for_session, without_suspend_key};

// --- machine: binaries, folders, browsers, system skills ---------------------

pub struct AgentPresence {
    pub id: &'static str,
    pub name: String,
    pub path: Option<String>,
    pub installed: bool,
    pub install: String,
    pub url: String,
    pub manual_path: Option<String>,
    pub manual_path_broken: bool,
    pub bin: String,
}
pub fn detect_agents() -> Vec<AgentPresence> { unimplemented!() }
pub fn is_broad_cwd(cwd: &str, home: &str) -> bool { unimplemented!() }

// --- services: network guards, stores, delivery gates -----------------------

pub enum UrlVerdict {
    Ok(String),
    Refused(String),
}
pub fn check_endpoint_url(raw: &str) -> UrlVerdict { unimplemented!() }
pub fn html_to_markdown(html: &str, base_url: Option<&str>) -> (Option<String>, String) { unimplemented!() }
