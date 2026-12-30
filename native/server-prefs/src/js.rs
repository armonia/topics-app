//! What JavaScript does with a value and Rust does not by itself: the answers of
//! this crate must be the bytes Bun would have sent.

use serde_json::Value;

/// `url.searchParams.get(name)`.
pub fn query_param(query: Option<&str>, name: &str) -> Option<String> {
    url::form_urlencoded::parse(query.unwrap_or("").as_bytes()).find(|(key, _)| key == name).map(|(_, value)| value.into_owned())
}

/// `new URL(text).origin + pathname`, without its last slash, for http and https only.
pub fn http_base(text: &str) -> Option<String> {
    let url = url::Url::parse(text.trim()).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| format!("{}{}", url.origin().ascii_serialization(), url.path().strip_suffix('/').unwrap_or(url.path())))
}

/// The origin of `scheme://host`, `None` when the host is not one.
pub fn origin(tls: bool, host: &str) -> Option<String> {
    let scheme = if tls { "https" } else { "http" };
    url::Url::parse(&format!("{scheme}://{host}/")).ok().map(|u| u.origin().ascii_serialization())
}

/// `String(number)` of JavaScript.
pub fn number(n: f64) -> String {
    if !n.is_finite() {
        return if n.is_nan() { "NaN".into() } else if n > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if n == 0.0 {
        return "0".into();
    }
    // `{:e}` gives the shortest digits that round-trip: what ECMA-262 asks for.
    let sci = format!("{:e}", n.abs());
    let (mantissa, exponent) = sci.split_once('e').unwrap_or((sci.as_str(), "0"));
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let point = exponent.parse::<i32>().unwrap_or(0) + 1;
    let body = if k <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - k) as usize))
    } else if 0 < point && point <= 21 {
        format!("{}.{}", &digits[..point as usize], &digits[point as usize..])
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat(-point as usize))
    } else {
        let e = point - 1;
        let sign = if e < 0 { "-" } else { "+" };
        let tail = if k == 1 { String::new() } else { format!(".{}", &digits[1..]) };
        format!("{}{tail}e{sign}{}", &digits[..1], e.abs())
    };
    if n < 0.0 { format!("-{body}") } else { body }
}

/// Is this key an array index, which JavaScript lists before every other key?
fn index_key(key: &str) -> Option<u32> {
    let canonical = key == "0" || (!key.starts_with('0') && !key.is_empty() && key.bytes().all(|b| b.is_ascii_digit()));
    if !canonical {
        return None;
    }
    key.parse::<u32>().ok().filter(|n| *n < u32::MAX)
}

/// The keys of an object in the order `Object.keys` gives them.
pub fn entries(map: &serde_json::Map<String, Value>) -> Vec<(&String, &Value)> {
    let mut indexed: Vec<(u32, (&String, &Value))> = map.iter().filter_map(|e| index_key(e.0).map(|n| (n, e))).collect();
    indexed.sort_by_key(|e| e.0);
    indexed.into_iter().map(|e| e.1).chain(map.iter().filter(|e| index_key(e.0).is_none())).collect()
}

/// `JSON.stringify`.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write(value, &mut out);
    out
}

fn write_text(text: &str, out: &mut String) {
    out.push_str(&Value::from(text).to_string());
}

fn write(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        // JavaScript has doubles only: `1.0` is `1`, a long integer loses its tail.
        Value::Number(n) => match n.as_f64().filter(|f| f.is_finite()) {
            Some(f) => out.push_str(&number(f)),
            None => out.push_str("null"),
        },
        Value::String(s) => write_text(s, out),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (i, (key, item)) in entries(map).into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_text(key, out);
                out.push(':');
                write(item, out);
            }
            out.push('}');
        }
    }
}

pub use topics_server_js::is_space;

pub use topics_server_js::js_trim as trim;

pub use topics_server_js::string_to_number as to_number;

/// `parseInt(text)` with the radix left to the text.
pub fn parse_int(text: &str) -> f64 {
    topics_server_js::parse_int(text, None)
}

/// `decodeURIComponent`; `None` where it throws.
pub fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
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

/// `encodeURIComponent`.
pub fn encode_uri_component(text: &str) -> String {
    let mut out = String::new();
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The largest instant a `Date` holds, in milliseconds.
pub const MAX_DATE_MS: f64 = 8.64e15;

pub use topics_server_js::days_from_civil;

pub use topics_server_js::civil_from_days;

/// `Date.UTC`, overflowing fields included; `month` here counts from 1.
pub fn date_utc(year: i64, month: i64, day: i64, hour: i64, minute: i64, second: i64) -> i64 {
    let year = if (0..=99).contains(&year) { 1900 + year } else { year };
    let months = year * 12 + month - 1;
    let days = days_from_civil(months.div_euclid(12), months.rem_euclid(12) + 1, 1) + day - 1;
    (days * 86_400 + hour * 3600 + minute * 60 + second) * 1000
}

/// `new Date(ms).toISOString()`; `None` where it throws.
pub fn iso(ms: f64) -> Option<String> {
    if !ms.is_finite() {
        return None;
    }
    topics_server_js::iso_checked(ms.trunc() as i64)
}

pub use topics_server_js::now_ms;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numbers_and_keys_read_as_javascript_writes_them() {
        assert_eq!(stringify(&json!({ "b": 1.0, "10": 1e21, "2": -0.0, "a": [0.1, 1e-7, 123456789.5] })), r#"{"2":0,"10":1e+21,"b":1,"a":[0.1,1e-7,123456789.5]}"#);
        assert_eq!(number(0.000001), "0.000001");
        assert_eq!(number(12345678901234567890.0), "12345678901234567000");
    }

    #[test]
    fn dates() {
        assert_eq!(iso(1_767_323_045_000.0).as_deref(), Some("2026-01-02T03:04:05.000Z"));
        assert_eq!(date_utc(2026, 13, 1, 0, 0, 0), date_utc(2027, 1, 1, 0, 0, 0));
        assert_eq!(iso(-1.0).as_deref(), Some("1969-12-31T23:59:59.999Z"));
        assert_eq!(iso(9e15), None);
    }

    #[test]
    fn parsing() {
        assert_eq!(parse_int(" 12abc"), 12.0);
        assert!(parse_int("abc").is_nan());
        assert_eq!(decode_uri_component("a%20%C3%A8").as_deref(), Some("a è"));
        assert_eq!(decode_uri_component("%zz"), None);
    }
}
