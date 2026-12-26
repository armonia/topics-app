//! What the shell makes of one word, as far as the guard can know it without
//! running anything: variables, braces, tildes and partly known names.
//! `rm_guard.rs` judges the commands these words belong to.

use crate::rm_guard::{re, St};
use crate::rm_targets::has_glob;
use crate::shell_lexer::{Part, Word};
use regex::Regex;
use std::borrow::Cow;
use std::sync::OnceLock;

/// Values one word may expand to through braces, and their total size.
const MAX_BRACE_VALUES: usize = 4096;
const MAX_BRACE_BYTES: usize = 4_000_000;
const PID_PLACEHOLDER: &str = "1";

pub(crate) fn env_value(name: &str, st: &St) -> Option<String> {
    if st.tainted || !["HOME", "TMPDIR", "TMP"].contains(&name) {
        return None;
    }
    let value = if name == "HOME" { Some(home()) } else { std::env::var(name).ok() };
    value.filter(|v| v.starts_with('/'))
}

pub fn home() -> String {
    crate::platform::home_var().map(|h| h.to_string_lossy().into_owned()).unwrap_or_else(|| "/".into())
}

pub fn parts_of(w: &Word) -> Cow<'_, [Part]> {
    match &w.parts {
        Some(p) => Cow::Borrowed(p.as_slice()),
        None => Cow::Owned(vec![Part::Literal { value: w.value.clone(), text: w.text.clone() }]),
    }
}

/// `plainParameter`: the name of a plain `$x` / `${x}`, else none.
pub fn plain_parameter(part: &Part) -> Option<&str> {
    match part {
        Part::Simple { text } => Some(&text[1..]),
        Part::Param(p) if !p.modified => Some(&p.parameter),
        _ => None,
    }
}

pub fn literal_word(w: &Word, st: &St) -> Option<String> {
    word_values(w, st, false).map(|mut v| v.swap_remove(0))
}

fn brace_alternatives(text: &str) -> Option<Vec<String>> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let inner = &text[1..text.len() - 1];
    let ok = re(&RE, r"^([A-Za-z0-9_+][A-Za-z0-9_.+-]*)?(,([A-Za-z0-9_+][A-Za-z0-9_.+-]*)?)+$").is_match(inner) && !inner.contains("..");
    ok.then(|| inner.split(',').map(str::to_string).collect())
}

/// `wordValues`: every value the shell gives `w`, or none when one depends on an expansion not resolved here.
pub fn word_values(w: &Word, st: &St, braces: bool) -> Option<Vec<String>> {
    let parts = parts_of(w);
    let mut outs = vec![String::new()];
    let mut longest = 0usize;
    for (k, part) in parts.iter().enumerate() {
        if let Part::Brace { text, .. } = part {
            let alts = if braces { brace_alternatives(text)? } else { return None };
            // Braces multiply: past the cap the word is not read (the server runs out of memory there).
            longest = longest.saturating_add(alts.iter().map(String::len).max().unwrap_or(0));
            let count = outs.len().saturating_mul(alts.len());
            if count > MAX_BRACE_VALUES || count.saturating_mul(longest) > MAX_BRACE_BYTES {
                return None;
            }
            outs = outs.iter().flat_map(|o| alts.iter().map(move |a| format!("{o}{a}"))).collect();
            continue;
        }
        let piece = literal_part(part, k == 0, st)?;
        for o in outs.iter_mut() {
            o.push_str(&piece);
        }
    }
    Some(outs)
}

fn literal_part(part: &Part, leading: bool, st: &St) -> Option<String> {
    match part {
        Part::Literal { value, text } => {
            if has_glob(value) {
                return None;
            }
            if !text.contains('~') {
                return Some(value.clone());
            }
            let home = if leading && (text == "~" || text.starts_with("~/")) { env_value("HOME", st) } else { None };
            home.map(|h| format!("{h}{}", &value[1..]))
        }
        Part::Single { value, .. } | Part::AnsiC { value, .. } => Some(value.clone()),
        Part::Double { parts, .. } => {
            let mut out = String::new();
            for child in parts {
                if let Part::Literal { value, .. } = child {
                    out.push_str(value);
                    continue;
                }
                out.push_str(&parameter_value(child, leading && out.is_empty(), st)?);
            }
            Some(out)
        }
        _ => parameter_value(part, leading, st).filter(|v| !v.contains(|c: char| crate::js_text::is_js_space(c) || matches!(c, '*' | '?' | '['))),
    }
}

fn parameter_value(part: &Part, leading: bool, st: &St) -> Option<String> {
    let name = plain_parameter(part)?;
    if name == "$" && !leading {
        return Some(PID_PLACEHOLDER.into());
    }
    if leading {
        env_value(name, st)
    } else {
        None
    }
}

/// `partialWord`: `dir/pre*` for a word whose name is only partly known, or none when not even its folder is.
pub fn partial_word(w: &Word, st: &St) -> Option<String> {
    let parts = parts_of(w);
    let pieces = parts.iter().flat_map(|p| match p {
        Part::Double { parts, .. } => parts.iter().collect::<Vec<_>>(),
        other => vec![other],
    });
    let pieces: Vec<&Part> = pieces.collect();
    let mut known = String::new();
    let mut read = 0;
    for &piece in &pieces {
        let glob = matches!(piece, Part::Literal { value, .. } if value.contains(['*', '?', '[']));
        if let Some(value) = (!glob).then(|| literal_part(piece, known.is_empty(), st)).flatten() {
            known.push_str(&value);
            read += 1;
            continue;
        }
        // A glob still says where it starts; an expansion with nothing before it can be anything.
        match piece {
            Part::Literal { value, .. } if !value.starts_with('~') => known.push_str(&value[..value.find(['*', '?', '[']).unwrap_or(0)]),
            _ if known.is_empty() => return None,
            _ => {}
        }
        break;
    }
    // A `..` folder written after the unknown part can climb anywhere; `$A..$B` or one inside `$(...)` climbs nothing.
    let rest: String = pieces[read..].iter().map(|p| match p {
        Part::Literal { value, .. } | Part::Single { value, .. } | Part::AnsiC { value, .. } => value.as_str(),
        _ => "_",
    }).collect();
    if rest.split('/').any(|segment| segment == "..") {
        return None;
    }
    let (folder, name) = match known.rfind('/') {
        Some(0) => ("", &known[1..]),
        Some(at) => (&known[..at], &known[at + 1..]),
        None => (".", known.as_str()),
    };
    Some(format!("{folder}/{name}*"))
}
