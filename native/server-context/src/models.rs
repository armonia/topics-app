//! What `core` says about a model, for the two context routes: its window
//! (`shared/context-window.ts`), its price (`shared/model-pricing.ts`) and the
//! Claude ids (`shared/claude-model-id.ts`).

use std::collections::HashMap;

pub const DEFAULT_WINDOW: u64 = 1_000_000;
const LONG_WINDOW: u64 = 1_000_000;
const LONG_MARKERS: [&str; 5] = ["[1m]", "-1m", ":1m", "1m-context", "context-1m"];
const FAMILIES: [&str; 5] = ["fable", "mythos", "opus", "sonnet", "haiku"];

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

#[derive(Clone, Copy)]
pub struct Price {
    input: f64,
    cache_read: f64,
    /// (prompt tokens over which it applies, input).
    long: Option<(f64, f64)>,
}

const fn price(input: f64, cache_read: f64) -> Price {
    Price {
        input,
        cache_read,
        long: None,
    }
}

/// Input USD per million tokens and the cache read factor: all these routes price.
const PRICES: [(&str, Price); 27] = [
    ("claude-fable-5-2", price(10.0, 0.025)),
    ("claude-fable-5-1", price(10.0, 0.025)),
    ("claude-mythos-5-1", price(10.0, 0.025)),
    ("claude-fable-5", price(10.0, 0.1)),
    ("claude-mythos-5", price(10.0, 0.1)),
    ("claude-opus-5-6", price(4.0, 0.05)),
    ("claude-opus-5-5", price(4.0, 0.05)),
    ("claude-opus-5", price(5.0, 0.1)),
    ("claude-opus-4-8", price(5.0, 0.1)),
    ("claude-opus-4-7", price(5.0, 0.1)),
    ("claude-opus-4-6", price(5.0, 0.1)),
    ("claude-sonnet-5-6", price(2.0, 0.05)),
    ("claude-sonnet-5-5", price(2.0, 0.05)),
    ("claude-sonnet-5", price(2.0, 0.1)),
    ("claude-sonnet-4-6", price(3.0, 0.1)),
    (
        "claude-haiku-5-5",
        Price {
            input: 0.1,
            cache_read: 0.1,
            long: Some((100_000.0, 0.5)),
        },
    ),
    ("claude-haiku-4-5", price(1.0, 0.1)),
    ("claude-opus-4-5", price(5.0, 0.1)),
    ("claude-opus-4-1", price(15.0, 0.1)),
    ("claude-sonnet-4-5", price(3.0, 0.1)),
    ("claude-opus-4-20250514", price(15.0, 0.1)),
    ("claude-sonnet-4-20250514", price(3.0, 0.1)),
    ("claude-3-7-sonnet", price(3.0, 0.1)),
    ("claude-3-5-haiku", price(0.8, 0.1)),
    ("gpt-4o", price(2.5, 0.1)),
    ("gpt-4o-mini", price(0.15, 0.1)),
    ("gpt-o3", price(10.0, 0.1)),
];
const O3_MINI: Price = price(1.1, 0.1);

fn digits(s: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
}

/// `parseClaudeModelId`: the family and `major * 100 + minor`.
fn claude_id(id: &str) -> Option<(&'static str, u32)> {
    let lower = id.trim().to_lowercase();
    let bare = strip_bracket(&lower);
    let rest = bare.strip_prefix("claude-")?;
    let mut parts = rest.split('-');
    let family = *FAMILIES.iter().find(|f| Some(**f) == parts.clone().next())?;
    parts.next();
    let mut numbers: Vec<&str> = parts.collect();
    if numbers.last().is_some_and(|d| digits(d, 8, 8)) {
        numbers.pop();
    }
    if !(1..=2).contains(&numbers.len()) || !numbers.iter().all(|n| digits(n, 1, 2)) {
        return None;
    }
    let at = |i: usize| numbers.get(i).and_then(|n| n.parse::<u32>().ok()).unwrap_or(0);
    Some((family, at(0) * 100 + at(1)))
}

/// `/\[[^\]]*\]\s*$/` removed.
fn strip_bracket(text: &str) -> &str {
    let end = text.trim_end();
    if !end.ends_with(']') {
        return text;
    }
    let body = &end[..end.len() - 1];
    let from = body.rfind(']').map_or(0, |i| i + 1);
    body[from..].find('[').map_or(text, |i| &text[..from + i])
}

fn newest<'a>(family: &str, keys: impl Iterator<Item = &'a str>) -> Option<(&'a str, u32)> {
    let mut best: Option<(&str, u32)> = None;
    for key in keys {
        if let Some((f, rank)) = claude_id(key) {
            if f == family && best.is_none_or(|b| rank > b.1) {
                best = Some((key, rank));
            }
        }
    }
    best
}

