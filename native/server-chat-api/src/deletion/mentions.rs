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

use super::files::lexical;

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

#[derive(Debug, Default)]
struct Citation {
    /// The folder itself.
    bare: bool,
    /// What each pattern right in it says before its first wildcard: `*` alone says "".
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
        let segment: String = rest.take(200).take_while(stop).collect();
        if segment.contains(['*', '{', '$', '[']) || (segment.contains('?') && !segment.contains('=')) {
            found.patterns.push(segment.split(['*', '{', '$', '[', '?']).next().unwrap_or_default().to_string());
        } else if matches!(segment.as_str(), "" | "." | "..") {
            found.bare = true;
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
    /// A text that holds one of these names the file itself: an upload also
    /// goes by the name the person sees.
    forms: Vec<String>,
    /// Folders between the file and its root: naming one keeps it.
    folders: Vec<String>,
    /// Roots above it, and whether it lies right in them: a pattern there keeps
    /// it, and naming the folder keeps a short name right in it.
    roots: Vec<(String, bool)>,
    /// Instead of the roots, for a file in a folder of one chat: the folder that
    /// holds them all, and the chat's name in it.
    holder: Option<(String, String)>,
    short: bool,
}

fn wanted(path: &Path, roots: &[PathBuf], containers: &[PathBuf]) -> Wanted {
    let name: String = name_of(path).nfc().collect();
    let short = name.encode_utf16().count() < DISTINCTIVE_NAME;
    let (mut folders, mut above) = (Vec::new(), Vec::new());
    let container = containers.iter().find(|c| below(path, c));
    for root in roots.iter().filter(|r| below(path, r)) {
        if container.is_none() {
            above.push((tail(root), path.parent() == Some(root.as_path())));
        }
        let mut dir = path.parent();
        while let Some(found) = dir.filter(|d| below(d, container.unwrap_or(root))) {
            let rest = found.strip_prefix(root).map(|r| r.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/"));
            folders.push(normalize(&format!("{}/{}", name_of(root), rest.unwrap_or_default())));
            dir = found.parent();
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
        (tail(c), normalize(&chat.map(|c| c.as_os_str().to_string_lossy()).unwrap_or_default()))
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
        for reading in readings(text) {
            let mut seen: HashMap<String, Citation> = HashMap::new();
            let shared = &mut self.shared;
            self.left.retain(|w| {
                let named = w.forms.iter().any(|form| reading.contains(form.as_str()))
                    || w.folders.iter().any(|f| {
                        let c = seen.entry(f.clone()).or_insert_with(|| citation_of(&reading, f));
                        c.bare || !c.patterns.is_empty()
                    })
                    || w.roots.iter().any(|(key, direct)| {
                        let c = seen.entry(key.clone()).or_insert_with(|| citation_of(&reading, key));
                        !c.patterns.is_empty() || (c.bare && w.short && *direct)
                    })
                    || w.holder.as_ref().is_some_and(|(key, chat)| {
                        let c = seen.entry(key.clone()).or_insert_with(|| citation_of(&reading, key));
                        c.patterns.iter().any(|start| !start.is_empty() && chat.starts_with(start.as_str()))
                    });
                if named {
                    shared.insert(w.path.clone());
                }
                !named
            });
        }
    }
}
