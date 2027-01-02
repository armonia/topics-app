//! The AI providers of the Topics server: Codex, Muse, the OpenAI-compatible
//! engines and the choice of which one answers. Nothing here is switched on
//! until a slice asks for it.

#[path = "../../turn-host/src/outbound_client.rs"]
mod outbound_client;
pub mod api;
pub mod claude_api_adapter;
pub mod claude_code_adapter;
pub mod codex;
pub mod core;
pub mod host;
pub mod muse;
pub mod openai;
pub mod ports;
pub mod registry;

pub use api::*;
