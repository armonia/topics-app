//! `shared/model-pricing.ts`: prices in USD per million tokens.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use crate::shared::claude_model_id::{newer_than_table_key, newest_key_of_family, parse_claude_model_id, warn_guessed_row, ClaudeFamily, WINDOW_SUFFIX};
use crate::shared::model_maker::bare_model_id;
use crate::shared::types::js_trim;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Rates {
    pub input: f64,
    pub output: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct LongPrompt {
    pub over: f64,
    pub input: f64,
    pub output: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct ModelPrice {
    pub input: f64,
    pub output: f64,
    /// Cache hits and refreshes, as a fraction of `input`.
    #[serde(rename = "cacheRead")]
    pub cache_read: f64,
    #[serde(rename = "longPrompt", skip_serializing_if = "Option::is_none")]
    pub long_prompt: Option<LongPrompt>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fast: Option<Rates>,
}

/// The cache-read rate of every model without a rate of its own.
pub const STANDARD_CACHE_READ: f64 = 0.1;

const fn price(input: f64, output: f64, cache_read: f64) -> ModelPrice {
    ModelPrice { input, output, cache_read, long_prompt: None, fast: None }
}

const fn standard(input: f64, output: f64) -> ModelPrice {
    price(input, output, STANDARD_CACHE_READ)
}

const fn with_fast(row: ModelPrice, input: f64, output: f64) -> ModelPrice {
    ModelPrice { fast: Some(Rates { input, output }), ..row }
}

const HAIKU_5_5: ModelPrice =
    ModelPrice { long_prompt: Some(LongPrompt { over: 100_000.0, input: 0.5, output: 2.5 }), ..standard(0.1, 0.5) };

/// In the order of the TypeScript object: ties of the partial match follow it.
const PRICE_TABLE: &[(&str, ModelPrice)] = &[
    ("claude-fable-5-2", price(10.0, 50.0, 0.025)),
    ("claude-fable-5-1", price(10.0, 50.0, 0.025)),
    ("claude-mythos-5-1", price(10.0, 50.0, 0.025)),
    ("claude-fable-5", standard(10.0, 50.0)),
    ("claude-mythos-5", standard(10.0, 50.0)),
    ("claude-opus-5-6", with_fast(price(4.0, 20.0, 0.05), 8.0, 40.0)),
    ("claude-opus-5-5", with_fast(price(4.0, 20.0, 0.05), 8.0, 40.0)),
    ("claude-opus-5", with_fast(standard(5.0, 25.0), 10.0, 50.0)),
    ("claude-opus-4-8", with_fast(standard(5.0, 25.0), 10.0, 50.0)),
    ("claude-opus-4-7", standard(5.0, 25.0)),
    ("claude-opus-4-6", standard(5.0, 25.0)),
    ("claude-sonnet-5-6", price(2.0, 10.0, 0.05)),
    ("claude-sonnet-5-5", price(2.0, 10.0, 0.05)),
    ("claude-sonnet-5", standard(2.0, 10.0)),
    ("claude-sonnet-4-6", standard(3.0, 15.0)),
    ("claude-haiku-5-5", HAIKU_5_5),
    ("claude-haiku-4-5", standard(1.0, 5.0)),
    ("claude-opus-4-5", standard(5.0, 25.0)),
    ("claude-opus-4-1", standard(15.0, 75.0)),
    ("claude-sonnet-4-5", standard(3.0, 15.0)),
    ("claude-opus-4-20250514", standard(15.0, 75.0)),
    ("claude-sonnet-4-20250514", standard(3.0, 15.0)),
    ("claude-3-7-sonnet", standard(3.0, 15.0)),
    ("claude-3-5-haiku", standard(0.8, 4.0)),
    ("gpt-4o", standard(2.5, 10.0)),
    ("gpt-4o-mini", standard(0.15, 0.6)),
    ("gpt-o3", standard(10.0, 40.0)),
    ("gpt-o3-mini", standard(1.1, 4.4)),
];

fn row(key: &str) -> Option<ModelPrice> {
    PRICE_TABLE.iter().find(|(k, _)| *k == key).map(|(_, p)| *p)
}

fn keys() -> Vec<&'static str> {
    PRICE_TABLE.iter().map(|(k, _)| *k).collect()
}

fn pattern(text: &str) -> Regex {
    Regex::new(text).expect("a constant pattern")
}

/// What a gateway or a cloud wraps around the name, in the order it is peeled.
static WRAPPERS: LazyLock<[(Regex, &'static str); 5]> = LazyLock::new(|| {
    [
        (pattern(r"-v[0-9]+:[0-9]+\z"), ""),
        (pattern(r":[a-z0-9-]+\z"), ""),
        // `^.*\/`: `.` stops at a line break.
        (pattern(r"\A[^\n\r\x{2028}\x{2029}]*/"), ""),
        (pattern(r"\A(?:[a-z]{2,4}\.)?anthropic\."), ""),
        (pattern(r"@([0-9]{8})\z"), "-${1}"),
    ]
});
static DOTTED: LazyLock<Regex> = LazyLock::new(|| pattern(r"(claude-(?:opus|sonnet|haiku|fable|mythos)-[0-9]+)\.([0-9]+)"));

fn without_date(id: &str) -> &str {
    let at = id.len().checked_sub(9);
    match at.and_then(|at| id.get(at..)) {
        Some(tail) if tail.starts_with('-') && tail[1..].bytes().all(|b| b.is_ascii_digit()) => &id[..id.len() - 9],
        _ => id,
    }
}

fn normalize_model(model: &str) -> String {
    let bare = bare_model_id(model);
    let mut stripped = js_trim(&WINDOW_SUFFIX.replace(&bare, "")).to_string();
    for (re, with) in WRAPPERS.iter() {
        stripped = re.replace(&stripped, *with).into_owned();
    }
    // Dotted versions, only where `$` or `-` follows (a lookahead in Bun).
    let mut hyphenated = String::new();
    let mut done = 0;
    for m in DOTTED.captures_iter(&stripped) {
        let all = m.get(0).map_or(0..0, |g| g.range());
        if !matches!(stripped.as_bytes().get(all.end), None | Some(b'-')) {
            continue;
        }
        hyphenated.push_str(&stripped[done..all.start]);
        hyphenated.push_str(&format!("{}-{}", &m[1], &m[2]));
        done = all.end;
    }
    hyphenated.push_str(&stripped[done..]);
    if row(&hyphenated).is_some() || row(without_date(&hyphenated)).is_some() {
        hyphenated
    } else {
        stripped
    }
}

/// The row of a model: exact key, then the longest key it contains, then the
/// current model of the family.
pub fn model_price(model: &str) -> Option<ModelPrice> {
    if let Some(exact) = own_model_price(model) {
        return Some(exact);
    }
    let lower = normalize_model(model);
    if let Some(newer) = newer_than_table_key(&lower, &keys()) {
        warn_guessed_row("price", model, newer);
        return row(newer);
    }
    let mut by_length = keys();
    by_length.sort_by_key(|k| std::cmp::Reverse(k.len()));
    if let Some(hit) = by_length.iter().find(|k| lower.contains(*k)) {
        return row(hit);
    }
    family_fallback(&lower)
}

/// The row written for this model, window and date suffix ignored.
pub fn own_model_price(model: &str) -> Option<ModelPrice> {
    let lower = normalize_model(model);
    row(&lower).or_else(|| row(without_date(&lower)))
}

fn family_fallback(lower: &str) -> Option<ModelPrice> {
    use ClaudeFamily::{Fable, Haiku, Mythos, Opus, Sonnet};
    let family = parse_claude_model_id(lower)
        .map(|p| p.family)
        .or_else(|| [Fable, Mythos, Opus, Sonnet, Haiku].into_iter().find(|f| lower.contains(f.as_str())));
    if let Some(family) = family {
        let key = newest_key_of_family(family, keys()).or_else(|| (family == Mythos).then(|| newest_key_of_family(Fable, keys())).flatten());
        if let Some(key) = key {
            warn_guessed_row("price", lower, key);
            return row(key);
        }
    }
    if lower.contains("o3-mini") {
        return row("gpt-o3-mini");
    }
    if lower.contains("o3") {
        return row("gpt-o3");
    }
    None
}

/// The cache-read rate of a model; an unknown one keeps the standard rate.
pub fn cache_read_rate(model: Option<&str>) -> f64 {
    model.filter(|m| !m.is_empty()).and_then(model_price).map_or(STANDARD_CACHE_READ, |p| p.cache_read)
}

/// Input and output prices for a request with `prompt_tokens` of prompt.
pub fn rates_for_prompt(row: &ModelPrice, prompt_tokens: f64, fast_mode: bool) -> Rates {
    if let Some(fast) = row.fast.filter(|_| fast_mode) {
        return fast;
    }
    match row.long_prompt {
        Some(long) if prompt_tokens > long.over => Rates { input: long.input, output: long.output },
        _ => Rates { input: row.input, output: row.output },
    }
}
