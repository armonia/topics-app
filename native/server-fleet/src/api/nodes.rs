//! The other computers (node client), memory and disk, boot sweeps.

/// Revokes a delegated capability on the node that holds it, for the area that
/// revokes capabilities (`revokeRemoteDelegatedCapability`). Found by type.
pub struct CapabilityRevoker(
    pub Box<dyn Fn(String) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>> + Send + Sync>,
);

pub use crate::nodes::boot_orphan_tools::{finalize_orphaned_running_tools, INTERRUPTED_MARKER};
pub use crate::nodes::boot_sweeps::{boot_sweeps, BootHolds};
pub use crate::nodes::child_spawn::{node_model_of, spawn_remote_child, ISOLATED_CHILD_BRANCH_PREFIX, ChildSpawn, ChildSpawnInput, CHILD_BUNDLE_MARGIN_COMMITS, MAX_CHILD_BUNDLE_BYTES};
pub use crate::nodes::client::{
    assert_run_body_fits, normalize_node_base_url, token_from_set_cookie, BundleResult, ClientOptions, DelegatedState,
    NodeCallError, NodeClient, NodeError, NodeFailureReason, NodeRunReport, NodeVersion, NodeWorktreeReport, OpenedRequest,
    PairRequestResult, PairWaitResult, Run, RunUsage, NODE_RUN_BODY_LIMIT_BYTES, NODE_SESSION_COOKIE,
};
pub use crate::nodes::disk_entries::{usable_cache_dir, Located, Outcome as ToolOutcome, Places, RunOptions, RunTool, SpaceEntry, SystemTools, ToolAnswer, SPACE_ENTRIES};
pub use crate::nodes::disk_rust::{build_folders, RustPlaces};
pub use crate::nodes::disk_service::{disk_usage, Choice, DiskSpaceService, Sizer};
pub use crate::nodes::disk_target::{clear_target, ClearRule, ClearTarget};
pub use crate::nodes::disk_use::{is_held, is_tool_busy, read_machine_use, MachineUse, RunningCommand};
pub use crate::nodes::heartbeat::{NodeProbe, ProbeClient, PROBE_RUN_ID};
pub use crate::nodes::mem_signal::{
    format_memory_signal_line, held_memory, parse_swap_total_mb, parse_swap_used_mb, signed, swap_reason_it, swap_signs,
    swap_verdict, FileMemSampleStore, HeldMemory, MemSample, MemSampleStore, MemSignal, SignalLine, SwapVerdict,
    MEM_SAMPLE_GAP_MS, MEM_WINDOW_MS,
};
pub use crate::nodes::offload_orphans::{pick_orphans, sweep_offload_orphans, OffloadDeps, OffloadRound, OffloadSweep, SystemOffload};
pub use crate::nodes::orphan_tools::{finalize_orphan_tool, format_orphan_park_plan, plan_orphan_park, OrphanParkPlan, ORPHAN_ERROR_PERMISSION, ORPHAN_ERROR_RUNNING};
pub use crate::nodes::run_brief::{node_run_description, node_run_language, with_node_run_language};
pub use crate::nodes::run_rules::{
    create_run_with_bundle, has_late_person_comment, is_node_child_run, is_node_mirror, is_prerequisite_refusal, observe_run,
    report_fingerprint, topic_is_node_run, BundleReach, LateCommentGate, PublishBlocks, StallWatch, ThreadComment,
    CARD_BUNDLE_LADDER, NODE_COMMENT_NOTE, NODE_RUN_CREATE_CODE, NODE_RUN_CREATE_ERROR, NODE_STALL_MS, PUBLISH_BLOCK_MS,
};
pub use crate::nodes::silent_nodes::{paused_board_notes, run_silent_node_cure, CureReport, SampledMachine, OWNED_TABLES};
pub use crate::nodes::stale_sweep::StaleSweep;
pub use crate::nodes::stay_local::{classify_origin, classify_stay_local, decide_stay_local, mac_only_word, run_stay_local_sweep, StayLocalSweep, StayLocalVerdict};
pub use crate::nodes::transport::{FetchRequest, FetchResponse, HttpTransport, Transport};
pub use crate::nodes::ui_state_cleanup::{
    drop_archived_browser_panes, drop_archived_browser_panes_in_db, purge_archived_browser_panes, purge_orphan_topic_refs,
    CleanupReport,
};
