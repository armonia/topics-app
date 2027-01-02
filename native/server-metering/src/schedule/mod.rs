//! The schedule area: when work runs, the jobs, what they launch and what they send.

pub mod agent;
pub mod api;
pub mod attention_sync;
pub mod card_action;
pub mod cards;
pub mod channel_job;
pub mod chat_door;
pub mod chat_switch;
pub mod command;
pub mod command_runner;
pub mod cron;
pub mod cron_cli;
pub mod deliver;
pub mod digest;
pub mod driver;
pub mod engine;
pub mod jobs;
pub mod ports;
pub mod power;
pub mod routes;
pub mod store;
pub mod time;
pub mod workflow;

#[cfg(test)]
mod chat_switch_tests;
#[cfg(test)]
mod tests;
