//! The few JavaScript string and value behaviours the port depends on.

use serde_json::{Map, Value};

fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// `String.prototype.trim`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `s.length`: UTF-16 code units.
pub fn len16(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// `s.slice(0, units)`. JS keeps half of a surrogate pair cut in two; a Rust
/// string cannot, so the whole character is dropped.
pub fn head16(s: &str, units: usize) -> &str {
    let mut used = 0;
    for (at, c) in s.char_indices() {
        used += c.len_utf16();
        if used > units {
            return s.get(..at).unwrap_or(s);
        }
    }
    s
}

pub fn str_of<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn index_of(key: &str) -> Option<u32> {
    let n: u32 = key.parse().ok()?;
    (n != u32::MAX && n.to_string() == key).then_some(n)
}

/// The entries of an object in JavaScript's order: integer-like keys first.
pub fn entries(map: &Map<String, Value>) -> Vec<(&String, &Value)> {
    let mut indexed: Vec<_> = map.iter().filter_map(|(k, v)| Some((index_of(k)?, k, v))).collect();
    indexed.sort_by_key(|e| e.0);
    let others = map.iter().filter(|(k, _)| index_of(k).is_none());
    indexed.into_iter().map(|(_, k, v)| (k, v)).chain(others).collect()
}

/// `Date.parse` for the ISO 8601 forms the CLI writes. A time with no zone is
/// read as UTC (JavaScript reads it as local); other formats are not read.
pub fn parse_iso(s: &str) -> Option<i64> {
    let re = regex::Regex::new(
        r"^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[Tt ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?([Zz]|[+-][0-9]{2}:?[0-9]{2})?)?$",
    )
    .ok()?;
    let c = re.captures(s)?;
    let num = |i: usize| c.get(i).map_or(Some(0), |m| m.as_str().parse::<i64>().ok());
    let (year, month, day, hour, minute, second) = (num(1)?, num(2)?, num(3)?, num(4)?, num(5)?, num(6)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 24 || minute > 59 || second > 59 {
        return None;
    }
    if hour == 24 && (minute != 0 || second != 0) {
        return None;
    }
    let milli = c.get(7).map_or(0, |m| {
        let mut digits: String = m.as_str().chars().take(3).collect();
        while digits.len() < 3 {
            digits.push('0');
        }
        digits.parse::<i64>().unwrap_or(0)
    });
    // Days since 1970-01-01 (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let offset = match c.get(8).map(|m| m.as_str()) {
        Some(zone) if zone.len() > 1 => {
            let sign = if zone.starts_with('-') { -1 } else { 1 };
            let digits: String = zone.chars().filter(char::is_ascii_digit).collect();
            let value: i64 = digits.parse().ok()?;
            sign * (value / 100 * 60 + value % 100) * 60_000
        }
        _ => 0,
    };
    Some(days * 86_400_000 + hour * 3_600_000 + minute * 60_000 + second * 1000 + milli - offset)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_javascript_reads() {
        assert_eq!(parse_iso("2026-01-02T03:04:05.007Z"), Some(1_767_323_045_007));
        assert_eq!(parse_iso("2026-01-02T04:04:05.007+01:00"), Some(1_767_323_045_007));
        assert_eq!(parse_iso("soon"), None);
        assert_eq!(head16("a😀b", 2), "a");
        assert_eq!(len16("a😀"), 3);
        assert_eq!(trim("\u{feff} x\u{85} "), "x\u{85}");
    }
}
