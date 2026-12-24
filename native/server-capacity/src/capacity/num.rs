//! Numbers as JavaScript computes and prints them. `f64::max` and `f64::min`
//! drop a NaN, `Math.max` and `Math.min` return it.

pub use crate::js_compat::round;

pub fn max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

pub fn min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}

pub fn clamp(n: f64, lo: f64, hi: f64) -> f64 {
    max(lo, min(hi, n))
}

/// `Number.isFinite`, with `null` as not a number.
pub fn finite(n: Option<f64>) -> Option<f64> {
    n.filter(|n| n.is_finite())
}

/// `Math.round(n * 10) / 10`.
pub fn tenth(n: f64) -> f64 {
    round(n * 10.0) / 10.0
}

/// `${n}`.
pub fn text(n: f64) -> String {
    if n.is_nan() {
        "NaN".into()
    } else if n.is_infinite() {
        if n > 0.0 { "Infinity".into() } else { "-Infinity".into() }
    } else {
        topics_server_core::js::number(n)
    }
}

/// `n.toFixed(digits)`. Rust breaks an exact tie to even, JavaScript away from zero.
pub fn fixed(n: f64, digits: usize) -> String {
    if !n.is_finite() || n.abs() >= 1e21 {
        return text(n);
    }
    let n = if n == 0.0 { 0.0 } else { n };
    let long = format!("{n:.60}");
    let tail = long.split_once('.').map_or("", |(_, decimals)| &decimals[digits.min(60)..]);
    let tie = tail.starts_with('5') && tail[1..].bytes().all(|b| b == b'0');
    if tie {
        let nudge = 0.25 / 10f64.powi(digits as i32);
        return format!("{:.*}", digits, n + nudge.copysign(n));
    }
    format!("{n:.digits$}")
}

/// `text.trim()`: JavaScript trims U+FEFF and leaves U+0085, Rust the opposite.
pub fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

/// `Number(text)`.
pub fn parse(text: &str) -> f64 {
    let text = trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = text.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return digits.chars().filter_map(|c| c.to_digit(radix)).fold(0.0, |n, d| n * f64::from(radix) + f64::from(d));
        }
    }
    match text {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        // Rust also reads "inf" and "nan".
        _ if text.bytes().all(|b| b.is_ascii_digit() || b"+-.eE".contains(&b)) => text.parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// `[...values].sort((a, b) => a - b)`.
pub fn sorted(values: impl IntoIterator<Item = f64>) -> Vec<f64> {
    let mut values: Vec<f64> = values.into_iter().collect();
    values.sort_by(f64::total_cmp);
    values
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_are_printed_as_javascript_prints_them() {
        assert_eq!(fixed(0.25, 1), "0.3");
        assert_eq!(fixed(0.35, 1), "0.3");
        assert_eq!(fixed(2.5, 0), "3");
        assert_eq!(fixed(0.125, 2), "0.13");
        assert_eq!(fixed(0.42, 2), "0.42");
        assert_eq!(fixed(-0.0, 1), "0.0");
        assert_eq!(fixed(f64::NAN, 1), "NaN");
        assert_eq!(fixed(1e21, 1), "1e+21");
        assert_eq!(text(12.0), "12");
        assert_eq!(text(f64::INFINITY), "Infinity");
    }

    #[test]
    fn a_missing_number_wins_over_a_bound() {
        assert!(max(0.0, f64::NAN).is_nan());
        assert!(clamp(f64::NAN, 1.0, 8.0).is_nan());
        assert_eq!(clamp(9.0, 1.0, 8.0), 8.0);
    }

    #[test]
    fn text_becomes_the_number_javascript_reads() {
        assert_eq!(parse(" 12 "), 12.0);
        assert_eq!(parse(""), 0.0);
        assert_eq!(parse("0x10"), 16.0);
        assert!(parse("inf").is_nan());
        assert!(parse("5 GB").is_nan());
        assert_eq!(trim("\u{feff} a\u{85}"), "a\u{85}");
    }
}
