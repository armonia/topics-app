//! `server/lib/chat-mentions.ts`: does a text name a file, or the folder it lies
//! in? Every doubt answers yes: the file stays.
//!
//! Both sides are compared normalized: `%20`, shell and JSON escapes, the
//! composition of accents and the case do not tell two names apart. A folder
//! named at any level below an owned root keeps everything under it.

#[cfg(test)]
mod tests;

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::{Captures, Regex};
use unicode_normalization::UnicodeNormalization;

use super::files::lexical;

/// A name shorter than this says nothing alone: it counts with its folder.
const DISTINCTIVE_NAME: usize = 8;
/// Long enough for a list of many chats in braces.
const SEGMENT_MAX: usize = 4000;
/// A piece in the middle of a pattern says which chat from this length on: a dash or one letter is in every id.
const PIECE_MIN: usize = 4;

#[allow(clippy::unwrap_used)] // Constant patterns, compiled by the tests.
fn pattern(text: &str) -> Regex {
    Regex::new(text).unwrap()
}
static PERCENT: LazyLock<Regex> = LazyLock::new(|| pattern("(?:%[0-9a-fA-F]{2})+"));
static UNICODE_ESCAPE: LazyLock<Regex> = LazyLock::new(|| pattern(r"\\+u([0-9a-fA-F]{4})"));
static SHELL_ESCAPE: LazyLock<Regex> = LazyLock::new(|| pattern(r#"\\+([ ()'"&;#!$\[\]{}*?])"#));
static LINE_ESCAPE: LazyLock<Regex> = LazyLock::new(|| pattern(r"\\+[ntr]"));
static VARIABLE: LazyLock<Regex> = LazyLock::new(|| pattern(r"\$(?:\{[^}]*\}?|[a-z0-9_]*)"));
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

#[derive(Debug, Default)]
struct Citation {
    /// The folder itself.
    bare: bool,
    /// Each pattern right in it, as written up to the next separator.
    patterns: Vec<String>,
}

fn name_char(c: Option<char>) -> bool {
    c.is_some_and(|c| c.is_alphanumeric() || c == '_' || c == '-')
}

/// How `text` names the folder `key`: itself, through a pattern, or not (a file or folder inside it is another thing).
fn citation_of(text: &str, key: &str) -> Citation {
    let mut found = Citation::default();
    let mut from = 0;
    while let Some(at) = text[from..].find(key).map(|i| i + from) {
        from = at + text[at..].chars().next().map_or(1, char::len_utf8);
        let mut rest = text[at + key.len()..].chars();
        let next = rest.next();
        if name_char(next) || (next == Some('.') && name_char(rest.clone().next())) {
            continue;
        }
        if next != Some('/') {
            found.bare = true;
            continue;
        }
        let stop = |c: &char| !(c.is_whitespace() || "/\"'`;&|<>()".contains(*c));
        let segment: String = rest.take(SEGMENT_MAX).take_while(stop).collect();
        if segment.contains(['*', '{', '$', '[']) || (segment.contains('?') && !segment.contains('=')) {
            found.patterns.push(segment);
        } else if matches!(segment.as_str(), "" | "." | "..") {
            found.bare = true;
        }
    }
    found
}

/// Does a text that cites the folder of every chat mean the one of `chat`? The
/// folder and the bare id are not enough: a plain `ls` of it prints every id.
/// `lines`: `reading` has its stored line breaks as such, so `<id>/` is a path
/// and not the end of a line of that list.
fn means_chat(c: &Citation, reading: &str, lines: bool, chat: &str) -> bool {
    if !c.bare && c.patterns.is_empty() {
        return false;
    }
    if lines && reading.contains(&format!("{chat}/")) {
        return true;
    }
    c.patterns.iter().any(|p| {
        if p.contains('$') && reading.contains(chat) {
            return true;
        }
        let plain = VARIABLE.replace_all(p, "*");
        let mut pieces = plain.split(['*', '?', '[', ']', '{', '}', ',']);
        let start = pieces.next().unwrap_or_default();
        (!start.is_empty() && chat.starts_with(start))
            || pieces.any(|piece| piece.chars().count() >= PIECE_MIN && piece.contains(char::is_alphanumeric) && chat.contains(piece))
    })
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
    /// A text that holds one of these names the file itself: an upload also
    /// goes by the name the person sees.
    forms: Vec<String>,
    /// Folders between the file and its root: naming one keeps it.
    folders: Vec<String>,
    /// Roots above it, and whether it lies right in them: a pattern there keeps
    /// it, and naming the folder keeps a short name right in it.
    roots: Vec<(String, bool)>,
    /// Instead of the roots, for a file in a folder of one chat: the folders that
    /// hold them all, and the chat's name there.
    holder: Option<(Vec<String>, String)>,
    short: bool,
}

fn wanted(path: &Path, roots: &[PathBuf], containers: &[PathBuf]) -> Wanted {
    let name: String = name_of(path).nfc().collect();
    let short = name.encode_utf16().count() < DISTINCTIVE_NAME;
    let (mut folders, mut above) = (Vec::new(), Vec::new());
    let container = containers.iter().find(|c| below(path, c));
    let relative = |dir: &Path, base: &Path| {
        dir.strip_prefix(base).map(|r| r.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/")).unwrap_or_default()
    };
    for root in roots.iter().filter(|r| container.is_none() && below(path, r)) {
        above.push((tail(root), path.parent() == Some(root.as_path())));
        let mut dir = path.parent();
        while let Some(found) = dir.filter(|d| below(d, root)) {
            folders.push(normalize(&format!("{}/{}", name_of(root), relative(found, root))));
            dir = found.parent();
        }
    }
    if let Some(container) = container {
        // Archiving moves a chat's folder from one container to another: a name it had there still counts.
        for dir in path.ancestors().skip(1).take_while(|d| below(d, container)) {
            let rest = normalize(&relative(dir, container));
            folders.extend(containers.iter().map(|c| format!("{}/{rest}", tail(c))));
        }
    }
    let mut forms = vec![if short { tail(path) } else { normalize(&name) }];
    if let Some(visible) = visible_name(&name) {
        let parent = path.parent().map(name_of).unwrap_or_default();
        let cited = if visible.encode_utf16().count() < DISTINCTIVE_NAME { format!("{parent}/{visible}") } else { visible.to_string() };
        forms.push(normalize(&cited));
    }
    let holder = container.map(|c| {
        let chat = path.strip_prefix(c).ok().and_then(|rest| rest.components().next());
        (containers.iter().map(|c| tail(c)).collect(), normalize(&chat.map(|c| c.as_os_str().to_string_lossy()).unwrap_or_default()))
    });
    Wanted { path: path.to_path_buf(), forms, folders, roots: above, holder, short }
}

/// An upload is stored behind the time it arrived: what follows it.
fn visible_name(name: &str) -> Option<&str> {
    let stamp = name.as_bytes().get(..14)?;
    (stamp[..13].iter().all(u8::is_ascii_digit) && stamp[13] == b'-').then(|| &name[14..])
}

/// The candidates nobody has named yet, and those somebody has.
pub struct Claims {
    left: Vec<Wanted>,
    owned: Vec<PathBuf>,
    pub shared: HashSet<PathBuf>,
}

impl Claims {
    /// `containers`: folders below a root that hold one folder per chat. Naming one,
    /// or a pattern that spans every chat's folder, says nothing about one chat's.
    pub fn new(candidates: &[PathBuf], roots: &[PathBuf], containers: &[PathBuf]) -> Self {
        Self { left: candidates.iter().map(|p| wanted(p, roots, containers)).collect(), owned: roots.to_vec(), shared: HashSet::new() }
    }

    /// Every candidate under the working folder `dir` stays. A folder that holds a
    /// whole owned root (the home, the disk) says nothing about the files in it.
    pub fn under(&mut self, dir: &str, home: &Path) {
        let value = dir.strip_prefix("~/").map_or_else(|| PathBuf::from(dir), |rest| home.join(rest));
        if !self.open() || !value.is_absolute() {
            return;
        }
        let plain = normalize(&lexical(&value).to_string_lossy());
        let folder = format!("{}/", plain.trim_end_matches('/'));
        let within = |path: &Path| normalize(&path.to_string_lossy()).starts_with(&folder);
        let (owned, shared) = (&self.owned, &mut self.shared);
        self.left.retain(|w| {
            let kept = within(&w.path) && !owned.iter().any(|root| below(&w.path, root) && within(root));
            if kept {
                shared.insert(w.path.clone());
            }
            !kept
        });
    }

    pub fn open(&self) -> bool {
        !self.left.is_empty()
    }

    /// Every candidate `text` names, itself or through its folder, stays.
    pub fn read(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        let all = readings(text);
        for (i, reading) in all.iter().enumerate() {
            let lines = i + 1 == all.len();
            let mut seen: HashMap<String, Citation> = HashMap::new();
            let shared = &mut self.shared;
            self.left.retain(|w| {
                let named = w.forms.iter().any(|form| reading.contains(form.as_str()))
                    || w.folders.iter().any(|f| {
                        let c = seen.entry(f.clone()).or_insert_with(|| citation_of(reading, f));
                        c.bare || !c.patterns.is_empty()
                    })
                    || w.roots.iter().any(|(key, direct)| {
                        let c = seen.entry(key.clone()).or_insert_with(|| citation_of(reading, key));
                        !c.patterns.is_empty() || (c.bare && w.short && *direct)
                    })
                    || w.holder.as_ref().is_some_and(|(keys, chat)| {
                        keys.iter().any(|key| {
                            let c = seen.entry(key.clone()).or_insert_with(|| citation_of(reading, key));
                            means_chat(c, reading, lines, chat)
                        })
                    });
                if named {
                    shared.insert(w.path.clone());
                }
                !named
            });
        }
    }
}
