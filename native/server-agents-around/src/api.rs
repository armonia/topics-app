//! Public types and functions of the crate. Bodies move into the area modules;
//! this file keeps the surface.
#![allow(unused_variables)]

// --- agents: sub-agents, provider blocks, wakes ------------------------------

pub use crate::agents::subagent_exit::{format_sub_agent_exit_message, ReportLanguage};
pub use crate::agents::subagent_launch::{resolve_subagent_launch, AgentProfile, LaunchInput, SubagentLaunch};
pub use crate::agents::wake_breaker::NodeBreakers;
pub use crate::agents::wake_window::{wake_deadline, WakeEntry, WakeWindows};

// --- terminals: live terminals ----------------------------------------------

pub struct TerminalScreen {
    pub lines: Vec<String>,
    pub cursor_row: usize,
    pub cursor_col: usize,
    pub cols: usize,
    pub rows: usize,
}
pub fn render_screen(stream: &str, cols: Option<usize>, rows: Option<usize>, trim_trailing_blank: bool) -> TerminalScreen { unimplemented!() }
pub fn bridge_write_for_session(session_type: Option<&str>, data: &str) -> Option<String> { unimplemented!() }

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
