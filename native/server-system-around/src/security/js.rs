//! The corners of JavaScript the translated code leans on.

use std::path::{Component, Path, PathBuf};


pub use topics_server_js::js_trim as trim;

/// `text.length`: UTF-16 units.
pub fn len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// `text.slice(0, max)`; a surrogate pair cut in half is dropped whole.
pub fn head(text: &str, max: usize) -> &str {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &text[..at];
        }
    }
    text
}

/// `Buffer.from(text, "base64")`: either alphabet, anything else skipped, `=` ends it.
pub fn base64_lenient(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for byte in text.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        acc = ((acc << 6) | u32::from(value)) & 0x00ff_ffff;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    out
}

/// Only characters of the base64url alphabet, at least one.
pub fn is_base64url(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `Buffer.from(text, "hex")`: stops at the first pair that is not hex.
pub fn unhex(text: &str) -> Vec<u8> {
    text.as_bytes()
        .chunks_exact(2)
        .map_while(|pair| std::str::from_utf8(pair).ok().filter(|p| p.bytes().all(|b| b.is_ascii_hexdigit())).and_then(|p| u8::from_str_radix(p, 16).ok()))
        .collect()
}

/// Equality that takes the same time whatever the first differing byte.
pub fn same_bytes(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && std::hint::black_box(a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y))) == 0
}

pub use topics_server_js::to_fixed;

/// `path.resolve(input)` against `cwd`: lexical, no filesystem.
pub fn resolve(cwd: &Path, input: &str) -> PathBuf {
    let mut out = PathBuf::new();
    for part in cwd.join(input).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `Date.parse` for the ISO forms; `None` where JavaScript answers `NaN` (other
/// free-form dates included, which JavaScript may accept). A date alone is UTC, a
/// date with a time and no zone is local, a day past the month rolls over.
pub fn date_parse(text: &str) -> Option<i64> {
    topics_server_js::parse_iso(text)?.instant_or(topics_server_js::local_instant)
}

/// The message of a `node:fs` error: `CODE: words, syscall 'path'`.
pub fn fs_error(error: &std::io::Error, syscall: &str, path: &Path) -> String {
    use std::io::ErrorKind as K;
    let (code, words) = match error.kind() {
        K::NotFound => ("ENOENT", "no such file or directory"),
        K::PermissionDenied => ("EACCES", "permission denied"),
        K::NotADirectory => ("ENOTDIR", "not a directory"),
        K::IsADirectory => ("EISDIR", "illegal operation on a directory"),
        _ => return error.to_string(),
    };
    format!("{code}: {words}, {syscall} '{}'", path.display())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_javascript_corners() {
        assert_eq!([to_fixed(1.25, 1), to_fixed(1.005, 2), to_fixed(9.96, 1), to_fixed(0.0, 1)], ["1.3", "1.00", "10.0", "0.0"]);
        assert_eq!(head("a🙂b", 2), "a");
        assert_eq!(base64_lenient("YW J!j="), b"abc");
        assert_eq!(unhex("0aff zz"), [10, 255]);
        assert_eq!(trim("\u{feff} x "), "x");
    }
}
