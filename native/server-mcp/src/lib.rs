//! The `mcp` slice of the Rust server: the tools Topics offers to agents, the
//! MCP server that serves them, the gateway for child MCP servers, the listening
//! ports of the machine and the import of CLI transcripts.

#[path = "../../turn-host/src/outbound_client.rs"]
mod outbound_client;
pub mod api;
pub mod bridge_argv;
pub mod catalog;
pub mod extras;
pub mod gateway;
pub mod held;
pub mod http;
pub mod inventory;
pub mod js;
pub mod listening;
pub mod port_owner;
pub mod ports;
pub mod routes;
pub mod server;
pub mod squatter;
pub mod tools;
pub mod transcript;

pub use api::*;
