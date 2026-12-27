//! How full a memory index is (`server/memory/index-budget.ts`).

use super::util::js_round;

/// `MEMORY_INDEX_MAX_LINES` and `MEMORY_INDEX_MAX_CHARS` of `server/lib/native-parity.ts`.
pub const MEMORY_INDEX_MAX_LINES: f64 = 200.0;
pub const MEMORY_INDEX_MAX_CHARS: f64 = 25_000.0;
pub const INDEX_BUDGET_WARN_RATIO: f64 = 0.6;

#[derive(Debug, Clone, Copy, serde::Deserialize)]
pub struct IndexSize {
    pub chars: f64,
    pub lines: f64,
}

pub fn index_usage_percent(index: Option<IndexSize>) -> Option<f64> {
    let index = index?;
    Some(js_round((index.chars / MEMORY_INDEX_MAX_CHARS).max(index.lines / MEMORY_INDEX_MAX_LINES) * 100.0))
}

pub fn index_near_limit(index: Option<IndexSize>) -> bool {
    index.is_some_and(|i| {
        i.chars > MEMORY_INDEX_MAX_CHARS * INDEX_BUDGET_WARN_RATIO || i.lines > MEMORY_INDEX_MAX_LINES * INDEX_BUDGET_WARN_RATIO
    })
}
