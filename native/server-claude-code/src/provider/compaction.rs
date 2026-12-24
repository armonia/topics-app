//! The `compact_boundary` frame (`providers/claude/compaction.ts`).

use serde::Serialize;
use serde_json::Value;

use super::js;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CompactTrigger {
    Auto,
    Manual,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionMarker {
    pub trigger: CompactTrigger,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_tokens: Option<f64>,
    /// Backfilled by the route from the next `result`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_tokens: Option<f64>,
}

/// The first of `keys` that is there and not `null` (`a ?? b ?? c`).
fn first<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().filter_map(|k| value.get(k)).find(|v| !v.is_null())
}

fn is_compact_boundary(event: &Value) -> bool {
    event["type"] == "system" && event["subtype"] == "compact_boundary"
}

pub fn parse_compact_boundary(event: &Value) -> Option<CompactionMarker> {
    if !is_compact_boundary(event) {
        return None;
    }
    let meta = first(event, &["compact_metadata", "compactMetadata", "metadata", "compaction"]).filter(|m| m.is_object()).unwrap_or(&Value::Null);
    let raw = first(meta, &["trigger", "reason"]).or_else(|| first(event, &["trigger"])).map(js::string).unwrap_or_default();
    let trigger = match raw.to_lowercase().as_str() {
        "auto" | "automatic" => CompactTrigger::Auto,
        "manual" | "user" => CompactTrigger::Manual,
        _ => CompactTrigger::Unknown,
    };
    let pre_tokens = first(meta, &["pre_tokens", "preTokens", "pre_token_count", "tokens_before"]).and_then(Value::as_f64).filter(|n| *n >= 0.0);
    Some(CompactionMarker { trigger, pre_tokens, post_tokens: None })
}
