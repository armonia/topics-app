//! The price lookup of `shared/model-pricing.ts`, with what it reads of
//! `shared/claude-model-id.ts` and `shared/modelMaker.ts`. Those files belong
//! to no slice; they are translated here because every sum of this area needs
//! them.

use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

use regex::Regex;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rates {
    pub input: f64,
    pub output: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ModelPrice {
    pub input: f64,
    pub output: f64,
    /// Cache hits and refreshes, as a fraction of `input`.
    pub cache_read: f64,
    /// Over this many prompt tokens the whole request takes the second card.
    pub long_prompt: Option<(f64, Rates)>,
    pub fast: Option<Rates>,
}

const STANDARD_CACHE_READ: f64 = 0.1;

const fn row(input: f64, output: f64, cache_read: f64) -> ModelPrice {
    ModelPrice { input, output, cache_read, long_prompt: None, fast: None }
}

const fn price(input: f64, output: f64) -> ModelPrice {
    row(input, output, STANDARD_CACHE_READ)
}

const fn with_fast(mut row: ModelPrice, input: f64, output: f64) -> ModelPrice {
    row.fast = Some(Rates { input, output });
    row
}

const HAIKU_55: ModelPrice = ModelPrice {
    input: 0.1,
    output: 0.5,
    cache_read: STANDARD_CACHE_READ,
    long_prompt: Some((100_000.0, Rates { input: 0.5, output: 2.5 })),
    fast: None,
};

/// The order matters: it breaks ties between keys of the same length.
const PRICE_TABLE: &[(&str, ModelPrice)] = &[
    ("claude-fable-5-2", row(10.0, 50.0, 0.025)),
    ("claude-fable-5-1", row(10.0, 50.0, 0.025)),
    ("claude-mythos-5-1", row(10.0, 50.0, 0.025)),
    ("claude-fable-5", price(10.0, 50.0)),
    ("claude-mythos-5", price(10.0, 50.0)),
    ("claude-opus-5-6", with_fast(row(4.0, 20.0, 0.05), 8.0, 40.0)),
    ("claude-opus-5-5", with_fast(row(4.0, 20.0, 0.05), 8.0, 40.0)),
    ("claude-opus-5", with_fast(price(5.0, 25.0), 10.0, 50.0)),
    ("claude-opus-4-8", with_fast(price(5.0, 25.0), 10.0, 50.0)),
    ("claude-opus-4-7", price(5.0, 25.0)),
    ("claude-opus-4-6", price(5.0, 25.0)),
    ("claude-sonnet-5-6", row(2.0, 10.0, 0.05)),
    ("claude-sonnet-5-5", row(2.0, 10.0, 0.05)),
    ("claude-sonnet-5", price(2.0, 10.0)),
    ("claude-sonnet-4-6", price(3.0, 15.0)),
    ("claude-haiku-5-5", HAIKU_55),
    ("claude-haiku-4-5", price(1.0, 5.0)),
    ("claude-opus-4-5", price(5.0, 25.0)),
    ("claude-opus-4-1", price(15.0, 75.0)),
    ("claude-sonnet-4-5", price(3.0, 15.0)),
    ("claude-opus-4-20250514", price(15.0, 75.0)),
    ("claude-sonnet-4-20250514", price(3.0, 15.0)),
    ("claude-3-7-sonnet", price(3.0, 15.0)),
    ("claude-3-5-haiku", price(0.8, 4.0)),
    ("gpt-4o", price(2.5, 10.0)),
    ("gpt-4o-mini", price(0.15, 0.6)),
    ("gpt-o3", price(10.0, 40.0)),
    ("gpt-o3-mini", price(1.1, 4.4)),
];

fn entry(key: &str) -> Option<ModelPrice> {
    PRICE_TABLE.iter().find(|(k, _)| *k == key).map(|(_, p)| *p)
}

/// The expression compiles: it is a literal of this file.
fn re(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|e| panic!("bad literal pattern {pattern}: {e}"))
}

static WINDOW: LazyLock<Regex> = LazyLock::new(|| re(r"\[[^\]]*\]\s*$"));
static BEDROCK_VERSION: LazyLock<Regex> = LazyLock::new(|| re(r"-v[0-9]+:[0-9]+$"));
static ROUTING: LazyLock<Regex> = LazyLock::new(|| re(r":[a-z0-9-]+$"));
static NAMESPACE: LazyLock<Regex> = LazyLock::new(|| re(r"^.*/"));
static ANTHROPIC: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:[a-z]{2,4}\.)?anthropic\."));
static VERTEX_DATE: LazyLock<Regex> = LazyLock::new(|| re(r"@([0-9]{8})$"));
static DOTTED: LazyLock<Regex> = LazyLock::new(|| re(r"(claude-(?:opus|sonnet|haiku|fable|mythos)-[0-9]+)\.([0-9]+)"));
static DATE: LazyLock<Regex> = LazyLock::new(|| re(r"-[0-9]{8}$"));
static CLAUDE_ID: LazyLock<Regex> =
    LazyLock::new(|| re(r"^claude-(opus|sonnet|haiku|fable|mythos)-([0-9]{1,2})(?:-([0-9]{1,2}))?(?:-[0-9]{8})?$"));

