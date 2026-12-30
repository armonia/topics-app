//! The few rules of JavaScript the Bun server leaned on without saying so:
//! UTF-16 slices, `String(x)`, truthiness, `trim`, `localeCompare`, ISO dates.

use std::cmp::Ordering;

use serde_json::Value;

/// `s.slice(0, units)`: the length counts UTF-16 units. Where Bun would keep
/// half of a surrogate pair this writes U+FFFD, since a `String` cannot hold it.
pub(crate) fn head(s: &str, units: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for c in s.chars() {
        let next = used + c.len_utf16();
        if next > units {
            if used < units {
                out.push('\u{FFFD}');
            }
            break;
        }
        out.push(c);
        used = next;
    }
    out
}

use topics_server_js::is_space;

pub(crate) use topics_server_js::js_trim as trim;

/// `s.split(/\s+/)`.
pub(crate) fn words(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = s;
    while let Some(at) = rest.find(is_space) {
        let (word, tail) = rest.split_at(at);
        out.push(word);
        rest = tail.trim_start_matches(is_space);
    }
    out.push(rest);
    out
}

pub(crate) use topics_server_js::truthy_opt as truthy;

pub(crate) use topics_server_js::string_or_undefined as string;

/// `v ?? fallback`, then `String(..)`.
pub(crate) fn string_or(v: Option<&Value>, fallback: &str) -> String {
    match v {
        None | Some(Value::Null) => fallback.into(),
        some => string(some),
    }
}

/// `Number(text)`, with every non-finite answer read as `None`.
pub(crate) fn number(text: &str) -> Option<f64> {
    Some(topics_server_js::string_to_number(text)).filter(|n| n.is_finite())
}

/// `encodeURIComponent`.
pub(crate) fn encode_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(char::from(b));
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `a.localeCompare(b)` for account names: punctuation, digits, letters without
/// case, then lower case before upper (the root collation of ICU on ASCII).
pub(crate) fn locale_compare(a: &str, b: &str) -> Ordering {
    const PUNCT: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    let weight = |c: char| -> (u8, u32) {
        if is_space(c) {
            (0, u32::from(c))
        } else if let Some(at) = PUNCT.find(c) {
            (1, at as u32)
        } else if c.is_ascii_digit() {
            (2, u32::from(c))
        } else {
            (3, u32::from(c.to_lowercase().next().unwrap_or(c)))
        }
    };
    a.chars().map(weight).cmp(b.chars().map(weight)).then_with(|| a.chars().map(char::is_uppercase).cmp(b.chars().map(char::is_uppercase)))
}


pub(crate) use topics_server_js::iso_time as iso;

/// `Date.parse` of an ISO 8601 text, the only form the usage endpoint writes.
/// A time with no offset reads as UTC.
pub(crate) fn parse_iso(text: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(text).filter(|date| date.is_real_day()).map(|date| date.utc_ms())
}

/// `Math.round(ms / 60_000)`.
pub(crate) fn minutes(ms: i64) -> i64 {
    ms.saturating_add(30_000).div_euclid(60_000)
}
