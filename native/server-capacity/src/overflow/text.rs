//! Strings as JavaScript compares, trims and measures them.

use std::cmp::Ordering;

pub use topics_server_js::is_space;

pub use topics_server_js::js_trim as trim;

pub fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `a < b`: by UTF-16 unit, which differs from UTF-8 order past U+FFFF.
pub fn compare(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// A value JavaScript calls true: present and not empty.
pub fn filled(value: Option<&str>) -> Option<&str> {
    value.filter(|v| !v.is_empty())
}

/// The same text where a character past U+FFFF counts two, as it does in a
/// JavaScript repetition such as `{0,40}`. Only for yes or no questions.
pub fn widened(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if c > '\u{ffff}' {
            out.push_str("\u{fffd}\u{fffd}");
        } else {
            out.push(c);
        }
    }
    out
}
