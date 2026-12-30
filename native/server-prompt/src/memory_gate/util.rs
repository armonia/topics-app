//! JavaScript behaviours used by the memory readings.

use std::cmp::Ordering;

use regex::Regex;
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

/// The characters of the regex `\s` of JavaScript, for use inside a class.
pub(crate) use topics_server_js::SPACE;

/// A constant pattern of this crate. `None` only if the pattern were wrong.
pub(crate) fn re(pattern: &str) -> Option<Regex> {
    Regex::new(pattern).ok()
}

pub(crate) fn captures<'a>(pattern: &str, text: &'a str) -> Option<regex::Captures<'a>> {
    re(pattern)?.captures(text)
}

/// The first group as `Number(..)`.
pub(crate) fn number_in(pattern: &str, text: &str) -> Option<f64> {
    captures(pattern, text).and_then(|c| c.get(1)).and_then(|m| m.as_str().parse().ok()).filter(|n: &f64| n.is_finite())
}

pub(crate) use topics_server_js::string_to_number as to_number;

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
