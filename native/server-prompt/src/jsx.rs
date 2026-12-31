//! Small JavaScript behaviours the byte-for-byte parity depends on, beside
//! `topics_server_core::js`.

pub use topics_server_core::js::{iso_time, now_ms, number, stringify};

/// `string.length`: UTF-16 code units.
pub fn len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

pub use topics_server_js::is_space;

pub use topics_server_js::js_trim as trim;

pub use topics_server_js::trim_start;

/// `Math.round`: halves go up.
pub use topics_server_js::round;
