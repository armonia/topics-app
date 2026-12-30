//! What `core` says about a model, for the two context routes: its window
//! (`shared/context-window.ts`), its price (`shared/model-pricing.ts`) and the
//! Claude ids (`shared/claude-model-id.ts`).

use std::collections::HashMap;

use topics_server_shared::shared::claude_model_id::{newer_than_table_key, newest_key_of_family, ClaudeFamily};
use topics_server_shared::shared::model_pricing::model_price;

pub const DEFAULT_WINDOW: u64 = 1_000_000;
const LONG_WINDOW: u64 = 1_000_000;
const LONG_MARKERS: [&str; 5] = ["[1m]", "-1m", ":1m", "1m-context", "context-1m"];

/// In the order of the source table: ties of equal length go to the first.
const WINDOWS: [(&str, u64); 29] = [
    ("claude-fable-5", 1_000_000),
    ("claude-mythos-5", 1_000_000),
    ("claude-opus-5-6", 1_000_000),
    ("claude-sonnet-5-6", 1_000_000),
    ("claude-opus-5-5", 1_000_000),
    ("claude-sonnet-5-5", 1_000_000),
    ("claude-haiku-5-5", 1_000_000),
    ("claude-opus-5", 200_000),
    ("claude-opus-4-8", 1_000_000),
    ("claude-opus-4-7", 200_000),
    ("claude-opus-4-6", 200_000),
    ("claude-opus-4-5", 200_000),
    ("claude-opus-4", 200_000),
    ("claude-sonnet-5", 200_000),
    ("claude-sonnet-4-6", 200_000),
    ("claude-sonnet-4", 200_000),
    ("claude-haiku-3-5", 200_000),
    ("claude-haiku-4-5", 200_000),
    ("gpt-4o-mini", 128_000),
    ("gpt-4o", 128_000),
    ("gpt-4-1", 1_047_576),
    ("gpt-4.1", 1_047_576),
    ("gpt-5-codex", 400_000),
    ("gpt-5", 400_000),
    ("o3-mini", 200_000),
    ("o3", 200_000),
    ("gemini-2-5-pro", 1_048_576),
    ("gemini-2.5-pro", 1_048_576),
    ("muse-spark", 1_007_997),
];

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Window {
    pub tokens: u64,
    pub known: bool,
}

fn window_row(key: &str) -> Option<u64> {
    WINDOWS.iter().find(|w| w.0 == key).map(|w| w.1)
}

fn window_keys() -> impl Iterator<Item = &'static str> {
    WINDOWS.iter().map(|w| w.0)
}

/// The table alone, without what a provider declares.
pub fn table_window(model: Option<&str>) -> Window {
    let known = |tokens| Window { tokens, known: true };
    let unknown = Window {
        tokens: DEFAULT_WINDOW,
        known: false,
    };
    let Some(model) = model.filter(|m| !m.is_empty()) else {
        return unknown;
    };
    let lower = model.to_lowercase();
    if LONG_MARKERS.iter().any(|m| lower.contains(m)) {
        return known(LONG_WINDOW);
    }
    let last = lower.rsplit([':', '/']).next().unwrap_or(&lower);
    if let Some(tokens) = newer_than_table_key(last, &window_keys().collect::<Vec<_>>()).and_then(window_row) {
        return known(tokens);
    }
    let mut keys: Vec<&str> = window_keys().collect();
    keys.sort_by_key(|k| std::cmp::Reverse(k.len()));
    if let Some(tokens) = keys.iter().find(|k| lower.contains(*k)).and_then(|k| window_row(k)) {
        return known(tokens);
    }
    // A CLI alias, maybe behind a runtime prefix.
    let alias = match lower.split_once(':') {
        Some((prefix, rest))
            if prefix.starts_with(|c: char| c.is_ascii_lowercase())
                && prefix.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') =>
        {
            rest
        }
        _ => &lower,
    };
    if let Some(family) = ClaudeFamily::parse(alias).filter(|_| matches!(alias, "opus" | "sonnet" | "haiku")) {
        if let Some(tokens) = newest_key_of_family(family, window_keys()).and_then(window_row) {
            return known(tokens);
        }
    }
    if lower.contains("fable") || lower.contains("mythos") {
        return known(LONG_WINDOW);
    }
    if ["haiku", "opus", "sonnet"].iter().any(|f| lower.contains(f)) {
        return known(200_000);
    }
    unknown
}

/// `contextWindowFor` of the server: a declared window beats the table.
pub fn window(model: Option<&str>, declared: &HashMap<String, u64>) -> Window {
    match model.and_then(|m| declared.get(&m.to_lowercase())) {
        Some(&tokens) if tokens > 0 => Window { tokens, known: true },
        _ => table_window(model),
    }
}

/// A prompt that was answered cannot be larger than its window.
pub fn covering(window: Window, model: Option<&str>, used: f64) -> Window {
    if used <= window.tokens as f64 {
        return window;
    }
    let lower = model.unwrap_or("").to_lowercase();
    if ["opus", "sonnet"].iter().any(|f| lower.contains(f)) && used <= LONG_WINDOW as f64 {
        return Window {
            tokens: LONG_WINDOW,
            known: window.known,
        };
    }
    Window {
        tokens: topics_server_js::round(used) as u64,
        known: false,
    }
}

/// The price of reading `tokens` again from the cache, in USD.
pub fn cache_read_usd(model: &str, tokens: f64) -> f64 {
    let Some(row) = model_price(model) else { return 0.0 };
    let input = match row.long_prompt {
        Some(long) if tokens > long.over => long.input,
        _ => row.input,
    };
    (tokens * input * row.cache_read) / 1_000_000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_and_prices() {
        let tokens = |m| table_window(Some(m)).tokens;
        assert_eq!(tokens("claude-opus-5"), 200_000);
        assert_eq!(tokens("claude-opus-5[1m]"), 1_000_000);
        assert_eq!(tokens("claude-opus-5-9"), 1_000_000);
        assert_eq!(tokens("claude-code:sonnet"), 1_000_000);
        assert!(!table_window(Some("unheard-of")).known);
        assert!((cache_read_usd("claude-code:claude-opus-4.8", 1_000_000.0) - 0.5).abs() < 1e-9);
        assert!((cache_read_usd("eu.anthropic.claude-sonnet-4-5-v1:0", 1_000_000.0) - 0.3).abs() < 1e-9);
        assert_eq!(cache_read_usd("unheard-of", 10.0), 0.0);
    }
}
