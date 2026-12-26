//! The path following the search and the folder guard share: the folder Topics
//! keeps for itself and Bun's glob syntax. A file of its own so that
//! `server-native-agent` compiles the folder guard without the search tools.

use std::path::{Component, Path, PathBuf};

/// The folder Topics keeps for itself (`topics-secret-path.ts`).
pub const TOPICS_FOLDER: &str = ".topics-secrets";
/// Links followed at most, as the kernel does (`MAXSYMLINKS`): past this a chain is a loop.
const MAX_LINKS: usize = 32;
const DATA_VOLUME: &str = "/System/Volumes/Data";

/// `path.resolve` on an absolute path: lexical, `..` folds, no trailing slash.
/// On Windows the drive stays and the separator is `/`, as every comparison here
/// splits on `/`: with `\\` joins and no drive, no protected area ever matched.
#[cfg(windows)]
pub fn lexical(p: &Path) -> PathBuf {
    let mut prefix = String::new();
    let mut parts: Vec<String> = Vec::new();
    for c in p.components() {
        match c {
            // `\\?\C:` (what canonicalize returns) and `C:` are the same drive.
            Component::Prefix(px) => {
                prefix = match px.kind() {
                    std::path::Prefix::Disk(d) | std::path::Prefix::VerbatimDisk(d) => format!("{}:", (d as char).to_ascii_uppercase()),
                    _ => px.as_os_str().to_string_lossy().into_owned(),
                }
            }
            Component::ParentDir => {
                parts.pop();
            }
            Component::Normal(n) => parts.push(n.to_string_lossy().into_owned()),
            _ => {}
        }
    }
    PathBuf::from(format!("{prefix}/{}", parts.join("/")))
}

#[cfg(not(windows))]
pub fn lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::from("/");
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(n) => out.push(n),
            _ => {}
        }
    }
    out
}

