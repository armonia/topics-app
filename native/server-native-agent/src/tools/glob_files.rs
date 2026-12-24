//! `glob-files.ts`: files under a root whose relative path matches a pattern,
//! walked in process. No shell: `glob` is allowed even in «ask» mode.

use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};

use regex::Regex;
use serde::Serialize;
use topics_server_core::paths;

use super::deps::{Guards, SearchRoot};
use super::js;
use crate::api::AbortSignal;

/// Version control plus `HEAVY_DIRS` of `file-tree.ts`: a wildcard does not enter them.
const SKIPPED_DIRS: &[&str] = &[
    ".git", "node_modules", ".next", "dist", "build", "__pycache__", ".cache", ".turbo", ".vercel", ".output", "coverage", ".nyc_output",
    ".parcel-cache", "target",
];

#[derive(Default)]
pub struct GlobOptions {
    /// The perimeter: the session's workspace. Defaults to the root.
    pub within: Option<PathBuf>,
    pub max_results: Option<usize>,
    pub max_entries: Option<usize>,
    pub signal: Option<AbortSignal>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GlobFound {
    pub files: Vec<String>,
    pub truncated: bool,
    pub skipped: Vec<String>,
}

/// A pattern of Bun's glob syntax: a `**` segment crosses folders, `*` and `?`
/// stay inside one, `[...]` (negated by `!` or `^`), `{a,b}` nested, `\`
/// escapes, leading `!`s negate. An unclosed `[` or `{` matches nothing.
pub struct Glob {
    pattern: Option<Regex>,
    negated: bool,
}

impl Glob {
    pub fn new(pattern: &str) -> Self {
        let rest = pattern.trim_start_matches('!');
        Glob {
            pattern: translate(rest).and_then(|re| Regex::new(&format!("^(?s:{re})$")).ok()),
            negated: (pattern.len() - rest.len()) % 2 == 1,
        }
    }

