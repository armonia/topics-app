//! Area `processes` of the slice: agents' process trees, the swap freezer,
//! commands, terminals and the probes they run.

pub mod ports;

pub mod agent_tool_children;
pub mod census;
pub mod bridge;
pub mod command_runs;
pub mod command_services;
pub mod command_work;
pub mod command_redirect;
pub mod jsish;
pub mod lifecycle_losses;
pub mod live_terminals;
pub mod leftover_previews;
pub mod live_work;
pub mod offload_guard;
pub mod orphan_thaw;
pub mod probes;
pub mod run_leftovers;
pub mod browser_words;
pub mod subagent_remote;
mod freeze_screen;
pub mod swap_freeze;
pub mod system_load;
pub mod tcp_watch;

#[cfg(test)]
mod tests;
