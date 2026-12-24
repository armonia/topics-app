//! `lib/empty-turn-headstone.ts`: the notice of an empty turn that was not
//! ours, and when the spontaneous turn that follows may reuse its row.

use serde_json::Value;

use super::js_values::{date_parse, kind, trim};

pub const HEADSTONE_PREFIX: &str = "⚠️ Nessuna risposta:";
pub const HEADSTONE_WINDOW_MS: i64 = 120_000;

#[derive(Debug, Clone)]
pub struct RowToReuse {
    pub role: String,
    pub content: String,
    pub tool_calls_json: Option<String>,
    pub blocks_json: Option<String>,
    pub timestamp: String,
    pub partial: bool,
}

fn empty_list(raw: Option<&str>) -> bool {
    let text = trim(raw.unwrap_or(""));
    if matches!(text, "" | "[]" | "null") {
        return true;
    }
    matches!(serde_json::from_str::<Value>(text), Ok(Value::Array(items)) if items.is_empty())
}

fn only_the_error_block(raw: Option<&str>) -> bool {
    if empty_list(raw) {
        return true;
    }
    match serde_json::from_str::<Value>(raw.unwrap_or("")) {
        Ok(Value::Array(blocks)) => blocks.len() == 1 && kind(&blocks[0]) == "error",
        _ => false,
    }
}

pub fn is_reusable_headstone(row: Option<&RowToReuse>, now_ms: i64, window_ms: i64) -> bool {
    let Some(row) = row else { return false };
    if row.role != "assistant" || row.partial || !row.content.starts_with(HEADSTONE_PREFIX) {
        return false;
    }
    if !empty_list(row.tool_calls_json.as_deref()) || !only_the_error_block(row.blocks_json.as_deref()) {
        return false;
    }
    let Some(born) = date_parse(&row.timestamp) else { return false };
    let age = now_ms - born;
    age >= 0 && age <= window_ms
}
