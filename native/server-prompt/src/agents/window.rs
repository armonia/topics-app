//! Context windows (`shared/context-window.ts`, `shared/context-thresholds.ts`)
//! and the Claude id reading they need (`shared/claude-model-id.ts`).

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use regex::Regex;
use serde::Serialize;

use crate::jsx;

pub const DEFAULT_CONTEXT_WINDOW: u64 = 1_000_000;
pub const CONTEXT_WARN_PERCENT: f64 = 70.0;
pub const CONTEXT_CRITICAL_PERCENT: f64 = 90.0;
pub const CONTEXT_WARN_TOKENS: f64 = 200_000.0;
pub const CONTEXT_CRITICAL_TOKENS: f64 = 400_000.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ContextLevel {
    Ok,
    Warn,
    Critical,
}

pub fn level_from_percent(percent: f64) -> ContextLevel {
    if percent >= CONTEXT_CRITICAL_PERCENT {
        ContextLevel::Critical
    } else if percent >= CONTEXT_WARN_PERCENT {
        ContextLevel::Warn
    } else {
        ContextLevel::Ok
    }
}

pub fn level_from_tokens(used: f64) -> ContextLevel {
    if used >= CONTEXT_CRITICAL_TOKENS {
        ContextLevel::Critical
    } else if used >= CONTEXT_WARN_TOKENS {
        ContextLevel::Warn
    } else {
        ContextLevel::Ok
    }
}

pub fn worse_level(a: ContextLevel, b: ContextLevel) -> ContextLevel {
    a.max(b)
}

pub fn context_level(percent: f64, used: Option<f64>) -> ContextLevel {
    let absolute = used.filter(|u| u.is_finite()).unwrap_or(0.0);
    worse_level(level_from_percent(percent), level_from_tokens(absolute))
}