pub fn text(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

pub enum Followed {
    Path(PathBuf),
    Refused,
    Missing,
    Unreadable,
}

fn without_data_volume(p: &str) -> Option<&str> {
    if cfg!(target_os = "macos") {
        p.strip_prefix(DATA_VOLUME).filter(|rest| rest.starts_with('/'))
    } else {
        None
    }
}

/// The root `p` starts from: `/`, or its drive on Windows (`C:\\`).
fn root_of(p: &Path) -> PathBuf {
    let spelled = text(&lexical(p));
    PathBuf::from(format!("{}{}", spelled.split('/').next().unwrap_or(""), std::path::MAIN_SEPARATOR))
}

/// `p` with every link resolved by `lstat` + `readlink`, refused as soon as a prefix is one `stop` names.
pub fn follow_links(p: &Path, stop: &dyn Fn(&Path) -> bool) -> Followed {
    // Not folded first when it is whole already: a `..` after a link is the kernel's to take.
    let abs = if p.is_absolute() { p.to_path_buf() } else { lexical(p) };
    let mut cur = root_of(&abs);
    let mut rest: std::collections::VecDeque<String> = abs.components().filter_map(|c| match c {
        Component::Normal(n) => Some(n.to_string_lossy().into_owned()),
        Component::ParentDir => Some("..".to_string()),
        _ => None,
    }).collect();
    let mut hops = 0;
    while let Some(part) = rest.pop_front() {
        if part == "." {
            continue;
        }
        // `cur` holds no links any more, so its parent is the real one.
        if part == ".." {
            cur.pop();
            continue;
        }
        let next = cur.join(&part);
        let next_text = text(&next);
        if stop(&next) || without_data_volume(&next_text).is_some_and(|alias| stop(Path::new(alias))) {
            return Followed::Refused;
        }
        let link = match std::fs::symlink_metadata(&next) {
            Ok(m) => m.file_type().is_symlink(),
            Err(e) => return if e.kind() == std::io::ErrorKind::NotFound { Followed::Missing } else { Followed::Unreadable },
        };
        if !link {
            cur = next;
            continue;
        }
        hops += 1;
        if hops > MAX_LINKS {
            return Followed::Unreadable;
        }
        let Ok(target) = std::fs::read_link(&next) else { return Followed::Unreadable };
        let target = text(&target);
        if target.is_empty() {
            return Followed::Missing;
        }
        // A relative target continues from the folder that holds the link; its components are walked, never collapsed.
        let target = Path::new(&target);
        if target.has_root() {
            cur = root_of(if target.is_absolute() { target } else { &cur });
        }
        let segments = target.components().filter_map(|c| match c {
            Component::Normal(n) => Some(n.to_string_lossy().into_owned()),
            Component::ParentDir => Some("..".to_string()),
            _ => None,
        });
        for (i, seg) in segments.enumerate() {
            rest.insert(i, seg);
        }
    }
    Followed::Path(cur)
}

/// Is this path, as it is written, in the folder Topics keeps for itself (`isTopicsSecretPath`)? In any case, on every system.
pub fn names_topics_folder(p: &Path) -> bool {
    text(p).split(['/', '\\']).any(|part| part.to_uppercase().to_lowercase() == TOPICS_FOLDER)
}

/// Does this path, with its links and its `..` followed, go through that folder (`reachesTopicsFolder`)?
pub fn reaches_topics_folder(p: &Path) -> bool {
    let there = |prefix: &Path| names_topics_folder(prefix) && !matches!(std::fs::symlink_metadata(prefix), Err(e) if e.kind() == std::io::ErrorKind::NotFound);
    matches!(follow_links(p, &there), Followed::Refused)
}

// ---------------------------------------------------------------- glob syntax

/// A pattern of Bun's glob syntax, compiled once: `**` as a whole segment
/// crosses folders, `*` and `?` stay inside one, `[...]` (negated by `!` or
/// `^`), `{a,b}` nested, `\` escapes. An unclosed `[` or `{` matches nothing,
/// as in Bun. Dotfiles are matched like any other name.
pub struct Glob(Option<regex::Regex>);

impl Glob {
    pub fn new(pattern: &str) -> Self {
        Glob(translate(pattern).and_then(|re| regex::Regex::new(&format!("^(?s:{re})$")).ok()))
    }

    pub fn is_match(&self, s: &str) -> bool {
        self.0.as_ref().is_some_and(|re| re.is_match(s))
    }
}

fn translate(pattern: &str) -> Option<String> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut out = String::new();
    let mut depth = 0usize;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match c {
            '\\' => {
                i += 1;
                let lit = chars.get(i).copied().unwrap_or('\\');
                out.push_str(&regex::escape(&lit.to_string()));
            }
            '*' => {
                let mut j = i;
                while j < chars.len() && chars[j] == '*' {
                    j += 1;
                }
                let starts_segment = i == 0 || matches!(chars[i - 1], '/' | '{' | ',');
                let ends_segment = j == chars.len() || matches!(chars[j], '/' | '}' | ',');
                if j - i >= 2 && starts_segment && ends_segment {
                    if j < chars.len() && chars[j] == '/' {
                        out.push_str("(?:.*/)?");
                        j += 1;
                    } else {
                        out.push_str(".*");
                    }
                } else {
                    out.push_str("[^/]*");
                }
                i = j;
                continue;
            }
            '?' => out.push_str("[^/]"),
            '[' => {
                let mut j = i + 1;
                let negated = j < chars.len() && (chars[j] == '!' || chars[j] == '^');
                if negated {
                    j += 1;
                }
                let first = j;
                // A `]` right after the opening is a member, not the end.
                while j < chars.len() && (chars[j] != ']' || j == first) {
                    j += 1;
                }
                if j >= chars.len() {
                    return None;
                }
                let mut class = String::from(if negated { "[^/" } else { "[" });
                for &m in &chars[first..j] {
                    if m == '-' {
                        class.push('-');
                    } else {
                        class.push_str(&regex::escape(&m.to_string()));
                    }
                }
                class.push(']');
                out.push_str(&class);
                i = j;
            }
            '{' => {
                depth += 1;
                out.push_str("(?:");
            }
            ',' if depth > 0 => out.push('|'),
            '}' if depth > 0 => {
                depth -= 1;
                out.push(')');
            }
            other => out.push_str(&regex::escape(&other.to_string())),
        }
        i += 1;
    }
    (depth == 0).then_some(out)
}
