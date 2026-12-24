//! `partial-tool-input.ts`: the one argument worth showing while the model is
//! still writing a tool call.

use std::sync::LazyLock;

use regex::Regex;

use super::text::SPACE;
use crate::core::stop_reason::pattern;

/// How often a still-streaming input is looked at.
pub const PARTIAL_ARGS_EMIT_MS: u64 = 50;

/// Primary input fields, in priority order.
const PRIMARY_KEYS: [&str; 8] = ["file_path", "filePath", "path", "command", "cmd", "url", "pattern", "query"];

static KEYS: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    // `.` of JavaScript stops at every line terminator.
    PRIMARY_KEYS
        .iter()
        .map(|key| (*key, pattern(&format!(r#""{key}"{SPACE}*:{SPACE}*"((?:[^"\\]|\\[^\n\r\u{{2028}}\u{{2029}}])*)(")?"#))))
        .collect()
});

/// `JSON.parse` of the inside of a string; `None` where it would throw. Half a
/// surrogate pair becomes U+FFFD.
fn unescape(raw: &str) -> Option<String> {
    let mut units: Vec<u16> = Vec::new();
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        if c < ' ' {
            return None;
        }
        if c != '\\' {
            units.extend_from_slice(c.encode_utf16(&mut [0; 2]));
            continue;
        }
        units.push(match chars.next()? {
            c @ ('"' | '\\' | '/') => c as u16,
            'b' => 8,
            'f' => 12,
            'n' => 10,
            'r' => 13,
            't' => 9,
            'u' => {
                let hex: String = chars.by_ref().take(4).collect();
                if hex.len() != 4 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return None;
                }
                u16::from_str_radix(&hex, 16).ok()?
            }
            _ => return None,
        });
    }
    Some(String::from_utf16_lossy(&units))
}

/// The unfinished `\u` escape at the end of an open value.
fn without_split_escape(raw: &str) -> &str {
    let Some(at) = raw.rfind("\\u") else { return raw };
    let tail = &raw[at + 2..];
    if tail.len() <= 3 && tail.bytes().all(|b| b.is_ascii_hexdigit()) {
        &raw[..at]
    } else {
        raw
    }
}

/// The first primary field of a partial input buffer, as `(key, value)`. With
/// `open`, a value still being written counts, cut at the last whole character.
pub fn extract_primary_tool_arg(buf: &str, open: bool) -> Option<(&'static str, String)> {
    for (key, re) in KEYS.iter() {
        let Some(found) = re.captures(buf) else { continue };
        let closed = found.get(2).is_some();
        if !closed && !open {
            continue;
        }
        let whole = found.get(1).map_or("", |m| m.as_str());
        let raw = if closed { whole } else { without_split_escape(whole) };
        if !closed && raw.is_empty() {
            continue;
        }
        return Some((key, unescape(raw).unwrap_or_else(|| raw.to_string())));
    }
    None
}
