//! How much history a chat with a list of tools (CHAT-FORK-06) carries when its
//! session is rebuilt from the rows (CHAT-FORK-07).
//!
//! Every other chat is brought back to a small size (`REHYDRATE_WINDOW_TOKENS`),
//! because it goes on for many turns and pays that history again at each one. A
//! limited chat is born to read a history and answer once: cut there, a
//! retrospective of a long chat only saw its last days.

use super::compaction::{compact, window_for, CompactOptions, COMPACT_AT};
use super::deps::ImageNotes;
use crate::api::{AgentMessage, Content};
use crate::ports::EngineHost;

/// Characters per token of plain conversation in Italian, the densest language
/// measured: 2.1 to 2.3 on answers without tools nor thinking (23/12/2026).
/// The 4 of the estimate would send twice what fits.
const TEXT_CHARS_PER_TOKEN: f64 = 2.2;
/// With calls and results in it.
const TOOL_CHARS_PER_TOKEN: f64 = 1.64;
/// Kept for the system prompt, the tools and the question. Past it there is still `1 - COMPACT_AT` of the window.
const RESERVED_TOKENS: f64 = 20_000.0;

fn density(with_tools: bool) -> f64 {
    if with_tools { TOOL_CHARS_PER_TOKEN } else { TEXT_CHARS_PER_TOKEN }
}

/// The characters of history that fit `model`, below the point where the running turn would compact them.
pub fn limited_history_chars(model: &str, with_tools: bool, host: &dyn EngineHost) -> usize {
    ((COMPACT_AT * window_for(model, host) as f64 - RESERVED_TOKENS) * density(with_tools)).floor().max(0.0) as usize
}

pub fn fit_limited_history(messages: &[AgentMessage], model: &str, host: &dyn EngineHost, notes: &dyn ImageNotes) -> Vec<AgentMessage> {
    let ratio = density(messages.iter().any(|m| !matches!(m.content, Content::Text(_))));
    let options = CompactOptions {
        window_tokens: Some(window_for(model, host) as f64),
        overhead_chars: (RESERVED_TOKENS * ratio) as usize,
        chars_per_token: Some(ratio),
        compact_at: Some(COMPACT_AT),
        compact_to: Some(COMPACT_AT),
        clip_at: None,
    };
    compact(messages, options, notes).messages
}
