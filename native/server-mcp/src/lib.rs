//! The `mcp` slice of the Rust server: the tools Topics offers to agents, the
//! MCP server that serves them, the gateway for child MCP servers, the listening
//! ports of the machine and the import of CLI transcripts.

pub mod api;
pub mod catalog;
pub mod http;
pub mod js;
pub mod ports;
pub mod server;
pub mod tools;

pub use api::*;
