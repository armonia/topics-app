//! JavaScript behaviours used by the memory readings.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, PoisonError};

use regex::Regex;
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

/// The characters of the regex `\s` of JavaScript, for use inside a class.
pub(crate) const SPACE: &str = r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

/// A constant pattern of this crate, compiled once. `None` only if the pattern were wrong.
/// Compiling costs a thousand times the match, and the census of the memory asks three for
/// each process of the machine.
pub(crate) fn re(pattern: &str) -> Option<Regex> {
    static KNOWN: LazyLock<Mutex<HashMap<String, Regex>>> = LazyLock::new(Mutex::default);
    let mut known = KNOWN.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(compiled) = known.get(pattern) {
        return Some(compiled.clone());
    }
    let compiled = Regex::new(pattern).ok()?;
    known.insert(pattern.to_owned(), compiled.clone());
    Some(compiled)
}

pub(crate) fn captures<'a>(pattern: &str, text: &'a str) -> Option<regex::Captures<'a>> {
    re(pattern)?.captures(text)
}

/// The first group as `Number(..)`.
pub(crate) fn number_in(pattern: &str, text: &str) -> Option<f64> {
    captures(pattern, text).and_then(|c| c.get(1)).and_then(|m| m.as_str().parse().ok()).filter(|n: &f64| n.is_finite())
}

/// `Number(text)` for a string.
pub(crate) fn to_number(text: &str) -> f64 {
    let t = crate::jsx::trim(text);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = t.strip_prefix(prefix) {
            if digits.is_empty() || digits.starts_with(['+', '-']) {
                return f64::NAN;
            }
            return u128::from_str_radix(digits, radix).map(|n| n as f64).unwrap_or(f64::NAN);
        }
    }
    match t {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        // Rust also reads "inf" and "nan", which JavaScript does not.
        _ if t.chars().all(|c| c.is_ascii_digit() || "+-.eE".contains(c)) => t.parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// `x.toFixed(1)`: an exact half goes away from zero, not to the even digit.
pub(crate) fn fixed1(x: f64) -> String {
    let quarters = x.abs() * 4.0;
    if quarters.fract() == 0.0 && quarters % 2.0 == 1.0 {
        let up = ((x.abs() * 10.0).floor() + 1.0) / 10.0;
        return format!("{:.1}", up.copysign(x));
    }
    if x.is_nan() {
        return "NaN".into();
    }
    if x == 0.0 {
        return "0.0".into();
    }
    format!("{x:.1}")
}

type Key = (Vec<u32>, Vec<char>, Vec<bool>);

fn key(text: &str) -> Key {
    const PUNCT: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    const LETTER: u32 = 0x0100_0000;
    let weight = |c: char| {
        if c.is_ascii_alphabetic() {
            LETTER + u32::from(c.to_ascii_lowercase())
        } else if c.is_ascii_digit() {
            0x1000 + u32::from(c)
        } else if let Some(at) = PUNCT.find(c) {
            0x100 + at as u32
        } else if c.is_whitespace() {
            u32::from(c) & 0xff
        } else {
            LETTER + u32::from(c.to_lowercase().next().unwrap_or(c))
        }
    };
    (
        text.nfd().filter(|c| !is_combining_mark(*c)).map(weight).collect(),
        text.nfd().filter(|c| is_combining_mark(*c)).collect(),
        text.chars().map(char::is_uppercase).collect(),
    )
}

/// `a.localeCompare(b)`, the rule of slice S3: punctuation, digits, letters; then accents; capitals last.
pub(crate) fn locale_compare(a: &str, b: &str) -> Ordering {
    key(a).cmp(&key(b))
}

/// `Array.sort` with a numeric comparator: stable, and a `NaN` difference keeps
/// the order (an insertion sort, so that no input makes it panic).
pub(crate) fn sort_js<T>(items: &mut [T], compare: impl Fn(&T, &T) -> Ordering) {
    for i in 1..items.len() {
        let mut j = i;
        while j > 0 && compare(&items[j - 1], &items[j]) == Ordering::Greater {
            items.swap(j - 1, j);
            j -= 1;
        }
    }
}

/// Descending by number, as `(a, b) => b - a`.
pub(crate) fn descending(a: f64, b: f64) -> Ordering {
    b.partial_cmp(&a).unwrap_or(Ordering::Equal)
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;
    use crate::memory_gate::owners::app_family_name;

    /// @covers PERF-IDLE-READS-01
    #[test]
    fn the_names_of_the_processes_do_not_compile_their_patterns_again() {
        let command = "/Users/someone/work/server/bin/a-program-of-nobody --port 3000";
        assert_eq!(app_family_name(command), "a-program-of-nobody");
        let started = Instant::now();
        (0..300).for_each(|_| drop(Regex::new(r"/([^/]+)\.app/")));
        let compiling = started.elapsed();
        let started = Instant::now();
        (0..300).for_each(|_| drop(app_family_name(command)));
        let naming = started.elapsed();
        assert!(naming * 3 < compiling, "{naming:?} for 300 names, {compiling:?} to compile 300 patterns");
    }
}
