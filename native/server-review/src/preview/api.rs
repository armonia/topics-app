//! Public surface of the `preview` group.

pub use super::abort::AbortSignal;
pub use super::browser::{PreviewBrowser, PreviewBrowserOptions, ShotFormat};
pub use super::chat::{chat_source_id, is_chat_source, CHAT_SOURCE_PREFIX};
pub use super::chat_diff::{changed_files_of_worktree, is_interface_file, worktree_touches_interface};
pub use super::chat_wiring::ChatPreviewWiring;
pub use super::command::{
    resolve_preview_command, DEEP_LINK_MARKER, PREVIEW_CONTRACT_READY_MS, PREVIEW_ON_NODE_READY_MS, PREVIEW_SCRIPT_CANDIDATES,
};
pub use super::engine_install::{install_webkit, parse_dry_run, run_bounded, CommandRunner, DryRun, InstallDeadlines, RunResult, SystemRunner};
pub use super::gates::{is_evidence_page, is_local_url, is_placeholder_page, names_no_page, preview_port_range};
pub use super::kind::{preview_type_of, PreviewKind, PreviewType};
pub use super::manager::PreviewManager;
pub use super::types::*;
pub use super::view::{pick_preview_view, PreviewView, NO_RELEVANT_PAGE};
