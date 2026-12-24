//! Strings as JavaScript cuts them.

/// The white space of `trim()` and of `\s`.
pub fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `text.slice(0, units)`: in UTF-16 units. A pair cut in half becomes U+FFFD, as
/// Bun writes it out.
pub fn head(text: &str, units: usize) -> String {
    let kept: Vec<u16> = text.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&kept)
}

/// `text.length > units ? "…" + text.slice(-units) : text`.
pub fn tail(text: &str, units: usize) -> String {
    let all: Vec<u16> = text.encode_utf16().collect();
    match all.len().checked_sub(units) {
        Some(cut) if cut > 0 => format!("…{}", String::from_utf16_lossy(&all[cut..])),
        _ => text.to_owned(),
    }
}
