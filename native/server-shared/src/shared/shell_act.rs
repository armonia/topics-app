//! `shared/shell-act.ts`: what an ACT is, how much each kind weighs, and how a
//! path, a list of files or a pattern is read out.

use std::sync::LazyLock;

use regex::Regex;

use crate::shared::views_util::{js_trim, utf16_head, utf16_len};

/// A constant pattern, compiled once. `\w`, `\d` and `\b` are written `(?-u:…)`:
/// in the TypeScript they are ASCII.
macro_rules! re {
    ($pattern:expr) => {{
        static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new($pattern).expect("a constant pattern"));
        &*RE
    }};
}
pub(crate) use re;

#[derive(Debug, Clone, Default)]
pub(crate) struct Weighed {
    pub key: String,
    pub what: Option<String>,
    pub place: Option<String>,
    pub host: Option<String>,
    pub weight: i32,
}

/// The act that counts wins: publishing over testing, testing over editing, editing over reading.
pub(crate) mod weight {
    pub const NOTHING: i32 = 0;
    pub const WAIT: i32 = 8;
    pub const LIST: i32 = 15;
    pub const READ: i32 = 30;
    pub const GIT_READ: i32 = 34;
    pub const SEARCH: i32 = 40;
    pub const REMOTE_READ: i32 = 46;
    pub const QUERY: i32 = 50;
    pub const REQUEST: i32 = 52;
    pub const RUN: i32 = 60;
    pub const PROCESS: i32 = 62;
    pub const INSTALL: i32 = 68;
    pub const EDIT: i32 = 72;
    pub const MEDIA: i32 = 74;
    pub const TEST: i32 = 84;
    pub const COMMIT: i32 = 88;
    pub const PUBLISH: i32 = 96;
}

pub(crate) fn act(key: impl Into<String>, weight: i32) -> Weighed {
    Weighed { key: key.into(), weight, ..Weighed::default() }
}

pub(crate) fn act_on(key: impl Into<String>, what: impl Into<String>, weight: i32) -> Weighed {
    Weighed { key: key.into(), what: Some(what.into()), weight, ..Weighed::default() }
}

pub(crate) fn none() -> Weighed {
    act("none", weight::NOTHING)
}

const MAX_WHAT: usize = 48;

pub(crate) fn short(text: &str) -> String {
    let spaced = re!(r"[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+").replace_all(text, " ");
    let one = js_trim(&spaced);
    if utf16_len(one) > MAX_WHAT {
        format!("{}…", utf16_head(one, MAX_WHAT - 1))
    } else {
        one.to_string()
    }
}

pub(crate) fn is_flag(w: &str) -> bool {
    w.starts_with('-') && w.len() > 1
}

/// A word the shell would still compute cannot be read out.
pub(crate) fn opaque(w: &str) -> bool {
    w.contains(['$', '`', '*', '{', '\u{1}'])
}

pub(crate) fn looks_like_path(w: &str) -> bool {
    w.contains(['/', '.']) && !re!(r"^(?-u:\d)+(\.(?-u:\d)+)*$").is_match(w) && !re!("^https?:").is_match(w)
}

/// `client/src/components/Chat/GoalBar.tsx` reads `GoalBar.tsx`.
pub(crate) fn file_name(path: &str) -> String {
    let clean = path.trim_end_matches(['\\', '/']);
    let name = clean.rsplit(['/', '\\']).next().unwrap_or(clean);
    if name.is_empty() { path } else { name }.to_string()
}

/// A folder by its last name, or the last two when the last says nothing by itself.
pub(crate) fn folder_name(path: &str) -> Option<String> {
    let mut parts: Vec<&str> = path.split('/').filter(|p| !matches!(*p, "" | "." | ".." | "~")).collect();
    while parts.last().is_some_and(|p| opaque(p)) {
        parts.pop();
    }
    let last = parts.pop()?;
    match parts.pop() {
        Some(parent) if !opaque(parent) && matches!(last, "src" | "lib" | "app" | "dist" | "docs" | "test" | "tests") => Some(short(&format!("{parent}/{last}"))),
        _ => Some(short(last)),
    }
}

