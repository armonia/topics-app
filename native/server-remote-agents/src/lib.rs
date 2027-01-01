//! External agents of the Topics server: ACP processes (`acp`) and Claude Code
//! cloud sessions (`cloud`), behind the small [`provider::Provider`] trait, and
//! [`adapter`], which gives them to the provider registry.
//!
//! No global state: whatever the Bun server imported (settings, events,
//! database) comes in as a parameter or as a trait ([`acp::AcpHost`]).

#[path = "../../turn-host/src/outbound_client.rs"]
mod outbound_client;
pub mod acp;
mod acp_host;
pub mod adapter;
pub mod cloud;
pub mod commands;
pub mod provider;
mod util;

pub use util::topic_workspace_blocking;
