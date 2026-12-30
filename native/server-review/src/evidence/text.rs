//! Strings as JavaScript measures, cuts and matches them.

use regress::{Match, Regex};

/// A pattern of ours, with the flags of its JavaScript literal (`g` aside).
pub fn js_regex(pattern: &str, flags: &str) -> Regex {
    Regex::with_flags(pattern, flags).expect("a pattern of this crate")
}

/// `static NAME: LazyLock<Regex>` from a JavaScript literal.
macro_rules! js_regexes {
    ($($name:ident = $pattern:expr, $flags:expr;)*) => {
        $(static $name: std::sync::LazyLock<regress::Regex> = std::sync::LazyLock::new(|| $crate::evidence::text::js_regex($pattern, $flags));)*
    };
}
pub(crate) use js_regexes;

pub fn is_match(re: &Regex, text: &str) -> bool {
    re.find(text).is_some()
}

pub fn group<'t>(found: &Match, text: &'t str, index: usize) -> Option<&'t str> {
    found.group(index).map(|range| &text[range])
}

/// `text.replace(/…/g, …)`.
pub fn replace_all<'t>(re: &Regex, text: &'t str, with: impl Fn(&Match) -> &'t str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut from = 0;
    for found in re.find_iter(text) {
        out.push_str(&text[from..found.start()]);
        out.push_str(with(&found));
        from = found.end();
    }
    out.push_str(&text[from..]);
    out
}

pub use topics_server_js::is_space;

pub use topics_server_js::js_trim as trim;

/// `.replace(/\s+/g, " ")`.
pub fn squeeze(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
        if !is_space(c) {
            out.push(c);
        } else if !in_space {
            out.push(' ');
        }
        in_space = is_space(c);
    }
    out
}

/// `text.length`.
pub fn units(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// The longest prefix within `max` units, and whether the cut falls inside a pair.
fn cut(text: &str, max: usize) -> (&str, Option<char>) {
    let mut used = 0;
    for (at, c) in text.char_indices() {
        used += c.len_utf16();
        if used > max {
            return (&text[..at], (used - max < c.len_utf16()).then_some(c));
        }
    }
    (text, None)
}

/// `text.slice(0, max)`. Half of a pair becomes U+FFFD, as when JavaScript
/// encodes it to UTF-8.
pub fn slice(text: &str, max: usize) -> String {
    let (head, split) = cut(text, max);
    let mut out = head.to_owned();
    if split.is_some() {
        out.push('\u{fffd}');
    }
    out
}

/// `JSON.stringify(text.slice(0, max))`, where half of a pair is written `\udXXX`.
pub fn json_slice(text: &str, max: usize) -> String {
    let (head, split) = cut(text, max);
    let mut out = topics_server_core::js::stringify(&head.into());
    if let Some(c) = split {
        out.pop();
        out.push_str(&format!("\\u{:04x}\"", c.encode_utf16(&mut [0; 2])[0]));
    }
    out
}

pub use topics_server_js::to_fixed;

/// `path.basename` for a path with no slash at its end.
pub fn base_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuts_count_utf16_units() {
        assert_eq!(slice("ab😀c", 4), "ab😀");
        assert_eq!(slice("ab😀c", 3), "ab\u{fffd}");
        assert_eq!(json_slice("a\"😀", 3), "\"a\\\"\\ud83d\"");
        assert_eq!(units("è😀"), 3);
    }

    #[test]
    fn halves_are_rounded_up() {
        assert_eq!(to_fixed(0.125, 2), "0.13");
        assert_eq!(to_fixed(1.005, 2), "1.00");
        assert_eq!(to_fixed(99.999, 2), "100.00");
        assert_eq!(to_fixed(0.2, 1), "0.2");
    }

    #[test]
    fn spaces_are_those_of_javascript() {
        assert_eq!(trim("\u{feff} a\u{85}\u{a0}"), "a\u{85}");
        assert_eq!(squeeze("a \u{a0}\n b"), "a b");
    }
}