/// The newest row of the family, when the id is newer than every row of it.
fn newer_than<'a>(id: &str, keys: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    let (family, rank) = claude_id(id)?;
    newest(family, keys).filter(|n| rank > n.1).map(|n| n.0)
}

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
    if let Some(tokens) = newer_than(last, window_keys()).and_then(window_row) {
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
    if matches!(alias, "opus" | "sonnet" | "haiku") {
        if let Some(tokens) = newest(alias, window_keys()).and_then(|n| window_row(n.0)) {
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
        tokens: (used + 0.5).floor() as u64,
        known: false,
    }
}

fn price_row(key: &str) -> Option<Price> {
    if key == "gpt-o3-mini" {
        return Some(O3_MINI);
    }
    PRICES.iter().find(|p| p.0 == key).map(|p| p.1)
}

fn price_keys() -> impl Iterator<Item = &'static str> {
    PRICES.iter().map(|p| p.0).chain(["gpt-o3-mini"])
}

fn without_date(id: &str) -> &str {
    match id.rsplit_once('-') {
        Some((head, date)) if digits(date, 8, 8) => head,
        _ => id,
    }
}

/// A runtime prefix (`claude-code:`) and the provider spellings removed.
fn normalize(model: &str) -> String {
    const RUNTIMES: [&str; 8] = ["topics", "claude-code", "codex", "jcode", "claude", "openai", "gemini", "muse"];
    let mut m = model.trim().to_lowercase();
    if let Some((prefix, rest)) = m.split_once(':') {
        if RUNTIMES.contains(&prefix) {
            m = rest.to_string();
        }
    }
    let mut s = strip_bracket(&m).trim().to_string();
    // `-v1:0`
    if let Some((head, tail)) = s.rsplit_once(':') {
        if let Some((stem, v)) = head.rsplit_once("-v") {
            if digits(v, 1, 9) && digits(tail, 1, 9) {
                s = stem.to_string();
            }
        }
    }
    if let Some((head, tail)) = s.rsplit_once(':') {
        if !tail.is_empty() && tail.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') {
            s = head.to_string();
        }
    }
    if let Some((_, last)) = s.rsplit_once('/') {
        s = last.to_string();
    }
    if let Some(at) = s.find("anthropic.") {
        let region = &s[..at];
        let regional = region
            .strip_suffix('.')
            .is_some_and(|r| (2..=4).contains(&r.len()) && r.chars().all(|c| c.is_ascii_lowercase()));
        if region.is_empty() || regional {
            s = s[at + "anthropic.".len()..].to_string();
        }
    }
    if let Some((head, date)) = s.rsplit_once('@') {
        if digits(date, 8, 8) {
            s = format!("{head}-{date}");
        }
    }
    let hyphenated = dotted_version(&s);
    if price_row(&hyphenated).is_some() || price_row(without_date(&hyphenated)).is_some() {
        hyphenated
    } else {
        s
    }
}

/// `claude-opus-4.8` read as `claude-opus-4-8`.
fn dotted_version(id: &str) -> String {
    for family in FAMILIES {
        let Some(at) = id.find(&format!("claude-{family}-")) else {
            continue;
        };
        let from = at + "claude--".len() + family.len();
        let major = id[from..].bytes().take_while(u8::is_ascii_digit).count();
        let rest = &id[from + major..];
        let Some(after) = rest.strip_prefix('.') else { continue };
        let minor = after.bytes().take_while(u8::is_ascii_digit).count();
        let tail = &after[minor..];
        if major > 0 && minor > 0 && (tail.is_empty() || tail.starts_with('-')) {
            return format!("{}-{after}", &id[..from + major]);
        }
    }
    id.to_string()
}

pub fn model_price(model: &str) -> Option<Price> {
    let lower = normalize(model);
    if let Some(own) = price_row(&lower).or_else(|| price_row(without_date(&lower))) {
        return Some(own);
    }
    if let Some(row) = newer_than(&lower, price_keys()) {
        return price_row(row);
    }
    let mut keys: Vec<&str> = price_keys().collect();
    keys.sort_by_key(|k| std::cmp::Reverse(k.len()));
    if let Some(hit) = keys.iter().find(|k| lower.contains(*k)) {
        return price_row(hit);
    }
    let family = claude_id(&lower)
        .map(|c| c.0)
        .or_else(|| FAMILIES.into_iter().find(|f| lower.contains(f)));
    if let Some(family) = family {
        let row = newest(family, price_keys()).or_else(|| (family == "mythos").then(|| newest("fable", price_keys())).flatten());
        if let Some(row) = row {
            return price_row(row.0);
        }
    }
    if lower.contains("o3-mini") {
        return Some(O3_MINI);
    }
    lower.contains("o3").then(|| price_row("gpt-o3")).flatten()
}

/// The price of reading `tokens` again from the cache, in USD.
pub fn cache_read_usd(model: &str, tokens: f64) -> f64 {
    let Some(row) = model_price(model) else { return 0.0 };
    let input = match row.long {
        Some((over, input)) if tokens > over => input,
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
