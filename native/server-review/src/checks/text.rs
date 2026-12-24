//! Strings and numbers as JavaScript handles them.

use serde_json::Value;
use topics_server_core::js;

/// The white space of `trim()` and `\s`.
pub fn is_js_space(c: char) -> bool {
    matches!(c, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

pub fn is_blank(s: &str) -> bool {
    trim(s).is_empty()
}

pub fn len16(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, n)` in UTF-16 units. A character cut in half becomes U+FFFD, as it
/// does in Bun the moment the string is written out as UTF-8.
pub fn head16(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// `n.toFixed(1)`: a tie goes away from zero, where Rust goes to the even digit.
pub fn fixed1(n: f64) -> String {
    if !n.is_finite() {
        return if n.is_nan() { "NaN".into() } else if n > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    let n = if n == 0.0 { 0.0 } else { n };
    let quarters = n * 4.0;
    // Only an odd number of quarters sits exactly between two tenths.
    let tie = quarters.fract() == 0.0 && quarters.abs() < 9e15 && quarters.rem_euclid(2.0) == 1.0;
    format!("{:.1}", if tie { n + n.signum() * 0.01 } else { n })
}

/// `Math.round`.
pub fn round(n: f64) -> i64 {
    let floor = n.floor();
    (if n - floor >= 0.5 { floor + 1.0 } else { floor }) as i64
}

/// `String(value)` of something parsed from JSON.
pub fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => js::number(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|v| if v.is_null() { String::new() } else { js_string(v) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `JSON.parse`, or `None` where it would throw.
pub fn parse_json(raw: &str) -> Option<Value> {
    serde_json::from_str(raw).ok()
}

/// Decodes a stream as `TextDecoder` does: replacement characters, no BOM.
#[derive(Default)]
pub struct Utf8Stream {
    pending: Vec<u8>,
    started: bool,
}

impl Utf8Stream {
    pub fn push(&mut self, bytes: &[u8], out: &mut String) {
        self.pending.extend_from_slice(bytes);
        self.drain(out, false);
    }
    pub fn finish(&mut self, out: &mut String) {
        self.drain(out, true);
    }
    fn drain(&mut self, out: &mut String, last: bool) {
        let mut text = String::new();
        let mut at = 0;
        while at < self.pending.len() {
            match std::str::from_utf8(&self.pending[at..]) {
                Ok(good) => {
                    text.push_str(good);
                    at = self.pending.len();
                }
                Err(e) => {
                    let end = at + e.valid_up_to();
                    text.push_str(&String::from_utf8_lossy(&self.pending[at..end]));
                    match e.error_len() {
                        Some(n) => {
                            text.push('\u{fffd}');
                            at = end + n;
                        }
                        None if last => {
                            text.push('\u{fffd}');
                            at = self.pending.len();
                        }
                        None => {
                            at = end;
                            break;
                        }
                    }
                }
            }
        }
        self.pending.drain(..at);
        if !self.started && !text.is_empty() {
            self.started = true;
            text = text.strip_prefix('\u{feff}').map(str::to_string).unwrap_or(text);
        }
        out.push_str(&text);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tie_is_rounded_as_javascript_does() {
        let said: Vec<_> = [0.25, 1.25, 0.75, -0.25, 0.15, -0.04, 0.0, 33.6].iter().map(|n| fixed1(*n)).collect();
        assert_eq!(said, ["0.3", "1.3", "0.8", "-0.3", "0.1", "-0.0", "0.0", "33.6"]);
        assert_eq!((round(0.5), round(1.5), round(-0.5), round(2.4)), (1, 2, 0, 2));
    }

    #[test]
    fn a_character_split_between_two_reads_is_whole() {
        let (mut stream, mut out) = (Utf8Stream::default(), String::new());
        for part in [&b"\xef\xbb\xbfa\xc3"[..], &b"\xa8\xff"[..], &b"\xe2\x82"[..]] {
            stream.push(part, &mut out);
        }
        stream.finish(&mut out);
        assert_eq!(out, "aè\u{fffd}\u{fffd}");
    }
}
