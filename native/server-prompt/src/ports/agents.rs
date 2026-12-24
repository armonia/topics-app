//! Ports of `agents`.

use std::future::Future;

/// `server/memory/index-budget.ts` (area "usage"). The arguments are those of
/// the store's index: UTF-16 length and line count.
pub trait IndexBudget {
    /// `indexNearLimit`.
    fn index_near_limit(&self, chars: usize, lines: usize) -> bool;
    /// `indexUsagePercent`.
    fn index_usage_percent(&self, chars: usize, lines: usize) -> f64;
}

/// What `compactNow` of the native engine answers.
#[derive(Debug, Clone, Copy)]
pub struct NativeCompact {
    pub compacted: bool,
    pub before: f64,
    pub after: Option<f64>,
}

/// What the context ceiling needs from the database modules and the providers.
pub trait CeilingPorts {
    /// `getSessionContext(db, sessionKey)?.usedTokens` (`server/db/session-context.ts`).
    fn used_tokens(&self, session_key: &str) -> Result<Option<f64>, String>;
    /// `insertCompactionMarkerIfNew` with `trigger: "auto"` (`server/db/compaction-markers.ts`).
    fn insert_compaction_marker(&self, session_key: &str, topic_id: Option<&str>, pre_tokens: f64, post_tokens: Option<f64>) -> Result<(), String>;
    /// The provider's `name`.
    fn provider_name(&self) -> String;
    /// `compactNow` of the provider. `None`: the provider has no such method.
    fn compact_now(&self, session_key: &str) -> Option<Result<NativeCompact, String>>;
    /// A bare `/compact` turn on a CLI session: `true` when it ends with `onDone`
    /// before `timeout_ms`, `false` on error, rejection or timeout.
    fn compact_cli(&self, session_key: &str, timeout_ms: u64) -> impl Future<Output = bool> + Send;
}
