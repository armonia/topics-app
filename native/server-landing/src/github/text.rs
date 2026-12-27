//! Text as JavaScript handles it: lengths in UTF-16 units, its own white space.

use regex::Regex;
use serde::{Deserialize, Deserializer};

/// Compiles one of this crate's own patterns.
pub fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("a pattern of this crate")
}

fn is_space(c: char) -> bool {
    c == '\u{FEFF}' || (c.is_whitespace() && c != '\u{85}')
}

pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

pub fn trim_end(text: &str) -> &str {
    text.trim_end_matches(is_space)
}

/// `text.slice(0, max)`. A character cut in half is dropped.
pub fn head(text: &str, max: usize) -> &str {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        units += c.len_utf16();
        if units > max {
            return text.get(..at).unwrap_or(text);
        }
    }
    text
}

/// `text.slice(-max)`. A character cut in half is dropped.
pub fn tail(text: &str, max: usize) -> &str {
    let mut units = 0;
    for (at, c) in text.char_indices().rev() {
        units += c.len_utf16();
        if units > max {
            return text.get(at + c.len_utf8()..).unwrap_or(text);
        }
    }
    text
}

/// `lines.slice(-count).join("\n")`.
pub fn last_lines(lines: &[&str], count: usize) -> String {
    lines
        .get(lines.len().saturating_sub(count)..)
        .unwrap_or(lines)
        .join("\n")
}

/// `encodeURIComponent(text)`.
pub fn encode_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `null` in a field GitHub leaves empty reads as the empty value.
pub fn nullable<'de, D: Deserializer<'de>, T: Default + Deserialize<'de>>(
    input: D,
) -> Result<T, D::Error> {
    Ok(Option::<T>::deserialize(input)?.unwrap_or_default())
}

/// What `JSON.parse` of Bun throws. The words after the colon are serde's, except for an empty answer.
pub fn json_error(text: &str, error: &serde_json::Error) -> String {
    if trim(text).is_empty() {
        "JSON Parse error: Unexpected EOF".into()
    } else {
        format!("JSON Parse error: {error}")
    }
}

/// Non-empty after trimming, trimmed: `value?.trim() || null`.
pub fn filled(value: Option<&str>) -> Option<&str> {
    value.map(trim).filter(|v| !v.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slices_count_utf16_units() {
        assert_eq!(head("a😀b", 2), "a");
        assert_eq!(head("a😀b", 3), "a😀");
        assert_eq!(tail("a😀b", 2), "b");
        assert_eq!(tail("abc", 5), "abc");
    }

    #[test]
    fn white_space_is_that_of_javascript() {
        assert_eq!(trim("\u{FEFF} a\u{85}\n"), "a\u{85}");
        assert_eq!(encode_component("o:topics/à b"), "o%3Atopics%2F%C3%A0%20b");
    }
}
