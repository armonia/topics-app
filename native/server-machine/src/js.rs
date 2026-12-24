//! The few JavaScript conversions whose result shows in an answer.

use serde_json::{Map, Number, Value};

/// A number as `JSON.stringify` writes it: no `.0` on an integer, `null` when not finite.
pub fn num(value: f64) -> Value {
    if !value.is_finite() {
        return Value::Null;
    }
    if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
        return Value::Number(Number::from(value as i64));
    }
    Number::from_f64(value).map_or(Value::Null, Value::Number)
}

/// `Math.round`: halves go up, also below zero.
pub fn round(value: f64) -> f64 {
    (value + 0.5).floor()
}

/// A number inside a template string. Exact for the magnitudes used here.
pub fn text(value: f64) -> String {
    format!("{value}")
}

/// `toFixed(1)`: an exact tie (an odd number of quarters) goes up, where Rust goes to even.
pub fn fixed1(value: f64) -> String {
    let quarters = value * 4.0;
    if quarters.fract() == 0.0 && quarters % 2.0 != 0.0 {
        return format!("{:.1}", value + 0.01_f64.copysign(value));
    }
    format!("{value:.1}")
}

pub fn trim(value: &str) -> &str {
    value.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// `Number(string)`: `NaN` for anything that is not a number as a whole.
pub fn number(raw: &str) -> f64 {
    let s = trim(raw);
    if s.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if s.len() > 2 && s.get(..2).is_some_and(|p| p.eq_ignore_ascii_case(prefix)) {
            return u64::from_str_radix(&s[2..], radix).map_or(f64::NAN, |v| v as f64);
        }
    }
    match s {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        // Rust also reads "inf" and "nan", which JavaScript does not.
        _ if s.chars().any(|c| !matches!(c, '0'..='9' | '.' | 'e' | 'E' | '+' | '-')) => f64::NAN,
        _ => s.parse().unwrap_or(f64::NAN),
    }
}

pub fn object<const N: usize>(entries: [(&str, Value); N]) -> Value {
    Value::Object(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect::<Map<_, _>>())
}
