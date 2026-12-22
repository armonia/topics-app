//! JavaScript's character classes, so the guards ported from the server split,
//! trim and match text exactly as they do there.
//!
//! The gotchas, each one a way the port let through what the server refused:
//! JavaScript's `\s` (and `trim`, and `split(/\s+/)`) takes U+FEFF and not
//! U+0085, Rust's `char::is_whitespace` and Unicode `\s` the other way round;
//! `\w`, `\d` and `\b` are ASCII there and Unicode in the `regex` crate; and `.`
//! stops at `\r`, U+2028 and U+2029 as well as `\n`.

use regex::Regex;

/// JavaScript's `\s`: WhiteSpace plus LineTerminator.
pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'
    )
}

/// The characters JavaScript's `.` does not match.
pub fn is_js_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `String.prototype.trim`.
pub fn trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `s.split(/\s+/)` without its empty pieces.
pub fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(is_js_space).filter(|w| !w.is_empty())
}

/// `isBlankForApi`: the API refuses a text block with nothing visible in it (spaces, control and format characters).
pub fn is_blank_for_api(s: &str) -> bool {
    static VISIBLE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    !VISIBLE.get_or_init(|| Regex::new(r"[^\p{White_Space}\p{Cc}\p{Cf}]").unwrap()).is_match(s)
}

/// `.length`: UTF-16 code units, which is what the server counts.
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// The members of JavaScript's `\s`, written to sit inside a class.
const SPACE_MEMBERS: &str = r"\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

/// A JavaScript regex source (no `u` flag) as a `regex` crate pattern with the
/// same meaning: `\s`, `\S`, `\w`, `\W`, `\d`, `\D`, `\b`, `\B` and `.` take
/// their JavaScript sets. Only the forms the guards use are handled; any other
/// escape is passed on as written.
pub fn translate(js: &str) -> String {
    let mut out = String::new();
    let mut chars = js.chars().peekable();
    let mut in_class = false;
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                let Some(e) = chars.next() else {
                    out.push('\\');
                    break;
                };
                match (e, in_class) {
                    ('s', false) => out.push_str(&format!("[{SPACE_MEMBERS}]")),
                    ('S', false) => out.push_str(&format!("[^{SPACE_MEMBERS}]")),
                    ('w', false) => out.push_str("[A-Za-z0-9_]"),
                    ('W', false) => out.push_str("[^A-Za-z0-9_]"),
                    ('d', false) => out.push_str("[0-9]"),
                    ('D', false) => out.push_str("[^0-9]"),
                    ('b', false) => out.push_str(r"(?-u:\b)"),
                    ('B', false) => out.push_str(r"(?-u:\B)"),
                    ('s', true) => out.push_str(SPACE_MEMBERS),
                    ('w', true) => out.push_str("A-Za-z0-9_"),
                    ('d', true) => out.push_str("0-9"),
                    ('S' | 'W' | 'D' | 'b' | 'B', true) => panic!("negated class escape inside a class: {js}"),
                    (e, _) => {
                        out.push('\\');
                        out.push(e);
                    }
                }
            }
            '[' if !in_class => {
                in_class = true;
                out.push('[');
                // A `]` right after `[` or `[^` is a member in JavaScript only as `[^]`/`[]`, never used here.
                if chars.peek() == Some(&'^') {
                    out.push('^');
                    chars.next();
                }
            }
            ']' if in_class => {
                in_class = false;
                out.push(']');
            }
            '.' if !in_class => out.push_str(r"[^\n\r\x{2028}\x{2029}]"),
            // A literal `[` inside a class must be escaped for the `regex` crate (nested classes).
            '[' => out.push_str(r"\["),
            '&' | '~' | '-' if in_class && chars.peek() == Some(&c) => {
                // `&&`, `~~` and `--` are set operations in the `regex` crate.
                out.push('\\');
                out.push(c);
            }
            c => out.push(c),
        }
    }
    out
}

/// `new RegExp(js)` with JavaScript's classes.
pub fn regex(js: &str) -> Regex {
    Regex::new(&translate(js)).unwrap_or_else(|e| panic!("bad translated regex {js}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spaces_are_the_javascript_ones() {
        assert!(is_js_space('\u{FEFF}') && is_js_space('\u{A0}') && is_js_space('\u{2028}'));
        assert!(!is_js_space('\u{85}') && !is_js_space('\u{180E}'));
        assert_eq!(words("a\u{85}b c\u{FEFF}d").collect::<Vec<_>>(), vec!["a\u{85}b", "c", "d"]);
        assert_eq!(trim("\u{FEFF} x\u{85}"), "x\u{85}");
        assert_eq!(js_len("-\u{1F600}P"), 4);
    }

    #[test]
    fn a_translated_regex_matches_as_javascript_does() {
        assert!(regex(r"^\w+=").is_match("a_1=x"));
        assert!(!regex(r"^\w+=").is_match("é=x"));
        assert!(regex(r"\bgit\s+reset").is_match("git\u{FEFF}reset"));
        assert!(!regex(r"\bgit\s+reset").is_match("git\u{85}reset"));
        assert!(regex(r"^a.c$").is_match("abc") && !regex(r"^a.c$").is_match("a\rc"));
        assert!(regex(r"^\d*>>?\S").is_match("2>x") && !regex(r"^\d*>").is_match("\u{661}>"));
        assert!(regex(r#"[^\s]+"#).is_match("\u{85}") && !regex(r#"^[^\s]+$"#).is_match("a\u{FEFF}"));
        assert!(regex(r"[\w.-]+").is_match("a.b-c"));
    }
}
