//! Strings as JavaScript cuts them: white space, UTF-16 lengths, numbers.

use crate::ports::Output;

pub(super) fn is_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// `s.trim()`.
pub(super) fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `s?.trim() || null`.
pub(super) fn filled(s: Option<&str>) -> Option<&str> {
    s.map(trim).filter(|s| !s.is_empty())
}

/// `s.slice(0, n)`.
pub(super) fn head(s: &str, n: usize) -> String {
    if s.len() <= n {
        return s.to_owned();
    }
    String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<_>>())
}

/// `s.slice(-n)`.
pub(super) fn tail(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().collect();
    String::from_utf16_lossy(
        units
            .get(units.len().saturating_sub(n)..)
            .unwrap_or_default(),
    )
}

/// `s.replace(/\s+/g, " ")`.
pub(super) fn one_line(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        let space = is_space(c);
        if !space {
            out.push(c);
        } else if !in_space {
            out.push(' ');
        }
        in_space = space;
    }
    out
}

/// The lines of a git answer, trimmed, without the empty ones.
pub(super) fn lines(s: &str) -> Vec<String> {
    s.split('\n')
        .map(trim)
        .filter(|l| !l.is_empty())
        .map(str::to_owned)
        .collect()
}

/// `Number(stdout.trim())` of a `--count`: an empty answer is 0, as in JavaScript.
pub(super) fn count(s: &str) -> Option<i64> {
    match trim(s) {
        "" => Some(0),
        digits => digits.parse().ok(),
    }
}

/// `Number.parseInt(s, 10)`.
pub(super) fn parse_int(s: &str) -> Option<i64> {
    let s = trim(s);
    let end = s
        .char_indices()
        .find(|(i, c)| !(c.is_ascii_digit() || (*i == 0 && matches!(c, '-' | '+'))))
        .map_or(s.len(), |(i, _)| i);
    s.get(..end)?.parse().ok()
}

/// The end of what a failed command said, or `fallback` when it said nothing.
pub(super) fn said(out: &Output, n: usize, fallback: &str) -> String {
    let text = if out.stderr.is_empty() {
        &out.stdout
    } else {
        &out.stderr
    };
    let end = tail(trim(text), n);
    if end.is_empty() {
        fallback.to_owned()
    } else {
        end
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuts_count_utf16_units_and_spaces_are_those_of_javascript() {
        assert_eq!(head("a😀b", 3), "a😀");
        assert_eq!(tail("a😀b", 1), "b");
        assert_eq!(one_line("a \n\t b\u{a0}c"), "a b c");
        assert_eq!(trim("\u{feff} x \u{85}"), "x \u{85}");
        assert_eq!(
            (count("\n"), count("12\n"), count("x")),
            (Some(0), Some(12), None)
        );
        assert_eq!(
            (parse_int("12abc"), parse_int(""), parse_int("-3")),
            (Some(12), None, Some(-3))
        );
    }
}
