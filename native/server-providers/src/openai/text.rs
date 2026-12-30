//! Strings as JavaScript cuts them: trimming and slicing by UTF-16 units.


pub use topics_server_js::js_trim as trim;

pub use topics_server_js::trim_end;

/// The class `\s` of a JavaScript pattern.
pub(crate) use topics_server_js::SPACE_CLASS as SPACE;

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
