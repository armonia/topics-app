//! Small JavaScript behaviours the byte-for-byte parity depends on, beside
//! `topics_server_core::js`.

pub use topics_server_core::js::{iso_time, now_ms, number, stringify};

/// `string.length`: UTF-16 code units.
pub fn len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// `\s` and `String.prototype.trim` of JavaScript.
pub fn is_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

pub fn trim_start(text: &str) -> &str {
    text.trim_start_matches(is_space)
}

/// `Math.round`: halves go up.
pub fn round(n: f64) -> f64 {
    (n + 0.5).floor()
}
