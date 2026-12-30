//! What JavaScript does with strings, numbers and dates, where Rust differs.

use serde_json::Value;

pub use topics_server_js::js_trim as trim;

pub use topics_server_js::trim_end;


/// `text.slice(0, n)`: `n` counts UTF-16 units.
pub fn cut(text: &str, n: usize) -> String {
    if text.len() <= n {
        return text.to_string();
    }
    let units: Vec<u16> = text.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// The order of `Array.prototype.sort()` on strings.
pub fn compare(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `Math.round`.
pub fn round(n: f64) -> i64 {
    topics_server_js::round(n) as i64
}

pub use topics_server_js::string_to_number as number;

pub use topics_server_js::to_number as number_of;

/// `Date.parse` of the ISO forms (and of SQLite's, with a space); without an
/// offset a date is UTC and a time is local, as the standard wants.
pub fn date_parse(text: &str) -> Option<i64> {
    topics_server_js::parse_iso(text)?.instant_or(topics_server_js::local_instant)
}

/// `n.toFixed(3)`: a tie goes up, where Rust rounds it to even.
pub fn fixed3(n: f64) -> String {
    let exact = format!("{n:.60}");
    let Some(dot) = exact.find('.') else { return exact };
    let up = exact.as_bytes().get(dot + 4).is_some_and(|d| *d >= b'5');
    let kept = exact[..dot].to_string() + &exact[dot + 1..dot + 4];
    let scaled = kept.parse::<u128>().unwrap_or(0) + u128::from(up);
    format!("{}.{:03}", scaled / 1000, scaled % 1000)
}

/// `encodeURIComponent`.
pub fn encode_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `${value}` of a JSON value, absent included.
pub fn show(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => topics_server_core::js::stringify(other),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strings_are_cut_by_utf16_units() {
        assert_eq!(cut("è già", 3), "è g");
        assert_eq!(cut("a🚀b", 3), "a🚀");
        assert_eq!(cut("abc", 9), "abc");
    }

    #[test]
    fn numbers_are_read_and_written_as_javascript_does() {
        assert_eq!(number(" 5 "), 5.0);
        assert_eq!(number("0x10"), 16.0);
        assert_eq!(number("1e3"), 1000.0);
        assert!(number("5s").is_nan() && number("inf").is_nan() && number("NaN").is_nan());
        assert_eq!(fixed3(0.0625), "0.063");
        assert_eq!(fixed3(1.0), "1.000");
        assert_eq!(fixed3(1.0 / 3.0), "0.333");
        assert_eq!(round(2.5), 3);
    }

    #[test]
    fn dates_are_utc_with_an_offset_or_without_a_time() {
        assert_eq!(date_parse("1970-01-02"), Some(86_400_000));
        assert_eq!(date_parse("1970-01-01T00:00:01.500Z"), Some(1500));
        assert_eq!(date_parse("1970-01-01T02:00+02:00"), Some(0));
        assert_eq!(date_parse("soon"), None);
    }
}
