//! The AI providers of the Topics server: Codex, Muse, the OpenAI-compatible
//! engines and the choice of which one answers. Nothing here is switched on
//! until a slice asks for it.

pub mod api;

pub use api::*;
