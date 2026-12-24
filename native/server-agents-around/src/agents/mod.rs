//! Area: agents. Sub-agents, provider blocks, wakes, and what a session remembers
//! about the commands of an agent.

pub mod agent_engine_settings;
pub mod agent_guard_rank;
pub mod agent_tools_settings;
pub mod background_bash_record;
pub mod dead_run_note;
pub mod delegation_policy;
pub mod hook_order;
mod js;
pub mod jsonl_tail_window;
pub mod kickoff_lessons;
pub mod native_command_registry;
pub mod ndjson_lines;
pub mod night_mode;
pub mod nudge_gate;
pub mod reasoning_default;
pub mod subagent_births;
pub mod subagent_bundle;
pub mod subagent_exit;
pub mod subagent_launch;
pub mod subagent_migration;
pub mod subagent_seed;
pub mod subagent_wait_events;
pub mod thinking_generation;
pub mod wake_breaker;
pub mod wake_window;
