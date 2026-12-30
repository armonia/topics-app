//! White space and UTF-16 units.

use std::cmp::Ordering;

/// `\s` and `String.prototype.trim`: Unicode white space and line ends, the byte
/// order mark included and U+0085 excluded.
pub fn is_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// The members of [`is_space`], to be put inside a character class of a regex.
pub const SPACE: &str = r"\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

/// `\s` of JavaScript as a whole character class.
pub const SPACE_CLASS: &str = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";

/// `String.prototype.trim`.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// `String.prototype.trimStart`.
pub fn trim_start(text: &str) -> &str {
    text.trim_start_matches(is_space)
}

/// `String.prototype.trimEnd`.
pub fn trim_end(text: &str) -> &str {
    text.trim_end_matches(is_space)
}

/// `text.length`.
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `text.slice(0, units)`, in UTF-16 units. A character cut in half is left out:
/// Rust cannot hold a lone surrogate.
pub fn utf16_head(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in text.char_indices() {
        used += c.len_utf16();
        if used > units {
            return &text[..at];
        }
    }
    text
}

/// [`utf16_head`] as Bun stores or sends it: the half of a cut pair is U+FFFD.
pub fn utf16_head_lossy(text: &str, units: usize) -> String {
    let head = utf16_head(text, units);
    let mut out = head.to_string();
    if head.len() < text.len() && utf16_len(head) < units {
        out.push('\u{fffd}');
    }
    out
}

/// `text.slice(-units)`. A character cut in half is left out.
pub fn utf16_tail(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in text.char_indices().rev() {
        used += c.len_utf16();
        if used > units {
            return &text[at + c.len_utf8()..];
        }
    }
    text
}

/// The order of `Array.prototype.sort` on strings: by UTF-16 units.
pub fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}
