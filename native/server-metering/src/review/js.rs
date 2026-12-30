//! The few JavaScript behaviours this area's parity depends on.

use std::borrow::Cow;


/// The characters of `\s` and `String.prototype.trim`, as the body of a regex class.
pub use topics_server_js::SPACE;

pub use topics_server_js::is_space;

pub use topics_server_js::js_trim as trim;

/// For a boolean match under `/i` without `/u`: the two characters Unicode folds
/// onto ASCII letters (long s, Kelvin) are not letters for JavaScript.
pub fn ascii_fold_safe(s: &str) -> Cow<'_, str> {
    if s.contains(['\u{17f}', '\u{212a}']) {
        Cow::Owned(s.replace(['\u{17f}', '\u{212a}'], "\u{fffd}"))
    } else {
        Cow::Borrowed(s)
    }
}

/// `s.length`.
pub fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, max)`. A surrogate pair cut in half becomes U+FFFD, which is what
/// the lone half turns into when Bun writes the string as UTF-8.
pub fn head(s: &str, max: usize) -> Cow<'_, str> {
    let mut units = 0;
    for (at, c) in s.char_indices() {
        if units + c.len_utf16() > max {
            return if units == max { Cow::Borrowed(&s[..at]) } else { Cow::Owned(format!("{}\u{fffd}", &s[..at])) };
        }
        units += c.len_utf16();
    }
    Cow::Borrowed(s)
}

/// `s.slice(s.length - max)`, for `s` longer than `max`.
pub fn tail(s: &str, max: usize) -> Cow<'_, str> {
    let mut units = 0;
    for (at, c) in s.char_indices().rev() {
        if units + c.len_utf16() > max {
            let rest = &s[at + c.len_utf8()..];
            return if units == max { Cow::Borrowed(rest) } else { Cow::Owned(format!("\u{fffd}{rest}")) };
        }
        units += c.len_utf16();
    }
    Cow::Borrowed(s)
}

/// `Date.parse` for the formats the server stores (ISO 8601 and SQLite's
/// `datetime()`); `None` is `NaN`.
pub fn date_parse(s: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(s)?.instant_or(topics_server_js::local_instant)
}

/// A pattern of this module: the source is a constant, a failure to compile it
/// is a bug that the tests of the module catch.
macro_rules! pattern {
    ($name:ident, $source:expr) => {
        static $name: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(&$source).expect("constant pattern"));
    };
}
pub(super) use pattern;
