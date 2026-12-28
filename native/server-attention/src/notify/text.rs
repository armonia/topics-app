//! String behaviour of JavaScript that the ported text rules depend on.

/// The set of `\s` and `String.prototype.trim`.
pub fn is_js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `s.slice(0, units)`: counted in UTF-16 units. A pair cut in half becomes
/// U+FFFD, which is what Bun stores and sends for a lone surrogate.
pub fn head(s: &str, units: usize) -> String {
    let all: Vec<u16> = s.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&all)
}

/// `value || next`: the first string that is there and not empty.
pub fn truthy(value: Option<&str>) -> Option<&str> {
    value.filter(|s| !s.is_empty())
}
