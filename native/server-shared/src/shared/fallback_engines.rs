//! `shared/fallback-engines.ts`.

use serde_json::Value;

use crate::shared::types::wire_enum;

wire_enum! {
    /// The engines a card may fall back to; the order is the built-in one.
    FallbackEngine {
        Claude = "claude",
        Codex = "codex",
        Jcode = "jcode",
    }
}

pub const FALLBACK_ENGINES: &[FallbackEngine] = FallbackEngine::ALL;

pub fn is_fallback_engine(e: &Value) -> bool {
    e.as_str().and_then(FallbackEngine::parse).is_some()
}
