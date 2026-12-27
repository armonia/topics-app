//! Strings as JavaScript cuts them: trimming and slicing by UTF-16 units.

fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(js_space)
}

pub fn trim_end(s: &str) -> &str {
    s.trim_end_matches(js_space)
}

/// The class `\s` of a JavaScript pattern.
pub(crate) const SPACE: &str = r"[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";

/// `s.length`.
pub fn len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// `s.slice(start, end)` with non-negative bounds. Half a surrogate pair, which
/// Rust cannot hold, becomes U+FFFD.
pub fn slice(s: &str, start: usize, end: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().collect();
    let end = end.min(units.len());
    let start = start.min(end);
    String::from_utf16_lossy(&units[start..end])
}
