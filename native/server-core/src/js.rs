//! Values as JavaScript writes them.

use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// What JavaScript calls white space (`trim`, `\s`): Rust's `White_Space`
/// without U+0085 NEXT LINE, plus U+FEFF. The one copy of the server.
pub fn is_space(c: char) -> bool {
    c != '\u{85}' && (c.is_whitespace() || c == '\u{feff}')
}

/// `String.prototype.trim`.
pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// `Date.now()`.
pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// `new Date(ms).toISOString()`.
pub fn iso_time(ms: i64) -> String {
    let (days, rest) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else {
        format!("{}{:06}", if year < 0 { '-' } else { '+' }, year.abs())
    };
    let (h, m, s, milli) = (rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000);
    format!("{year}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{milli:03}Z")
}

/// A number as `String(n)` gives it; `null` for what JSON cannot hold.
pub fn number(n: f64) -> String {
    if n.is_finite() {
        ryu_js::Buffer::new().format_finite(n).to_string()
    } else {
        "null".into()
    }
}

/// `JSON.stringify`: numbers as above, integer-like keys first, the others in
/// the order they were written.
pub fn stringify(value: &Value) -> String {
    // Written in place: a list of thousands of rows allocates nothing per string.
    let mut out = Vec::with_capacity(1024);
    write(value, &mut out);
    String::from_utf8(out).unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned())
}

/// `stringify` appended to what is being written.
pub fn write_into(value: &Value, out: &mut Vec<u8>) {
    write(value, out);
}

fn index_of(key: &str) -> Option<u32> {
    // The canonical decimal form only: digits, no leading zero.
    let digits = key.as_bytes();
    if !digits.first().is_some_and(u8::is_ascii_digit) || (digits.len() > 1 && digits[0] == b'0') || !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    key.parse().ok().filter(|n| *n != u32::MAX)
}

fn quoted(text: &str, out: &mut Vec<u8>) {
    // Writing a string into a `Vec` cannot fail.
    let _ = serde_json::to_writer(out, text);
}

fn entry(at: usize, key: &str, item: &Value, out: &mut Vec<u8>) {
    if at > 0 {
        out.push(b',');
    }
    quoted(key, out);
    out.push(b':');
    write(item, out);
}

fn write(value: &Value, out: &mut Vec<u8>) {
    match value {
        Value::Null => out.extend_from_slice(b"null"),
        Value::Bool(b) => out.extend_from_slice(if *b { b"true" } else { b"false" }),
        Value::Number(n) => match n.as_f64().filter(|n| n.is_finite()) {
            Some(n) => out.extend_from_slice(ryu_js::Buffer::new().format_finite(n).as_bytes()),
            None => out.extend_from_slice(b"null"),
        },
        Value::String(s) => quoted(s, out),
        Value::Array(items) => {
            out.push(b'[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write(item, out);
            }
            out.push(b']');
        }
        Value::Object(map) => {
            out.push(b'{');
            if map.keys().any(|k| index_of(k).is_some()) {
                let mut indexed: Vec<_> = map.iter().filter_map(|(k, v)| Some((index_of(k)?, k, v))).collect();
                indexed.sort_by_key(|entry| entry.0);
                let others = map.iter().filter(|(k, _)| index_of(k).is_none());
                for (at, (key, item)) in indexed.into_iter().map(|(_, k, v)| (k, v)).chain(others).enumerate() {
                    entry(at, key, item, out);
                }
            } else {
                for (at, (key, item)) in map.iter().enumerate() {
                    entry(at, key, item, out);
                }
            }
            out.push(b'}');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn white_space_is_that_of_javascript() {
        assert_eq!(trim("\u{feff}\u{a0} x \u{2028}\t"), "x");
        // U+0085 is white space for Rust and not for JavaScript.
        assert_eq!(trim(" \u{85}x\u{85} "), "\u{85}x\u{85}");
    }

    #[test]
    fn times_are_written_as_javascript_writes_them() {
        assert_eq!(iso_time(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_time(1_767_323_045_007), "2026-01-02T03:04:05.007Z");
        assert_eq!(iso_time(-1), "1969-12-31T23:59:59.999Z");
        assert_eq!(iso_time(951_782_400_000), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn numbers_and_keys_are_those_of_json_stringify() {
        let value = json!({ "b": 1.0, "10": 1e21, "2": 0.1, "a": [-0.0, 1e-7, 9007199254740993u64] });
        assert_eq!(stringify(&value), r#"{"2":0.1,"10":1e+21,"b":1,"a":[0,1e-7,9007199254740992]}"#);
        // Not the canonical form of an index, so they stay where they were written.
        let value = json!({ "07": "è \"\u{1}\n", "+1": 1, "4294967295": 2, "0": 3 });
        assert_eq!(stringify(&value), r#"{"0":3,"07":"è \"\u0001\n","+1":1,"4294967295":2}"#);
    }
}
