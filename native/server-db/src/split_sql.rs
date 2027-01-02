//! `scripts/lib/db/split-sql.ts`: the statements of a SQL script, one by one.
//!
//! The boundaries are SQLite's own: a `;` outside strings, quoted names and
//! comments, except inside CREATE TRIGGER, which only ends at `; END ;`.

use crate::js::is_space;

/// Byte length of the token starting at `s`, as the `TOKEN` expression of the
/// TypeScript module matches it.
fn token_len(s: &str) -> usize {
    let b = s.as_bytes();
    let run = |f: fn(char) -> bool| s.find(|c| !f(c)).unwrap_or(s.len());
    // Quoted forms: a doubled closing quote stays inside, the end may be missing.
    let quoted = |close: u8, doubles: bool| {
        let mut i = 1;
        while i < b.len() {
            if b[i] == close {
                if !(doubles && b.get(i + 1) == Some(&close)) {
                    return i + 1;
                }
                i += 1;
            }
            i += 1;
        }
        b.len()
    };
    match s.chars().next() {
        Some('-') if b.get(1) == Some(&b'-') => s.find('\n').unwrap_or(s.len()),
        Some('/') if b.get(1) == Some(&b'*') => s[2..].find("*/").map_or(s.len(), |i| i + 4),
        Some('\'') => quoted(b'\'', true),
        Some('"') => quoted(b'"', true),
        Some('`') => quoted(b'`', true),
        Some('[') => quoted(b']', false),
        Some(c) if is_space(c) => run(is_space),
        Some(c) if is_word(c) => run(is_word),
        Some(c) => c.len_utf8(),
        None => 0,
    }
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// Pieces holding nothing but blanks and comments are dropped.
pub fn split_sql(script: &str) -> Vec<&str> {
    let mut statements = Vec::new();
    let (mut start, mut at) = (0, 0);
    let mut words: Vec<String> = Vec::new();
    let mut previous = String::new();
    let mut before_previous = String::new();
    while at < script.len() {
        let token = &script[at..at + token_len(&script[at..])];
        at += token.len();
        if token.starts_with(is_space) || token.starts_with("--") || token.starts_with("/*") {
            continue;
        }
        let word = token.to_uppercase();
        if token == ";" {
            let at_word = |i: usize| words.get(i).map_or("", String::as_str);
            let trigger = at_word(0) == "CREATE"
                && (at_word(1) == "TRIGGER"
                    || (matches!(at_word(1), "TEMP" | "TEMPORARY") && at_word(2) == "TRIGGER"));
            if trigger && !(previous == "END" && before_previous == ";") {
                before_previous = std::mem::replace(&mut previous, ";".into());
                continue;
            }
            if !words.is_empty() {
                statements.push(script[start..at].trim_matches(is_space));
            }
            start = at;
            words.clear();
            previous.clear();
            before_previous.clear();
            continue;
        }
        if words.len() < 3 {
            words.push(word.clone());
        }
        before_previous = std::mem::replace(&mut previous, word);
    }
    if !words.is_empty() {
        statements.push(script[start..].trim_matches(is_space));
    }
    statements
}
