//! The handful of JavaScript behaviours the port has to reproduce to read the
//! same bytes the same way.

use serde_json::Value;

/// The characters `\s` and `String.prototype.trim` treat as white space.
pub fn is_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `String.prototype.length`: UTF-16 code units.
pub fn length(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// `s.slice(0, max)` in UTF-16 units; a surrogate pair cut in half is dropped.
pub fn prefix(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..i];
        }
    }
    s
}

pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// A number that `Number.isInteger` accepts, as a float.
pub fn integer(v: Option<&Value>) -> Option<f64> {
    let n = v?.as_f64()?;
    (n.is_finite() && n.fract() == 0.0).then_some(n)
}

/// A non negative integer within `Number.MAX_SAFE_INTEGER`.
pub fn safe_unsigned(v: Option<&Value>) -> Option<u64> {
    let n = integer(v)?;
    (n >= 0.0 && n <= MAX_SAFE_INTEGER as f64).then_some(n as u64)
}

/// `JSON.parse`, or `None` where it would throw.
///
/// `JSON.parse` accepts a lone surrogate escape, which a Rust string cannot
/// hold. It becomes U+FFFD here, which is what it turns into as soon as the Bun
/// server encodes it to UTF-8.
pub fn parse(text: &str) -> Option<Value> {
    match serde_json::from_str(text) {
        Ok(v) => Some(v),
        Err(_) if text.contains("\\u") => serde_json::from_str(&replace_lone_surrogates(text)).ok(),
        Err(_) => None,
    }
}

fn escape_at(b: &[u8], i: usize) -> Option<u32> {
    if b.get(i) != Some(&b'\\') || b.get(i + 1) != Some(&b'u') {
        return None;
    }
    let hex = b.get(i + 2..i + 6)?;
    if !hex.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    u32::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()
}

fn replace_lone_surrogates(text: &str) -> String {
    let b = text.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'\\' {
            out.push(b[i]);
            i += 1;
            continue;
        }
        let Some(unit) = escape_at(b, i) else {
            // Any other escape: copy both bytes so `\\u` is not read as `\u`.
            out.extend_from_slice(&b[i..(i + 2).min(b.len())]);
            i += 2;
            continue;
        };
        if (0xd800..0xdc00).contains(&unit) && escape_at(b, i + 6).is_some_and(|l| (0xdc00..0xe000).contains(&l)) {
            out.extend_from_slice(&b[i..i + 12]);
            i += 12;
        } else if (0xd800..0xe000).contains(&unit) {
            out.extend_from_slice(b"\\ufffd");
            i += 6;
        } else {
            out.extend_from_slice(&b[i..i + 6]);
            i += 6;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
