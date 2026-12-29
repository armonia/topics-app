//! Public types and functions of the crate, by area. The bodies live in the area
//! modules.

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
    BridgeConfig as MacBridgeConfig, BridgeOptions,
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
pub use crate::services::work_ref_declare::{work_ref_or_declare, WorkRefVerdict};
pub use crate::services::work_ref_gate::{work_ref_refusal, work_ref_refusal_for_branch};
