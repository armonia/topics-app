//! The few JavaScript semantics the answers depend on.

use serde_json::Value;

/// `\s` of a JavaScript regular expression.
pub fn is_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// `String.prototype.slice(0, max)`: the length is in UTF-16 units. A pair cut in
/// half is dropped, where JavaScript keeps a lone surrogate.
pub fn slice_units(s: &str, max: usize) -> String {
    let mut units = 0;
    s.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= max
        })
        .collect()
}

/// A number as `JSON.stringify` writes it: no `.0` on an integral one.
pub fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        Value::from(n as i64)
    } else {
        serde_json::Number::from_f64(n).map(Value::Number).unwrap_or(Value::Null)
    }
}

/// `Math.round`.
pub fn round(n: f64) -> f64 {
    (n + 0.5).floor()
}

/// `Number.prototype.toFixed(1 | 2)`: a tie goes away from zero, where Rust picks the even digit.
pub fn to_fixed(n: f64, digits: usize) -> String {
    // The only exact ties are odd multiples of 1/4 (one digit) and of 1/8 (two).
    let scaled = n * if digits == 1 { 4.0 } else { 8.0 };
    let tie = scaled.fract() == 0.0 && (scaled % 2.0) != 0.0;
    let n = if tie { n + n.signum() * 1e-9 * n.abs().max(1.0) } else { n };
    format!("{n:.digits$}")
}

/// `decodeURIComponent`. `None` where JavaScript throws `URIError`.
pub fn decode_uri_component(s: &str) -> Option<String> {
    fn escaped(bytes: &[u8], at: usize) -> Option<u8> {
        if bytes.get(at) != Some(&b'%') {
            return None;
        }
        let hex = |b: &u8| (*b as char).to_digit(16);
        Some((hex(bytes.get(at + 1)?)? * 16 + hex(bytes.get(at + 2)?)?) as u8)
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'%' {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        let first = escaped(bytes, i)?;
        i += 3;
        let len = match first {
            0x00..=0x7f => 1,
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf7 => 4,
            _ => return None,
        };
        let mut sequence = vec![first];
        for _ in 1..len {
            sequence.push(escaped(bytes, i)?);
            i += 3;
        }
        std::str::from_utf8(&sequence).ok()?;
        out.extend_from_slice(&sequence);
    }
    String::from_utf8(out).ok()
}

/// `url.searchParams.get(name)`: the first value.
pub fn param(query: Option<&str>, name: &str) -> Option<String> {
    form_urlencoded::parse(query?.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
}

/// `matchRoute` of `server/utils.ts`: the `:id` segment of `pattern`, decoded.
/// `Ok(None)`: no match. `Err(())`: Bun throws on the escape.
pub fn match_id(path: &str, pattern: &str) -> Result<Option<String>, ()> {
    let (mut id, mut parts) = (None, path.split('/'));
    for wanted in pattern.split('/') {
        match parts.next() {
            Some(part) if wanted == ":id" => id = Some(part),
            Some(part) if part == wanted => {}
            _ => return Ok(None),
        }
    }
    if parts.next().is_some() {
        return Ok(None);
    }
    id.map(|raw| decode_uri_component(raw).ok_or(())).transpose()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_print_as_javascript_prints_them() {
        assert_eq!(number(12.0).to_string(), "12");
        assert_eq!(number(0.1).to_string(), "0.1");
        assert_eq!((to_fixed(1.25, 1), to_fixed(1.35, 1), to_fixed(0.125, 2), to_fixed(2.0, 1)), ("1.3".into(), "1.4".into(), "0.13".into(), "2.0".into()));
        assert_eq!(round(-2.5), -2.0);
    }

    #[test]
    fn a_route_matches_whole_segments() {
        assert_eq!(match_id("/api/people/a%20b", "/api/people/:id"), Ok(Some("a b".into())));
        assert_eq!(match_id("/api/people/", "/api/people/:id"), Ok(Some(String::new())));
        assert_eq!(match_id("/api/people/a/b", "/api/people/:id"), Ok(None));
        assert_eq!(match_id("/api/people/%zz", "/api/people/:id"), Err(()));
    }
}