/// The newest Opus id (`CLAUDE_NEWEST.opus`).
pub const CLAUDE_NEWEST_OPUS: &str = "claude-opus-5-6";

/// The id without a runtime prefix, lower-case.
fn bare_model_id(id: &str) -> String {
    const RUNTIMES: [&str; 8] = ["topics", "claude-code", "codex", "jcode", "claude", "openai", "gemini", "muse"];
    let m = id.trim().to_lowercase();
    match m.split_once(':') {
        Some((head, rest)) if RUNTIMES.contains(&head) => rest.to_string(),
        _ => m,
    }
}

fn normalize_model(model: &str) -> String {
    let bare = bare_model_id(model);
    let s = WINDOW.replace(&bare, "");
    let s = BEDROCK_VERSION.replace(s.trim(), "");
    let s = ROUTING.replace(&s, "");
    let s = NAMESPACE.replace(&s, "");
    let s = ANTHROPIC.replace(&s, "");
    let stripped = VERTEX_DATE.replace(&s, "-$1").into_owned();
    let hyphenated = DOTTED
        .replace_all(&stripped, |c: &regex::Captures<'_>| {
            let end = c.get(0).map_or(0, |m| m.end());
            let joins = matches!(stripped.as_bytes().get(end), None | Some(b'-'));
            format!("{}{}{}", &c[1], if joins { "-" } else { "." }, &c[2])
        })
        .into_owned();
    let row_id = DATE.replace(&hyphenated, "");
    if entry(&hyphenated).is_some() || entry(&row_id).is_some() {
        hyphenated
    } else {
        stripped
    }
}

/// Family and version of a Claude id, as one comparable rank.
fn parse_claude_model_id(id: &str) -> Option<(String, u32)> {
    let lower = id.trim().to_lowercase();
    let bare = WINDOW.replace(&lower, "");
    let m = CLAUDE_ID.captures(&bare)?;
    let major: u32 = m[2].parse().ok()?;
    let minor: u32 = m.get(3).map_or(Some(0), |g| g.as_str().parse().ok())?;
    Some((m[1].to_string(), major * 100 + minor))
}

fn newest_key_of_family(family: &str) -> Option<(&'static str, u32)> {
    let mut best: Option<(&'static str, u32)> = None;
    for (key, _) in PRICE_TABLE {
        if let Some((f, rank)) = parse_claude_model_id(key) {
            if f == family && best.is_none_or(|(_, top)| rank > top) {
                best = Some((key, rank));
            }
        }
    }
    best
}

fn warn_guessed_row(id: &str, row: &str) {
    static WARNED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);
    if WARNED.lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_string()) {
        eprintln!("[models] {id}: no price row yet, using {row} (newest of the same family)");
    }
}

/// The row written for this model, or `None` when the price would be a guess.
pub fn own_model_price(model: &str) -> Option<ModelPrice> {
    let lower = normalize_model(model);
    entry(&lower).or_else(|| entry(&DATE.replace(&lower, "")))
}

/// Exact key, then the longest key the id contains, then the family's newest.
pub fn model_price(model: &str) -> Option<ModelPrice> {
    if let Some(exact) = own_model_price(model) {
        return Some(exact);
    }
    let lower = normalize_model(model);
    if let Some((family, rank)) = parse_claude_model_id(&lower) {
        if let Some((newest, top)) = newest_key_of_family(&family) {
            if rank > top {
                warn_guessed_row(model, newest);
                return entry(newest);
            }
        }
    }
    let mut keys: Vec<&(&str, ModelPrice)> = PRICE_TABLE.iter().collect();
    keys.sort_by_key(|(k, _)| std::cmp::Reverse(k.len()));
    if let Some((_, hit)) = keys.iter().find(|(k, _)| lower.contains(k)) {
        return Some(*hit);
    }
    family_fallback(&lower)
}

fn family_fallback(lower: &str) -> Option<ModelPrice> {
    let family = parse_claude_model_id(lower)
        .map(|(f, _)| f)
        .or_else(|| ["fable", "mythos", "opus", "sonnet", "haiku"].iter().find(|f| lower.contains(**f)).map(|f| f.to_string()));
    if let Some(family) = family {
        let key = newest_key_of_family(&family).or_else(|| if family == "mythos" { newest_key_of_family("fable") } else { None });
        if let Some((key, _)) = key {
            warn_guessed_row(lower, key);
            return entry(key);
        }
    }
    if lower.contains("o3-mini") {
        return entry("gpt-o3-mini");
    }
    if lower.contains("o3") {
        return entry("gpt-o3");
    }
    None
}

/// Input and output prices for a request with `prompt_tokens` of prompt.
pub fn rates_for_prompt(row: &ModelPrice, prompt_tokens: f64, fast_mode: bool) -> Rates {
    match (fast_mode, row.fast, row.long_prompt) {
        (true, Some(fast), _) => fast,
        (_, _, Some((over, long))) if prompt_tokens > over => long,
        _ => Rates { input: row.input, output: row.output },
    }
}
