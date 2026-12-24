//! The voice calls of the Topics server as a library: the state of a call, the
//! audio both ways, the interruption of whoever is talking. A port of
//! `server/services/voice-call`, with no transport, no runtime and no global
//! state: what the Bun modules import from outside is a parameter or a trait.
//! The one exception is `socket`, the axum end of the channel's WebSocket.
//!
//! Log events, prompts and messages stay as the Bun server writes them: they are
//! the product's Italian, and the channel and the bench read them.

// `re!` compiles each pattern once, also when it is used inside a loop.
#![allow(clippy::regex_creation_in_loops)]

pub mod brain;
pub mod bridge;
mod call;
pub mod clock;
pub mod config;
pub mod fillers;
pub mod gemini;
pub mod js;
pub mod memory;
pub mod natural;
pub mod pcm;
pub mod prompts;
pub mod record;
pub mod rules;
pub mod session;
pub mod socket;
pub mod whisper;

pub use call::{Call, CallConfig, CallOutcome, CallPort, CallSpec, Line};

fn gemini_session_options(cfg: &CallConfig, system: String, tools: serde_json::Value) -> session::SessionOptions {
    session::SessionOptions {
        key: cfg.key.clone(),
        model: cfg.model.clone(),
        system,
        tools,
        speaks_while_thinking: cfg.speaks_while_thinking,
        voice: cfg.voice.clone(),
    }
}
