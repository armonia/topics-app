//! What JavaScript does to numbers, strings and dates, where an answer shows it.

use serde_json::Value;

/// A number as `JSON.stringify` writes it: no `.0` on whole values, `null` for NaN and infinities.
pub fn num(x: f64) -> Value {
    if !x.is_finite() {
        Value::Null
    } else if x.fract() == 0.0 && x.abs() < 9.007_199_254_740_992e15 {
        Value::from(x as i64)
    } else {
        Value::from(x)
    }
}

/// `Math.round`: halves go up, also below zero.
pub fn round(x: f64) -> f64 {
    let floor = x.floor();
    if x - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

use topics_server_js::is_space;

pub use topics_server_js::js_trim as trim;

/// `.replace(/\s+/g, " ")`.
pub fn collapse_spaces(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        if is_space(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

pub use topics_server_js::utf16_head as utf16_prefix;

pub use topics_server_js::string_to_number as number;

/// `parseInt(text)` with no radix; `None` is NaN.
pub fn parse_int(text: &str) -> Option<f64> {
    Some(topics_server_js::parse_int(text, None)).filter(|n| !n.is_nan())
}

/// `Date.parse` of the ISO forms the database and the transcripts hold.
pub fn date_parse(text: &str) -> Option<i64> {
    topics_server_js::parse_iso_day(text)?.instant_or(topics_server_js::local_instant)
}

/// `decodeURIComponent`; `None` where it throws `URIError`.
pub fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = bytes.get(at + 1..at + 3)?;
            if !hex.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            out.push(u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `url.searchParams.get(name)`.
pub fn param(query: &str, name: &str) -> Option<String> {
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_read_and_write_as_javascript_does() {
        assert_eq!(num(2.0).to_string(), "2");
        assert_eq!(num(-0.0).to_string(), "0");
        assert_eq!(num(0.5).to_string(), "0.5");
        assert_eq!(num(f64::NAN), Value::Null);
        assert_eq!(round(-2.5), -2.0);
        assert_eq!(round(2.5), 3.0);
        assert_eq!(number(" 0x10 "), 16.0);
        assert_eq!(number(""), 0.0);
        assert!(number("inf").is_nan() && number("7d").is_nan());
        assert_eq!(parse_int(" 12abc"), Some(12.0));
        assert_eq!(parse_int("abc"), None);
    }

    #[test]
    fn dates_and_escapes() {
        assert_eq!(date_parse("1970-01-01T00:00:01Z"), Some(1000));
        assert_eq!(date_parse("nonsense"), None);
        assert_eq!(decode_uri_component("a%20b").as_deref(), Some("a b"));
        assert_eq!(decode_uri_component("%zz"), None);
        assert_eq!(decode_uri_component("%ff"), None);
        assert_eq!(utf16_prefix("a😀b", 2), "a");
    }
}
