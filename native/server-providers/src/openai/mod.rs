//! The OpenAI wire and the providers that speak it, plus the pieces the CLI
//! providers share: the exec child, the handoff of a chat to a fresh session,
//! the reading of a tool call still being written or waiting for an answer.

pub mod ask_user;
pub mod background_probes;
pub mod compatible;
pub mod compatible_config;
mod driver;
pub mod endpoint_registry;
pub mod exec_turn;
pub mod handoff;
pub mod partial_tool_input;
pub mod ports;
pub mod prompt_cache;
pub mod provider;
pub mod text;
pub mod wire;

pub use driver::drive;