    pub fn is_match(&self, s: &str) -> bool {
        self.pattern.as_ref().is_some_and(|re| re.is_match(s) != self.negated)
    }
}

fn translate(pattern: &str) -> Option<String> {
    let chars: Vec<char> = pattern.chars().collect();
    let at = |i: usize| chars.get(i).copied();
    let literal = |c: char| regex::escape(&c.to_string());
    let mut out = String::new();
    let mut depth = 0usize;
    let mut i = 0;
    while let Some(c) = at(i) {
        match c {
            '\\' => {
                i += 1;
                out.push_str(&literal(at(i).unwrap_or('\\')));
            }
            '*' => {
                let mut j = i;
                while at(j) == Some('*') {
                    j += 1;
                }
                let starts_segment = i == 0 || matches!(at(i - 1), Some('/' | '{' | ','));
                let ends_segment = matches!(at(j), None | Some('/' | '}' | ','));
                if j - i >= 2 && starts_segment && ends_segment {
                    if at(j) == Some('/') {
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
                let negated = matches!(at(j), Some('!' | '^'));
                if negated {
                    j += 1;
                }
                let first = j;
                // A `]` right after the opening is a member, not the end.
                while at(j).is_some_and(|m| m != ']' || j == first) {
                    j += 1;
                }
                at(j)?;
                out.push_str(if negated { "[^/" } else { "[" });
                for &member in chars.get(first..j).unwrap_or_default() {
                    if member == '-' {
                        out.push('-');
                    } else {
                        out.push_str(&literal(member));
                    }
                }
                out.push(']');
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
            other => out.push_str(&literal(other)),
        }
        i += 1;
    }
    (depth == 0).then_some(out)
}

fn has_glob_chars(s: &str) -> bool {
    s.contains(['*', '?', '[', ']', '{', '}'])
}

struct Walk<'a> {
    home: Option<PathBuf>,
    base: &'a Path,
    whole: Glob,
    matchers: Vec<Glob>,
    head: usize,
    last_level: usize,
    recursive: bool,
    dirs_only: bool,
    named: HashSet<String>,
    files: Vec<String>,
    skipped: BTreeSet<String>,
    entries: usize,
    max_entries: usize,
    max_results: usize,
    truncated: bool,
    signal: Option<&'a AbortSignal>,
}

impl Walk<'_> {
    fn aborted(&self) -> bool {
        self.signal.is_some_and(AbortSignal::aborted)
    }

    fn walk(&mut self, dir: &Path, rel: &str, level: usize) {
        if self.truncated || self.aborted() {
            return;
        }
        let Ok(read) = std::fs::read_dir(dir) else { return };
        let mut list: Vec<(String, std::fs::FileType)> = read
            .filter_map(Result::ok)
            .filter_map(|e| Some((e.file_name().to_string_lossy().into_owned(), e.file_type().ok()?)))
            .collect();
        list.sort_by(|a, b| js::order(&a.0, &b.0));
        for (name, kind) in list {
            self.entries += 1;
            if self.entries > self.max_entries || self.files.len() >= self.max_results {
                self.truncated = true;
                return;
            }
            let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if kind.is_dir() {
                if self.dirs_only && self.whole.is_match(&path) {
                    self.files.push(format!("{path}/"));
                }
                // Without `**` each level has its own segment.
                let fits = || self.matchers.get(self.head + level).is_some_and(|m| m.is_match(&name));
                if !self.recursive && (level >= self.last_level || !fits()) {
                    continue;
                }
                if SKIPPED_DIRS.contains(&name.as_str()) && !self.named.contains(&name) {
                    self.skipped.insert(name);
                    continue;
                }
                let full = dir.join(&name);
                // Other apps' data is never walked into.
                if topics_native::is_protected(&full, self.base, self.home.as_deref()) {
                    continue;
                }
                self.walk(&full, &path, level + 1);
                if self.truncated {
                    return;
                }
            } else if !self.dirs_only && (kind.is_file() || kind.is_symlink()) && self.whole.is_match(&path) {
                self.files.push(path);
            }
        }
    }
}

/// `globFiles`: `Err` is the refusal's reason.
pub fn glob_files(guards: &dyn Guards, root: &Path, pattern: &str, options: &GlobOptions) -> Result<GlobFound, String> {
    // `\` is a separator only on Windows; elsewhere it escapes.
    let normalized = if cfg!(windows) { pattern.replace('\\', "/") } else { pattern.to_string() };
    let text = js::trim(&normalized);
    if text.is_empty() {
        return Err("empty pattern".into());
    }
    if Path::new(text).is_absolute() || text.starts_with('/') || text.starts_with('~') {
        return Err(format!("the pattern is relative to the search root, pass the folder as `path`: {pattern}"));
    }
    let segs: Vec<&str> = text.split('/').filter(|s| !s.is_empty() && *s != ".").collect();
    if segs.contains(&"..") {
        return Err(format!("`..` leaves the search root: {pattern}"));
    }
    if segs.is_empty() {
        return Err("empty pattern".into());
    }
    // The literal head is a path, not a search: the walk starts there.
    let head = segs.iter().take(segs.len() - 1).take_while(|s| !has_glob_chars(s)).count();
    let named = segs
        .iter()
        .flat_map(|s| s.split(['{', '}', ',']))
        .filter(|w| !w.is_empty() && !has_glob_chars(w))
        .map(str::to_string)
        .collect();
    // A brace group with a `/` inside has no per-level segments: walked like `**`.
    let braces = segs.iter().any(|s| s.matches('{').count() != s.matches('}').count());
    let recursive = braces || segs.iter().skip(head).any(|s| *s == "**");
    let start: Vec<&str> = segs.iter().take(head).copied().collect();
    let start_dir = paths::resolve(start.iter().fold(root.to_path_buf(), |dir, s| dir.join(s)));
    let within = options.within.as_deref().unwrap_or(root);
    let (base, home) = match guards.resolve_search_root(within, &start_dir) {
        SearchRoot::Ok { root, home } => (root, home),
        // A literal head that does not exist is a search with no matches.
        SearchRoot::Refused { missing: true, .. } => return Ok(GlobFound { files: Vec::new(), truncated: false, skipped: Vec::new() }),
        SearchRoot::Refused { reason, .. } => return Err(reason),
    };
    let mut walk = Walk {
        home: (!home.is_empty()).then(|| PathBuf::from(home)),
        base: &base,
        whole: Glob::new(&segs.join("/")),
        matchers: if recursive { Vec::new() } else { segs.iter().map(|s| Glob::new(s)).collect() },
        head,
        last_level: segs.len() - head - 1,
        recursive,
        dirs_only: text.ends_with('/'),
        named,
        files: Vec::new(),
        skipped: BTreeSet::new(),
        entries: 0,
        max_entries: options.max_entries.unwrap_or(200_000),
        max_results: options.max_results.unwrap_or(1000),
        truncated: false,
        signal: options.signal.as_ref(),
    };
    walk.walk(&base, &start.join("/"), 0);
    if walk.aborted() {
        return Err("search cancelled".into());
    }
    let mut skipped: Vec<String> = walk.skipped.into_iter().collect();
    skipped.sort_by(|a, b| js::order(a, b));
    Ok(GlobFound { files: walk.files, truncated: walk.truncated, skipped })
}

/// `globAnswer`: one path per line, and where the walk did not go.
pub fn glob_answer(found: &GlobFound) -> String {
    let mut lines = vec![if found.files.is_empty() { "nessun file".to_string() } else { found.files.join("\n") }]; // allow-italian: text the model reads
    if found.truncated {
        lines.push("(walk stopped early: narrow the pattern or pass a deeper `path`)".into());
    }
    if found.files.is_empty() && !found.skipped.is_empty() {
        lines.push(format!("(not entered: {}; name one in the pattern to search it)", found.skipped.join(", ")));
    }
    lines.join("\n")
}