const CONTEXT_WINDOWS: &[(&str, u64)] = &[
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

const LONG_WINDOW_MARKERS: [&str; 5] = ["[1m]", "-1m", ":1m", "1m-context", "context-1m"];
const LONG_WINDOW_TOKENS: u64 = 1_000_000;
const LONG_WINDOW_FAMILIES: [&str; 2] = ["opus", "sonnet"];

pub fn has_long_window_marker(model: Option<&str>) -> bool {
    model.is_some_and(|m| {
        let lower = m.to_lowercase();
        LONG_WINDOW_MARKERS.iter().any(|marker| lower.contains(marker))
    })
}

pub fn strip_long_window_marker(model: &str) -> String {
    let mut out = model.to_string();
    for marker in LONG_WINDOW_MARKERS {
        // ASCII lowering keeps byte positions; the markers are ASCII.
        if let Some(i) = out.to_ascii_lowercase().find(marker) {
            out.replace_range(i..i + marker.len(), "");
        }
    }
    out
}

/// Which name sizes the window, given the model that answered and the one asked for.
pub fn window_model_for(per_call: Option<&str>, requested: Option<&str>) -> Option<String> {
    let per_call = per_call.filter(|s| !s.is_empty());
    let requested = requested.filter(|s| !s.is_empty());
    let Some(per_call) = per_call else { return requested.map(str::to_string) };
    let Some(requested) = requested else { return Some(per_call.to_string()) };
    if has_long_window_marker(Some(per_call)) || !has_long_window_marker(Some(requested)) {
        return Some(per_call.to_string());
    }
    let a = per_call.to_lowercase();
    let b = strip_long_window_marker(requested).to_lowercase();
    Some(if a.starts_with(&b) || b.starts_with(&a) { requested } else { per_call }.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct ContextWindow {
    pub tokens: u64,
    pub known: bool,
}

/// A fixed pattern: it compiles or the tests fail.
fn pattern(cell: &'static OnceLock<Option<Regex>>, source: &str) -> Option<&'static Regex> {
    cell.get_or_init(|| Regex::new(source).ok()).as_ref()
}

/// `(family, rank)` of a Claude id, `None` for anything else.
fn parse_claude_id(id: &str) -> Option<(String, u32)> {
    static SUFFIX: OnceLock<Option<Regex>> = OnceLock::new();
    static ID: OnceLock<Option<Regex>> = OnceLock::new();
    let lower = jsx::trim(id).to_lowercase();
    let bare = pattern(&SUFFIX, r"\[[^\]]*\][\s\x{feff}]*\z")?.replace(&lower, "");
    let m = pattern(&ID, r"\Aclaude-(opus|sonnet|haiku|fable|mythos)-([0-9]{1,2})(?:-([0-9]{1,2}))?(?:-[0-9]{8})?\z")?.captures(&bare)?;
    let number = |i: usize| m.get(i).and_then(|g| g.as_str().parse::<u32>().ok()).unwrap_or(0);
    Some((m.get(1)?.as_str().to_string(), number(2) * 100 + number(3)))
}

/// The row naming the newest version of `family`.
fn newest_of_family(family: &str) -> Option<(&'static str, u64, u32)> {
    let mut best: Option<(&'static str, u64, u32)> = None;
    for &(key, tokens) in CONTEXT_WINDOWS {
        let Some((f, rank)) = parse_claude_id(key) else { continue };
        if f == family && best.is_none_or(|b| rank > b.2) {
            best = Some((key, tokens, rank));
        }
    }
    best
}

fn warn_guessed_row(id: &str, row: &str) {
    static WARNED: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    let mut warned = WARNED.get_or_init(Mutex::default).lock().unwrap_or_else(|p| p.into_inner());
    if warned.insert(id.to_string()) {
        eprintln!("[models] {id}: no context window row yet, using {row} (newest of the same family)");
    }
}

/// `contextWindowFor` of `shared/context-window.ts`: what a provider declares wins.
pub fn context_window(model: Option<&str>, declared: Option<u64>) -> ContextWindow {
    if let Some(tokens) = declared.filter(|&d| d > 0) {
        return ContextWindow { tokens, known: true };
    }
    let known = |tokens| ContextWindow { tokens, known: true };
    let Some(model) = model.filter(|m| !m.is_empty()) else {
        return ContextWindow { tokens: DEFAULT_CONTEXT_WINDOW, known: false };
    };
    let lower = model.to_lowercase();
    if LONG_WINDOW_MARKERS.iter().any(|m| lower.contains(m)) {
        return known(LONG_WINDOW_TOKENS);
    }
    let last = lower.rsplit([':', '/']).next().unwrap_or_default();
    if let Some((family, rank)) = parse_claude_id(last) {
        if let Some((key, tokens, newest)) = newest_of_family(&family) {
            if rank > newest {
                warn_guessed_row(model, key);
                return known(tokens);
            }
        }
    }
    let mut rows: Vec<&(&str, u64)> = CONTEXT_WINDOWS.iter().collect();
    rows.sort_by_key(|(key, _)| std::cmp::Reverse(key.len()));
    if let Some((_, tokens)) = rows.iter().find(|(key, _)| lower.contains(key)) {
        return known(*tokens);
    }
    static ALIAS: OnceLock<Option<Regex>> = OnceLock::new();
    let alias = pattern(&ALIAS, r"\A(?:[a-z][a-z0-9-]*:)?(opus|sonnet|haiku)\z")
        .and_then(|re| re.captures(&lower))
        .and_then(|m| m.get(1).and_then(|family| newest_of_family(family.as_str())));
    if let Some((_, tokens, _)) = alias {
        return known(tokens);
    }
    if lower.contains("fable") || lower.contains("mythos") {
        return known(LONG_WINDOW_TOKENS);
    }
    if ["haiku", "opus", "sonnet"].iter().any(|f| lower.contains(f)) {
        return known(200_000);
    }
    ContextWindow { tokens: DEFAULT_CONTEXT_WINDOW, known: false }
}

/// The tokens of [`context_window`].
pub fn context_window_for(model: Option<&str>, declared: Option<u64>) -> u64 {
    context_window(model, declared).tokens
}

/// The window read again in the light of a measure that does not fit in it.
pub fn window_covering_measure(window: ContextWindow, model: Option<&str>, used: f64) -> ContextWindow {
    if !used.is_finite() || used <= window.tokens as f64 {
        return window;
    }
    let lower = model.unwrap_or_default().to_lowercase();
    if LONG_WINDOW_FAMILIES.iter().any(|f| lower.contains(f)) && used <= LONG_WINDOW_TOKENS as f64 {
        return ContextWindow { tokens: LONG_WINDOW_TOKENS, known: window.known };
    }
    ContextWindow { tokens: jsx::round(used) as u64, known: false }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_follow_the_table_the_marker_and_the_family() {
        assert_eq!(context_window_for(Some("claude-sonnet-4-5-20250929"), None), 200_000);
        assert_eq!(context_window_for(Some("claude-opus-5[1m]"), None), 1_000_000);
        assert_eq!(context_window_for(Some("claude-opus-5-9"), None), 1_000_000);
        assert_eq!(context_window(Some("llama-local"), None), ContextWindow { tokens: 1_000_000, known: false });
        assert_eq!(context_window_for(Some("llama-local"), Some(8192)), 8192);
        assert_eq!(context_window_for(Some("claude-code:sonnet"), None), 1_000_000);
    }
}
