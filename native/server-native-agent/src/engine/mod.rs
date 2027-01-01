//! The turn loop, compaction and the history it works on.

use std::sync::Arc;

use crate::ports::EngineHost;

pub mod agent_loop;
pub mod compaction;
pub mod context_window;
pub mod deps;
pub mod history_rehydrate;
pub mod history_source;
pub mod limited_history;
pub mod long_window;
pub mod repair;
pub mod request;
pub mod retry;
pub mod sse;
pub mod text;
pub mod user_words;
pub mod wire;

pub use agent_loop::{run_agent_turn, AgentTurnOptions, TurnOutcome};
pub use user_words::{person_words_of_rows, PersonWord};
pub use compaction::{compact_to_budget, estimate_tokens, DROPPED};

/// What the loop works with: the host's functions, the other parts of the
/// crate, and the HTTP client of the process.
#[derive(Clone)]
pub struct Engine {
    pub host: Arc<dyn EngineHost>,
    pub deps: Arc<dyn deps::AgentDeps>,
    pub client: reqwest::Client,
}

impl deps::ImageNotes for Engine {
    fn image_size(&self, head: &[u8]) -> Option<(u64, u64)> {
        self.host.image_size(head)
    }

    fn image_caption_path(&self, text: &str) -> Option<String> {
        self.deps.image_caption_path(text)
    }
}
