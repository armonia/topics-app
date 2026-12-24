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
