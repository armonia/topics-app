//! String and date behaviour as JavaScript has it, where Rust differs.

use std::sync::LazyLock;

use regex::Regex;

/// What `\s` and `String.prototype.trim` call white space, as a regex class body.
pub use topics_server_js::SPACE;

/// Compiles a pattern written in this crate. `{S}` stands for [`SPACE`].
pub(crate) fn pattern(source: &str) -> Regex {
    Regex::new(&source.replace("{S}", SPACE)).expect("a pattern of this crate")
}

pub use topics_server_js::is_space;

pub use topics_server_js::js_trim as trim;

/// `s.replace(/\s+/g, ' ')`.
pub fn collapse_spaces(s: &str) -> String {
    static RUN: LazyLock<Regex> = LazyLock::new(|| pattern("[{S}]+"));
    RUN.replace_all(s, " ").into_owned()
}

/// `s.length`: UTF-16 units.
pub fn len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, n)`. A cut inside a surrogate pair leaves U+FFFD where Bun
/// leaves half a pair.
pub fn head(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

use topics_server_js::days_from_civil;

pub(crate) fn days_in_month(year: i64, month: i64) -> i64 {
    days_from_civil(if month == 12 { year + 1 } else { year }, month % 12 + 1, 1) - days_from_civil(year, month, 1)
}

/// `Date.UTC(year, month, day)` for a valid civil date.
pub(crate) fn utc_ms(year: i64, month: i64, day: i64) -> i64 {
    days_from_civil(year, month, day) * 86_400_000
}

/// `Date.parse` for the ISO 8601 forms, `None` for `NaN`. A time without a zone
/// is read as UTC; the free formats of the JavaScript parser are not read.
pub fn date_parse(s: &str) -> Option<i64> {
    topics_server_js::parse_iso(s).map(|date| date.utc_ms())
}
