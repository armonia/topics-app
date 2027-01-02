//! The task and board routes of the Topics server (ownership voice
//! `tasks-routes`): `/api/boards/*`, `/api/all-boards/*`, the session and
//! orchestrator task surfaces and the guest one.
//!
//! [`TasksApi`] answers a request; everything owned by another voice is behind
//! [`Ports`]. The public functions below are what other voices import from
//! these files today.

pub mod api;
mod board;
mod board_list;
mod call;
mod card_answers;
mod card_refs;
mod deploy;
pub use topics_server_core::etag::tag as etag_of;
mod git;
mod guards;
mod guests;
mod intake;
mod local_waits;
mod not_done;
mod other_board;
mod owner_archive;
mod owners;
mod patch;
pub mod ports;
mod reap;
mod routed_answer;
mod router;
mod scheduled_change;
mod delivery;
mod feed;
mod routes;
mod settings;
mod shared;
mod spend;

pub use delivery::REISSUE_HEADER;
pub use api::{Identity, Job, Outcome, Reply, Request, TasksApi, ROUTES};
pub use git::{own_branch_files, own_changes_between, own_commit_files, own_commits_since, run_git_cap, GitRun, OwnCommit};
pub use guests::{match_guest_task_action, GuestAction};
pub use ports::{Answer, Forward, PortError, Ports, PreviewRun, NAMES};
pub use reap::{reap_after_land, reap_attempt_workspace, sweep_remote_delivery, Sweep};
pub use shared::{emit_review_ready_edge, error_status, is_server_repo};
