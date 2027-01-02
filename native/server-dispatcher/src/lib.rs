//! The task dispatcher: the side-effect layer that turns a card in `todo` into
//! a headless agent turn (`server/services/task-dispatcher*.ts`).

pub mod api;
pub mod support;
pub mod spend_cap;
pub mod ports_remote;
pub mod remote;
pub mod remote_host;
pub mod remote_node_empty;
pub mod ports_helpers;
pub mod free;
pub mod delegated;
pub mod carryover;

pub mod engine;
pub mod ports;
pub mod state;
pub mod types;

#[cfg(any(test, feature = "fake"))]
pub mod fake;

pub mod ports_admission;
pub mod ports_claim;
pub mod ports_core;
pub mod ports_events;
pub mod ports_fallback;
pub mod ports_fanout;
pub mod ports_kickoff;
pub mod ports_launch;
pub mod ports_overflow;
pub mod ports_queue;
pub mod ports_reconcile;
pub mod ports_resume;
pub mod ports_tick;
pub mod ports_turn_end;
pub mod ports_usage;

pub mod admission;
pub mod boot_launch;
pub mod claim;
pub mod core;
pub mod events;
mod pr_gate;
pub mod fallback;
pub mod fanout;
pub mod heat_card_gate;
pub mod hold;
pub mod kickoff;
pub mod launch;
pub mod overflow;
pub mod owed_answers;
pub mod queue;
pub mod reconcile;
pub mod resume;
pub mod resume_rules;
pub mod runs;
pub mod tick;
pub mod turn_end;
pub mod usage;

#[cfg(test)]
mod concurrency_test;
#[cfg(test)]
mod delegated_authority_test;
#[cfg(test)]
mod overflow_pictures_test;
#[cfg(test)]
mod resume_test;
#[cfg(test)]
mod restart_test;
