//! `server/lib/chat-mentions.ts`: does a text name a file, or the folder it lies
//! in? Every doubt answers yes: the file stays.
//!
//! Both sides are compared normalized: `%20`, shell and JSON escapes, the
//! composition of accents and the case do not tell two names apart. A folder
//! named at any level below an owned root keeps everything under it.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::{Captures, Regex};
use unicode_normalization::UnicodeNormalization;

/// A name shorter than this says nothing alone: it counts with its folder.
const DISTINCTIVE_NAME: usize = 8;

#[allow(clippy::unwrap_used)] // Constant patterns, compiled by the tests.
fn pattern(text: &str) -> Regex {
    Regex::new(text).unwrap()
}
static PERCENT: LazyLock<Regex> = LazyLock::new(|| pattern("(?:%[0-9a-fA-F]{2})+"));
static UNICODE_ESCAPE: LazyLock<Regex> = LazyLock::new(|| pattern(r"\\+u([0-9a-fA-F]{4})"));
static SHELL_ESCAPE: LazyLock<Regex> = LazyLock::new(|| pattern(r#"\\+([ ()'"&;#!$\[\]{}*?])"#));
static LINE_ESCAPE: LazyLock<Regex> = LazyLock::new(|| pattern(r"\\+[ntr]"));
static SLASHES: LazyLock<Regex> = LazyLock::new(|| pattern("/{2,}"));

fn unescaped(text: &str) -> String {
    let text = UNICODE_ESCAPE.replace_all(text, |c: &Captures| {
        u32::from_str_radix(&c[1], 16).ok().and_then(char::from_u32).map_or_else(|| c[0].to_string(), String::from)
    });
    SHELL_ESCAPE.replace_all(&text, "$1").replace('\\', "/")
}

pub fn normalize(text: &str) -> String {
    let mut text: Cow<'_, str> = if text.contains('%') {
        PERCENT.replace_all(text, |c: &Captures| {
            percent_encoding::percent_decode_str(&c[0]).decode_utf8().map_or_else(|_| c[0].to_string(), Cow::into_owned)
        })
    } else {
        Cow::Borrowed(text)
    };
    if text.contains('\\') {
        text = Cow::Owned(unescaped(&text));
    }
    let text = SLASHES.replace_all(&text, "/");
    if text.is_ascii() {
        text.to_ascii_lowercase()
    } else {
        text.nfc().collect::<String>().to_lowercase()
    }
}

/// The readings of a text: a stored `\n` is a line break in JSON, and a separator in a Windows path.
fn readings(text: &str) -> Vec<String> {
    let mut out = vec![normalize(text)];
    if text.contains('\\') {
        out.push(normalize(&LINE_ESCAPE.replace_all(text, " ")));
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Citation {
    None,
    Bare,
    Glob,
}

fn name_char(c: Option<char>) -> bool {
    c.is_some_and(|c| c.is_alphanumeric() || c == '_' || c == '-')
}

/// How `text` names the folder `key`: itself, through a pattern, or not (a file or folder inside it is another thing).
fn citation_of(text: &str, key: &str) -> Citation {
    let mut found = Citation::None;
    let mut from = 0;
    while let Some(at) = text[from..].find(key).map(|i| i + from) {
        from = at + text[at..].chars().next().map_or(1, char::len_utf8);
        let mut rest = text[at + key.len()..].chars();
        let next = rest.next();
        if name_char(next) || (next == Some('.') && name_char(rest.clone().next())) {
            continue;
        }
        if next != Some('/') {
            found = Citation::Bare;
            continue;
        }
        let stop = |c: &char| !(c.is_whitespace() || "/\"'`;&|<>()".contains(*c));
        let segment: String = rest.take(200).take_while(stop).collect();
        if segment.contains(['*', '{', '$', '[']) || (segment.contains('?') && !segment.contains('=')) {
            return Citation::Glob;
        }
        if matches!(segment.as_str(), "" | "." | "..") {
            found = Citation::Bare;
        }
    }
    found
}

fn name_of(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

/// `<parent>/<name>` of a path: how it reads absolute, from `~` or relative.
fn tail(path: &Path) -> String {
    normalize(&format!("{}/{}", path.parent().map(name_of).unwrap_or_default(), name_of(path)))
}

fn below(path: &Path, dir: &Path) -> bool {
    path.strip_prefix(dir).is_ok_and(|rest| !rest.as_os_str().is_empty())
}

struct Wanted {
    path: PathBuf,
    /// A text that holds this names the file itself.
    form: String,
    /// Folders between the file and its root: naming one keeps it.
    folders: Vec<String>,
    /// Roots above it, and whether it lies right in them: a pattern there keeps
    /// it, and naming the folder keeps a short name right in it.
    roots: Vec<(String, bool)>,
    short: bool,
}

fn wanted(path: &Path, roots: &[PathBuf]) -> Wanted {
    let name: String = name_of(path).nfc().collect();
    let short = name.encode_utf16().count() < DISTINCTIVE_NAME;
    let (mut folders, mut above) = (Vec::new(), Vec::new());
    for root in roots.iter().filter(|r| below(path, r)) {
        above.push((tail(root), path.parent() == Some(root.as_path())));
        let mut dir = path.parent();
        while let Some(found) = dir.filter(|d| below(d, root)) {
            let rest = found.strip_prefix(root).map(|r| r.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/"));
            folders.push(normalize(&format!("{}/{}", name_of(root), rest.unwrap_or_default())));
            dir = found.parent();
        }
    }
    Wanted { path: path.to_path_buf(), form: if short { tail(path) } else { normalize(&name) }, folders, roots: above, short }
}

/// The candidates nobody has named yet, and those somebody has.
pub struct Claims {
    left: Vec<Wanted>,
    pub shared: HashSet<PathBuf>,
}

impl Claims {
    pub fn new(candidates: &[PathBuf], roots: &[PathBuf]) -> Self {
        Self { left: candidates.iter().map(|p| wanted(p, roots)).collect(), shared: HashSet::new() }
    }

    pub fn open(&self) -> bool {
        !self.left.is_empty()
    }

    /// Every candidate `text` names, itself or through its folder, stays.
    pub fn read(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        for reading in readings(text) {
            let mut seen: HashMap<String, Citation> = HashMap::new();
            let mut cited = |key: &String| *seen.entry(key.clone()).or_insert_with(|| citation_of(&reading, key));
            let shared = &mut self.shared;
            self.left.retain(|w| {
                let named = reading.contains(&w.form)
                    || w.folders.iter().any(|f| cited(f) != Citation::None)
                    || w.roots.iter().any(|(key, direct)| {
                        let c = cited(key);
                        c == Citation::Glob || (c == Citation::Bare && w.short && *direct)
                    });
                if named {
                    shared.insert(w.path.clone());
                }
                !named
            });
        }
    }
}
