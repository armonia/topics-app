//! `server/context/`, `routes/chat-context.ts`, `boot/resolve-context-topic.ts`.

pub mod adapt;
pub mod assemble;
pub mod chat_turn;
pub mod driver;
pub mod inline_sent;
pub mod resolve_topic;
pub mod snapshots;

use crate::api::ProviderContextStrategy;

/// `getProviderStrategy`: the declared strategy, else from the `history` capability.
pub fn provider_strategy(declared: Option<ProviderContextStrategy>, has_history: bool) -> ProviderContextStrategy {
    declared.unwrap_or(if has_history { ProviderContextStrategy::HistoryAware } else { ProviderContextStrategy::InlineSystem })
}

pub use driver::drive;
