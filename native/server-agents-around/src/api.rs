//! Public types and functions of the crate. Bodies move into the area modules;
//! this file keeps the surface.
#![allow(unused_variables)]

// --- agents: sub-agents, provider blocks, wakes ------------------------------

pub use crate::agents::subagent_exit::{format_sub_agent_exit_message, ReportLanguage};
pub use crate::agents::subagent_launch::{resolve_subagent_launch, AgentProfile, LaunchInput, SubagentLaunch};
pub use crate::agents::wake_breaker::NodeBreakers;
pub use crate::agents::wake_window::{wake_deadline, WakeEntry, WakeWindows};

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

pub use crate::machine::agent_env::agent_base_env;
pub use crate::machine::broad_cwd::{is_broad_cwd, is_client_project_path_accepted};
pub use crate::machine::chrome_cookies::{
    decrypt_chrome_cookies, list_chrome_cookie_hosts, scan_all_browsers_dry_run, scan_browsers_for_domains,
};
pub use crate::machine::conditional_json::{conditional_json, ConditionalJson};
pub use crate::machine::deletable_folders::{
    judge_erasable_folder, normalize_erasable_folders, widens_erasable_folders, ErasableFolderFacts,
};
pub use crate::machine::detect_agents::{AgentDetector, AgentPresence};
pub use crate::machine::file_tree::{walk_file_tree, FileNode, HEAVY_DIRS};
pub use crate::machine::moondream_client::{Moondream, Viewport};
pub use crate::machine::protected_app_data::{
    is_protected_from_walk, is_protected_root, protected_dir_excludes, reaches_protected_app_data,
};
pub use crate::machine::upload_allowlist::{check_upload_path, upload_allowed_roots, UploadRootsInput};

// --- services: network guards, stores, delivery gates -----------------------

pub enum UrlVerdict {
    Ok(String),
    Refused(String),
}
pub fn check_endpoint_url(raw: &str) -> UrlVerdict { unimplemented!() }
pub fn html_to_markdown(html: &str, base_url: Option<&str>) -> (Option<String>, String) { unimplemented!() }
