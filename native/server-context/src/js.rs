//! The few JavaScript behaviours the answers of Bun depend on.

use std::cmp::Ordering;

use serde_json::Value;

/// `String.prototype.length`.
pub fn len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `slice(0, units)`. A surrogate pair cut in half is dropped whole (JS keeps half).
pub fn head(text: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in text.char_indices() {
        used += c.len_utf16();
        if used > units {
            return &text[..at];
        }
    }
    text
}

/// A number as `JSON.stringify` writes it: no `.0` on a whole one.
pub fn num(n: f64) -> Value {
    if !n.is_finite() {
        Value::Null
    } else if n.fract() == 0.0 && n.abs() < 9e15 {
        Value::from(n as i64)
    } else {
        Value::from(n)
    }
}

/// `Math.round`.
pub fn round(n: f64) -> f64 {
    (n + 0.5).floor()
}

/// The order of `Array.prototype.sort` on strings.
pub fn cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `String.prototype.trim`, which also strips the byte order mark.
pub fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// `new Date().toISOString()`.
pub fn iso(ms: i64) -> String {
    let (days, rest) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // Civil date from days since 1970 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1000 % 60,
        rest % 1000
    )
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// `/api/x/:id` against a path: the raw segments under the `:` names, or `None`.
pub fn route<'a>(path: &'a str, pattern: &str) -> Option<Vec<&'a str>> {
    let mut params = Vec::new();
    let mut parts = path.split('/');
    for want in pattern.split('/') {
        let got = parts.next()?;
        if want.starts_with(':') {
            params.push(got);
        } else if want != got {
            return None;
        }
    }
    parts.next().is_none().then_some(params)
}

/// `decodeURIComponent`; `None` where it throws.
pub fn decode(part: &str) -> Option<String> {
    let bytes = part.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            if !hex.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            out.push(u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn javascript_values() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_767_323_045_678), "2026-01-02T03:04:05.678Z");
        assert_eq!(iso(951_827_696_000), "2000-02-29T12:34:56.000Z");
        assert_eq!(num(2.0).to_string(), "2");
        assert_eq!(num(0.25).to_string(), "0.25");
        assert_eq!(head("ab😀c", 3), "ab");
        assert_eq!(len("ab😀"), 4);
        assert_eq!(decode("agent%3Acontract").as_deref(), Some("agent:contract"));
        assert_eq!(decode("%zz"), None);
        assert_eq!(route("/api/memory/a/append", "/api/memory/:id/append"), Some(vec!["a"]));
        assert_eq!(route("/api/memory/a", "/api/memory/:id/append"), None);
    }
}