/// The act on some files: the one by name, the first when there are more, or none that can be read.
pub(crate) fn on_files(key: &str, words: &[String], weight: i32) -> Weighed {
    let files: Vec<&String> = words.iter().filter(|w| !is_flag(w) && !opaque(w) && *w != "." && !w.starts_with("/dev/")).collect();
    let Some(first) = files.first() else { return act(format!("{key}Some"), weight) };
    let what = short(&file_name(first));
    if files.len() == 1 {
        act_on(key, what, weight)
    } else {
        act_on(format!("{key}More"), what, weight)
    }
}

/// An act that names its object when it can be read, and has a key of its own (`…Some`) when it cannot.
pub(crate) fn named(key: &str, what: Option<&str>, weight: i32) -> Weighed {
    match what.filter(|w| !w.is_empty() && !opaque(&utf16_head(w, 2))) {
        Some(what) => act_on(key, short(what), weight),
        None => act(format!("{key}Some"), weight),
    }
}

/// Whether `flag` is one of the space separated `flags`.
pub(crate) fn takes(flags: &str, flag: &str) -> bool {
    !flag.is_empty() && flags.split(' ').any(|f| f == flag)
}

/// The operands of a program: its words, without the flags and the values the flags take.
pub(crate) fn operands(words: &[String], takes_value: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 1;
    while i < words.len() {
        let w = &words[i];
        if w == "--" {
            out.extend_from_slice(&words[i + 1..]);
            break;
        }
        if takes(takes_value, w) {
            i += 1;
        } else if !is_flag(w) && w != "-" {
            out.push(w.clone());
        }
        i += 1;
    }
    out
}

pub(crate) fn flag_value(words: &[String], flags: &[&str]) -> Option<String> {
    for i in 1..words.len() {
        if flags.contains(&words[i].as_str()) {
            return words.get(i + 1).cloned();
        }
        let long = flags.iter().find(|f| f.starts_with("--") && words[i].strip_prefix(**f).is_some_and(|rest| rest.starts_with('=')));
        if let Some(long) = long {
            return Some(words[i][long.len() + 1..].to_string());
        }
    }
    None
}

static LETTERS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{L}\p{N}<>=#]").expect("a constant pattern"));

/// `foo\|bar\(` reads `foo, bar`: the words looked for, without the escapes that carry them.
pub(crate) fn readable_pattern(pattern: &str) -> String {
    let parts: Vec<String> = re!(r"\\?\|")
        .split(pattern)
        .map(|p| {
            let p = re!(r"\\[bswdB][*+?]?|[\^$]").replace_all(p, " ");
            let p = re!(r"\\([^\n\r\u{2028}\u{2029}])").replace_all(&p, "$1").replace('`', "");
            let p = re!(r"\.\*|\.\+|\[[^\]]*\][+*?]?|[()?+*]").replace_all(&p, " ");
            let p = re!(r"[\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+").replace_all(&p, " ");
            js_trim(&p).to_string()
        })
        .filter(|p| LETTERS.is_match(p))
        .collect();
    match parts.len() {
        0 => String::new(),
        1 | 2 => parts.join(", "),
        _ => format!("{}, {}…", parts[0], parts[1]),
    }
}

pub(crate) fn strongest(acts: &[Weighed]) -> Weighed {
    let named_one = |a: &Weighed| a.what.as_deref().is_some_and(|w| !w.is_empty());
    let mut best = none();
    // Between two acts of the same weight, the one that can name its object says more.
    for act in acts {
        if act.weight > best.weight || (act.weight == best.weight && !named_one(&best) && named_one(act)) {
            best = act.clone();
        }
    }
    best
}
