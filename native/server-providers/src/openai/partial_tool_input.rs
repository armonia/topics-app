//! `partial-tool-input.ts`: the one argument worth showing while the model is
//! still writing a tool call.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};
use topics_server_shared::shared::tool_detail::{is_file_edit_tool, is_file_write_tool};

use super::text::SPACE;
use crate::core::stop_reason::pattern;

/// At least this far apart are the updates of a call still being written, once
/// something of it is on screen: two a second. Every update sends the whole piece
/// again and every open window rebuilds the row from it; at 50 ms that was most of
/// what a window received with thirty agents at work. The first piece does not
/// wait for this pace, and the complete input goes out when the call ends.
pub const PARTIAL_ARGS_EMIT_MS: u64 = 500;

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

/// `PARTIAL_BODY_CHARS`: how much of a file being written travels at each look.
pub const PARTIAL_BODY_CHARS: usize = 2_000;

static WRITE_BODY: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r#""(content)"{SPACE}*:{SPACE}*""#)));
static EDIT_BODY: LazyLock<Regex> = LazyLock::new(|| pattern(&format!(r#""(old_string|old|new_string|new)"{SPACE}*:{SPACE}*""#)));

/// The value of the string that opens `rest`, up to its last whole character.
fn open_string(rest: &str) -> Option<String> {
    let mut escaped = false;
    let end = rest
        .bytes()
        .position(|b| {
            let closes = b == b'"' && !escaped;
            escaped = b == b'\\' && !escaped;
            closes
        })
        .unwrap_or(rest.len());
    let raw = &rest[..end];
    // An escape cut in two waits for the rest of it: at most a surrogate pair short of one digit.
    (0..=11usize.min(raw.len()))
        .filter(|cut| raw.is_char_boundary(raw.len() - cut))
        .find_map(|cut| serde_json::from_str(&format!("\"{}\"", &raw[..raw.len() - cut])).ok())
}

/// The end of a file's text, whole lines of it, and how many lines are above.
pub fn partial_body(text: &str) -> (&str, usize) {
    let mut units = 0;
    let mut cut = text.len();
    for (at, c) in text.char_indices().rev() {
        units += c.len_utf16();
        if units > PARTIAL_BODY_CHARS {
            break;
        }
        cut = at;
    }
    if cut == 0 {
        return (text, 0);
    }
    if let Some(line) = text[cut..].find('\n').filter(|line| cut + line + 1 < text.len()) {
        cut += line + 1;
    }
    (&text[cut..], text[..cut].matches('\n').count())
}

/// What a call still being written can already show: its primary field and, for
/// a tool that writes a file, the end of the text being written with
/// `lines_above`, which says the text is a piece and not the file.
pub fn extract_partial_tool_args(name: &str, buf: &str) -> Option<Map<String, Value>> {
    let mut args = Map::new();
    if let Some((key, value)) = extract_primary_tool_arg(buf, true) {
        args.insert(key.into(), value.into());
    }
    let body = if is_file_write_tool(name) {
        Some(&*WRITE_BODY)
    } else {
        is_file_edit_tool(name).then_some(&*EDIT_BODY)
    };
    // The last one is the one being written. A key inside a text cannot match: its quotes are escaped.
    if let Some(found) = body.and_then(|body| body.captures_iter(buf).last()) {
        let from = found.get(0).map_or(0, |m| m.end());
        if let Some(text) = open_string(&buf[from..]).filter(|t| !t.is_empty()) {
            let (tail, above) = partial_body(&text);
            args.insert(found[1].to_string(), tail.into());
            args.insert("lines_above".into(), above.into());
        }
    }
    (!args.is_empty()).then_some(args)
}
