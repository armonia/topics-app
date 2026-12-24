//! The `provider` area: the SDK provider (`providers/claude.ts`), the model
//! catalog of the installed CLI, its argv, launch and stream decoding.

pub mod anthropic_http;
pub mod api_adapter;
pub mod api_outage;
pub mod args;
pub mod claude_api;
pub mod cli_compat;
pub mod cli_launch;
pub mod compaction;
pub mod events;
pub mod history_replay;
pub mod js;
pub mod models;
pub mod row_turn;
pub mod subscription;
pub mod usage_limit;
pub mod user_event_text;
pub mod user_turn;

#[cfg(test)]
mod tests;
