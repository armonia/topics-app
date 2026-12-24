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

pub use crate::services::api_provider_credentials::{read_api_provider_key, save_api_provider_key, ApiProviderName};
pub use crate::services::channel_place::{channel_place_of, read_channel_places, read_channel_places_by_id, ChannelPlace};
pub use crate::services::created_by::{is_interface_request, known_topic_id, resolve_created_by, resolve_created_source};
pub use crate::services::direct_endpoint_store::DirectEndpointStore;
pub use crate::services::dom_resource_rewrite::{
    dom_resource_token, has_dom_resource_token, is_viewer_unreachable_host, rewrite_dom_event_resources, routed_resource_url,
};
pub use crate::services::egress_proxy::{shared_egress_proxy_env, start_egress_proxy, DialOptions, Dialer, EgressProxy};
pub use crate::services::free_gate::{
    billed_free_gate_verdict, gate_free_delivery, run_free_gate, FreeGateRun, FreeGateTask, FreeGateVerdict,
};
pub use crate::services::html_to_markdown::{decode_entities, html_to_markdown, ExtractedPage};
pub use crate::services::ipv6::{ipv4_mapped_address, ipv4_to_int, ipv6_groups};
pub use crate::services::mac_bridge::{
    audit_note, bridge_config, bridge_covers, bridge_instructions, build_pack, card_of_token, check_bridge_path,
    cited_card_attachments, cited_mac_paths, issue_card_token, parse_bridge_requests, verify_card_token, BridgeActions,
    BridgeConfig, BridgeOptions,
};
pub use crate::services::main_on_origin::{push_main_to_origin, sweep_unpushed_mains, MainPush};
pub use crate::services::native_dom_host::{parse_host_frame, DomHostRegistry, HostCommand, HostFrame, HostPage};
pub use crate::services::private_endpoint_url::{
    check_endpoint_url, fetch_checked_endpoint, AddressResolver, EndpointError, EndpointFetch, SystemResolver,
};
pub use crate::services::project_family_rows::{load_family_rows, FamilyRow};
pub use crate::services::sight_ok_delegation::{
    list_delegated_sight_approvals, sight_delegated_now, sight_delegation_for, DelegatedSightOkRow,
};
pub use crate::services::url_probe_cache::{HeadProbe, ProbeFetch, UrlProbeCache, UrlProbeResult, UrlProbeStatus};
pub use crate::services::wide_rows::all_wide_rows;
pub use crate::services::work_ref_gate::{work_ref_refusal, work_ref_refusal_for_branch};
