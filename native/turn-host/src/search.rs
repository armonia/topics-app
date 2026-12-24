//! The search tools of the native runtime, `grep` and `glob`. Port of their
//! arms in `executeTool` (`tools.ts`) and of the guards they stand behind:
//! `search-root.ts` (the root with its links followed, checked one component
//! at a time before it is touched), `protected-app-data.ts` (other apps' data
//! is never walked into nor grepped) and `glob-files.ts` (an in-process walk
//! with Bun's glob syntax, no shell). Messages and limits are those of `tools.ts`.
//!
//! A name is folded as `protected-app-data.ts` folds it: NFKC, then upper, then lower.

use serde_json::Value;
use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};
use tokio::sync::watch;

const MAX_OUTPUT_CHARS: usize = 30_000;
const GREP_TIMEOUT_MS: u64 = 30_000;
const GLOB_MAX_RESULTS: usize = 1000;
const GLOB_MAX_ENTRIES: usize = 200_000;
/// Links followed at most, as the kernel does (`MAXSYMLINKS`): past this a chain is a loop.
const MAX_LINKS: usize = 32;
const DATA_VOLUME: &str = "/System/Volumes/Data";

/// Folders under `~/Library` that hold another app's private data.
const PROTECTED_LIBRARY_DIRS: &[&str] = &["Containers", "Group Containers", "Mail", "Messages", "Safari", "Calendars"];
/// Media library packages: protected wherever they sit.
const MEDIA_LIBRARY_SUFFIXES: &[&str] = &[".photoslibrary", ".photolibrary", ".migratedphotolibrary", ".aplibrary", ".musiclibrary", ".tvlibrary"];
/// The folder Topics keeps for itself (`topics-secret-path.ts`).
pub const TOPICS_FOLDER: &str = ".topics-secrets";
/// Protected by their whole name, wherever they sit.
const PROTECTED_NAMES: &[&str] = &["Photo Booth Library", TOPICS_FOLDER];
/// Folders a wildcard does not enter: version control plus `HEAVY_DIRS` of `file-tree.ts`.
const SKIPPED_DIRS: &[&str] = &[
    ".git", "node_modules", ".next", "dist", "build", "__pycache__", ".cache", ".turbo", ".vercel", ".output", "coverage", ".nyc_output", ".parcel-cache", "target",
];

const FOLD_CASE: bool = cfg!(target_os = "macos") || cfg!(target_os = "windows");

// ---------------------------------------------------------------- paths

/// `path.resolve` on an absolute path: lexical, `..` folds, no trailing slash.
/// On Windows the drive stays and the separator is `/`, as every comparison here
/// splits on `/`: with `\\` joins and no drive, no protected area ever matched.
#[cfg(windows)]
fn lexical(p: &Path) -> PathBuf {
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
fn lexical(p: &Path) -> PathBuf {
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

fn text(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// A name as the file system compares it (see the module note on NFKC).
fn fold(s: &str) -> String {
    if FOLD_CASE {
        unicode_normalization::UnicodeNormalization::nfkc(s).collect::<String>().to_uppercase().to_lowercase()
    } else {
        s.to_string()
    }
}

fn key(p: &Path) -> String {
    fold(&text(&lexical(p)))
}

/// `isInsideDir` on two resolved spellings.
fn inside(child: &str, dir: &str) -> bool {
    child == dir || dir == "/" || child.strip_prefix(dir).is_some_and(|rest| rest.starts_with('/'))
}

fn is_protected_name(name: &str) -> bool {
    let n = fold(name);
    MEDIA_LIBRARY_SUFFIXES.iter().any(|s| n.ends_with(s)) || PROTECTED_NAMES.iter().any(|m| fold(m) == n)
}

/// Every protected area `abs` lies in, as its case-folded root (`areasOf`).
fn areas_of(abs: &Path, home: &str, whole_library: bool) -> Vec<String> {
    let p = key(abs);
    let mut out = Vec::new();
    if !home.is_empty() {
        let lib = key(&Path::new(home).join("Library"));
        if inside(&p, &lib) {
            if whole_library {
                out.push(lib);
            }
            for d in PROTECTED_LIBRARY_DIRS {
                let area = key(&Path::new(home).join("Library").join(d));
                if inside(&p, &area) {
                    out.push(area);
                }
            }
        }
    }
    let resolved = text(&lexical(abs));
    let parts: Vec<&str> = resolved.split('/').collect();
    for i in 1..=parts.len() {
        if is_protected_name(parts[i - 1]) {
            let joined = parts[..i].join("/");
            out.push(fold(if joined.is_empty() { "/" } else { &joined }));
        }
    }
    out
}

/// May a walk rooted at `root` enter `dir`? `true` = it must not.
fn is_protected_from_walk(dir: &Path, root: &Path, home: &str) -> bool {
    let root_areas: BTreeSet<String> = areas_of(root, home, true).into_iter().collect();
    areas_of(dir, home, true).iter().any(|a| !root_areas.contains(a))
}

/// May a search start at `root`, for an agent whose workspace is `workspace`? `true` = it must not.
fn is_protected_root(root: &Path, workspace: &Path, home: &str) -> bool {
    let own: BTreeSet<String> = areas_of(workspace, home, false).into_iter().collect();
    areas_of(root, home, false).iter().any(|a| !own.contains(a))
}

/// `*.photoslibrary` as a glob that matches it in any case: `*.[pP][hH]...`.
fn caseless(pattern: &str) -> String {
    pattern.chars().map(|c| if c.is_ascii_alphabetic() { format!("[{}{}]", c.to_ascii_lowercase(), c.to_ascii_uppercase()) } else { c.to_string() }).collect()
}

/// Directory names a `grep -r` rooted at `root` gets as `--exclude-dir` (`protectedDirExcludes`).
fn protected_dir_excludes(root: &Path, home: &str) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    if !home.is_empty() {
        let lib = key(&Path::new(home).join("Library"));
        let r = key(root);
        if r == lib {
            names.extend(PROTECTED_LIBRARY_DIRS.iter().map(|s| s.to_string()));
        } else if inside(&lib, &r) {
            names.push("Library".into());
        }
    }
    let mut media: Vec<String> = MEDIA_LIBRARY_SUFFIXES.iter().map(|s| format!("*{s}")).collect();
    media.extend(PROTECTED_NAMES.iter().map(|s| s.to_string()));
    names.extend(media.iter().cloned());
    let own = lexical(root).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    names
        .into_iter()
        .filter(|n| if n.starts_with('*') { !is_protected_name(&own) } else { fold(n) != fold(&own) })
        .map(|n| if FOLD_CASE && media.contains(&n) { caseless(&n) } else { n })
        .collect()
}

// ---------------------------------------------------------------- search root

pub enum SearchRoot {
    Ok { root: PathBuf, home: String },
    Refused { reason: String, missing: bool },
}

enum Followed {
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
fn follow_links(p: &Path, stop: &dyn Fn(&Path) -> bool) -> Followed {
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

/// Our own folders (workspace, HOME): real path when there is one.
fn real_or_self(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| lexical(p))
}

/// How a link-free path is compared with the workspace's real one. On Windows
/// the real path comes back as `\\?\C:\...`, with the long names and the case
/// of the disk: both sides go through it, or the workspace is outside itself.
fn comparable(p: &Path) -> String {
    if cfg!(windows) {
        return key(&real_or_self(p));
    }
    text(&lexical(p))
}

/// `resolveSearchRoot`: where a native search may start.
pub fn resolve_search_root(workspace: &Path, root: &Path, home: &Path) -> SearchRoot {
    let ws = real_or_self(workspace);
    let home = if text(home).is_empty() { String::new() } else { text(&real_or_self(home)) };
    let shown = text(root);
    match follow_links(root, &|prefix: &Path| is_protected_root(prefix, &ws, &home)) {
        Followed::Refused => SearchRoot::Refused { reason: format!("another app's private data, not searched: {shown}"), missing: false },
        Followed::Missing => SearchRoot::Refused { reason: format!("no such folder: {shown}"), missing: true },
        Followed::Unreadable => SearchRoot::Refused { reason: format!("cannot read: {shown}"), missing: false },
        Followed::Path(p) if !inside(&comparable(&p), &comparable(&ws)) => {
            SearchRoot::Refused { reason: format!("outside the workspace once its links are followed: {shown}"), missing: false }
        }
        Followed::Path(p) => SearchRoot::Ok { root: p, home },
    }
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

fn has_glob_chars(s: &str) -> bool {
    s.contains(['*', '?', '[', ']', '{', '}'])
}

// ---------------------------------------------------------------- glob walk

pub struct GlobFound {
    pub files: Vec<String>,
    pub truncated: bool,
    pub skipped: Vec<String>,
}

/// JavaScript's string order (UTF-16 units), which is how the Bun walk sorts a folder.
fn js_order(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

struct Walk<'a> {
    home: &'a str,
    base: &'a Path,
    whole: Glob,
    seg_matchers: Vec<Glob>,
    head: usize,
    last_level: usize,
    recursive: bool,
    dirs_only: bool,
    named: BTreeSet<String>,
    files: Vec<String>,
    skipped: BTreeSet<String>,
    entries: usize,
    truncated: bool,
    secrets: Vec<crate::folder_places::Item>,
    abort: &'a watch::Receiver<Option<String>>,
}

impl Walk<'_> {
    fn walk(&mut self, dir: &Path, rel: &str, level: usize) {
        if self.truncated || self.abort.borrow().is_some() {
            return;
        }
        let Ok(read) = std::fs::read_dir(dir) else { return };
        let mut list: Vec<(String, std::fs::FileType)> = read.filter_map(|e| e.ok()).filter_map(|e| Some((e.file_name().to_string_lossy().into_owned(), e.file_type().ok()?))).collect();
        list.sort_by(|a, b| js_order(&a.0, &b.0));
        for (name, kind) in list {
            self.entries += 1;
            if self.entries > GLOB_MAX_ENTRIES || self.files.len() >= GLOB_MAX_RESULTS {
                self.truncated = true;
                return;
            }
            let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if crate::folder_places::is_protected_path(&dir.join(&name).to_string_lossy(), &self.secrets) {
                continue;
            }
            if kind.is_dir() {
                if self.dirs_only && self.whole.is_match(&path) {
                    self.files.push(format!("{path}/"));
                }
                // Without `**` each level has its own segment: a folder past the last one, or one that does not match its own, cannot hold a match.
                if !self.recursive && (level >= self.last_level || !self.seg_matchers[self.head + level].is_match(&name)) {
                    continue;
                }
                if SKIPPED_DIRS.contains(&name.as_str()) && !self.named.contains(&name) {
                    self.skipped.insert(name);
                    continue;
                }
                let full = dir.join(&name);
                if is_protected_from_walk(&full, self.base, self.home) {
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

/// `globFiles`: files under `root` whose `/`-separated relative path matches `pattern`.
pub fn glob_files(root: &Path, pattern: &str, within: &Path, home: &Path, abort: &watch::Receiver<Option<String>>) -> Result<GlobFound, String> {
    let text_pattern = pattern.trim();
    if text_pattern.is_empty() {
        return Err("empty pattern".into());
    }
    if text_pattern.starts_with('/') || text_pattern.starts_with('~') {
        return Err(format!("the pattern is relative to the search root, pass the folder as `path`: {pattern}"));
    }
    let segs: Vec<&str> = text_pattern.split('/').filter(|s| !s.is_empty() && *s != ".").collect();
    if segs.contains(&"..") {
        return Err(format!("`..` leaves the search root: {pattern}"));
    }
    if segs.is_empty() {
        return Err("empty pattern".into());
    }
    let dirs_only = text_pattern.ends_with('/');
    let mut head = 0;
    while head < segs.len() - 1 && !has_glob_chars(segs[head]) {
        head += 1;
    }
    // Every literal word, brace alternatives included: `{build,lib}/*` names both.
    let named: BTreeSet<String> = segs.iter().flat_map(|s| s.replace(['{', '}'], ",").split(',').map(str::to_string).collect::<Vec<_>>()).filter(|w| !w.is_empty() && !has_glob_chars(w)).collect();
    // A brace group with a `/` inside has no per-level segments: walked like `**`.
    let braces = segs.iter().any(|s| s.matches('{').count() != s.matches('}').count());
    let recursive = braces || segs[head..].contains(&"**");
    let last_level = segs.len() - head - 1;
    let seg_matchers = if recursive { Vec::new() } else { segs.iter().map(|s| Glob::new(s)).collect() };
    let whole = Glob::new(&segs.join("/"));

    let start = &segs[..head];
    let mut start_dir = root.to_path_buf();
    for s in start {
        start_dir.push(s);
    }
    let (base, home) = match resolve_search_root(within, &start_dir, home) {
        SearchRoot::Ok { root, home } => (root, home),
        // A literal head that does not exist is a search with no matches, not an error.
        SearchRoot::Refused { missing: true, .. } => return Ok(GlobFound { files: Vec::new(), truncated: false, skipped: Vec::new() }),
        SearchRoot::Refused { reason, .. } => return Err(reason),
    };
    let mut w = Walk {
        secrets: crate::folder_places::protected_items(),
        home: &home,
        base: &base,
        whole,
        seg_matchers,
        head,
        last_level,
        recursive,
        dirs_only,
        named,
        files: Vec::new(),
        skipped: BTreeSet::new(),
        entries: 0,
        truncated: false,
        abort,
    };
    w.walk(&base, &start.join("/"), 0);
    if abort.borrow().is_some() {
        return Err("search cancelled".into());
    }
    let mut skipped: Vec<String> = w.skipped.into_iter().collect();
    skipped.sort_by(|a, b| js_order(a, b));
    Ok(GlobFound { files: w.files, truncated: w.truncated, skipped })
}

/// `globAnswer`: one path per line, and the notes on where the walk did not go.
pub fn glob_answer(found: &GlobFound) -> String {
    let mut lines = vec![if found.files.is_empty() { "nessun file".to_string() } else { found.files.join("\n") }];
    if found.truncated {
        lines.push("(walk stopped early: narrow the pattern or pass a deeper `path`)".into());
    }
    if found.files.is_empty() && !found.skipped.is_empty() {
        lines.push(format!("(not entered: {}; name one in the pattern to search it)", found.skipped.join(", ")));
    }
    lines.join("\n")
}

// ---------------------------------------------------------------- the tools

pub struct Out {
    pub content: String,
    pub is_error: bool,
}

fn err(content: String) -> Out {
    Out { content, is_error: true }
}

/// JavaScript truthiness of an optional argument: absent, empty, `0` or `false` mean "not given".
fn given(v: &Value) -> Option<String> {
    match v {
        Value::Null | Value::Bool(false) => None,
        Value::String(s) if s.is_empty() => None,
        Value::Number(n) if n.as_f64() == Some(0.0) => None,
        Value::String(s) => Some(s.clone()),
        other => Some(other.to_string()),
    }
}

fn arg_text(v: &Value) -> String {
    match v {
        Value::Null => "undefined".into(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// The folder a search names: the workspace when none, else inside it (`safePath`).
fn named_root(input: &Value, workspace: &Path) -> Result<PathBuf, String> {
    match given(&input["path"]) {
        Some(p) => crate::tools::resolve_in_workspace(workspace, &p),
        None => Ok(crate::tools::normalized(workspace)),
    }
}

/// The `glob` tool. Synchronous: the caller runs it off the reactor.
pub fn glob(input: &Value, workspace: &Path, home: &Path, abort: &watch::Receiver<Option<String>>) -> Out {
    let root = match named_root(input, workspace) {
        Ok(r) => r,
        Err(e) => return err(e),
    };
    let pattern = match &input["pattern"] {
        Value::Null => String::new(),
        other => arg_text(other),
    };
    match glob_files(&root, &pattern, workspace, home, abort) {
        Ok(found) => Out { content: crate::bash::truncate(&glob_answer(&found), MAX_OUTPUT_CHARS), is_error: false },
        Err(reason) => err(reason),
    }
}

/// The `grep` tool: the system grep (`platform::grep_program`) `-rn` from the checked root, with other apps' data excluded.
pub async fn grep(input: &Value, workspace: &Path, home: &Path, abort: watch::Receiver<Option<String>>) -> Out {
    let named = match named_root(input, workspace) {
        Ok(r) => r,
        Err(e) => return err(e),
    };
    let (root, search_home) = match resolve_search_root(workspace, &named, home) {
        SearchRoot::Ok { root, home } => (root, home),
        SearchRoot::Refused { reason, .. } => return err(reason),
    };
    let mut args: Vec<String> = vec![crate::platform::grep_program().to_string_lossy().into_owned(), "-rn".into(), "--color=never".into()];
    if let Some(g) = given(&input["glob"]) {
        args.push(format!("--include={g}"));
    }
    for ex in protected_dir_excludes(&root, &search_home) {
        args.push(format!("--exclude-dir={ex}"));
    }
    // By name, which is all grep takes: a namesake elsewhere in the same search is left out too.
    for rel in crate::folder_places::protected_below(&root.to_string_lossy(), &crate::folder_places::protected_items()) {
        if let Some(name) = rel.last() {
            args.push(format!("--exclude-dir={name}"));
            args.push(format!("--exclude={name}"));
        }
    }
    // `-e`: a leading `-` is a pattern, not an option.
    args.extend(["-e".into(), arg_text(&input["pattern"]), text(&root)]);
    let cwd = crate::tools::normalized(workspace);
    let job = crate::bash::Job {
        argv: crate::bash::priority_argv(args),
        cwd: &cwd,
        timeout: GREP_TIMEOUT_MS,
        env: crate::bash::agent_env(None, home),
        announce: None,
        line: None,
        live: None,
        kill_note: None,
    };
    // No freeze or thaw reaches a command nobody announced.
    let (_ctl_tx, ctl_rx) = tokio::sync::mpsc::unbounded_channel();
    let ran = crate::bash::run_command(job, abort, ctl_rx, &mut |_: Value| {}).await;
    let out = ran.out.trim();
    // grep exits 1 when nothing matches: an answer, not an error.
    if out.is_empty() {
        return Out { content: "nessuna corrispondenza".into(), is_error: false };
    }
    Out { content: crate::bash::truncate(out, MAX_OUTPUT_CHARS), is_error: false }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(p: &str, s: &str) -> bool {
        Glob::new(p).is_match(s)
    }

    #[test]
    fn a_search_may_start_at_the_workspace_and_under_it_but_not_beside_it() {
        let base = std::env::temp_dir().join(format!("turn-host-search-root-{}", std::process::id()));
        let ws = base.join("Work");
        std::fs::create_dir_all(ws.join("sub")).unwrap();
        std::fs::create_dir_all(base.join("other")).unwrap();
        let may = |root: &Path| matches!(resolve_search_root(&ws, root, &base.join("home")), SearchRoot::Ok { .. });
        // The temp folder can be spelled through a link (macOS): the walk follows it.
        assert!(may(&ws));
        assert!(may(&ws.join("sub")));
        assert!(!may(&base.join("other")));
        #[cfg(windows)]
        assert!(may(Path::new(&text(&ws).to_uppercase().replace('\\', "/"))));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn the_glob_syntax_answers_like_bun() {
        // Each pair was read from `new Bun.Glob(p).match(s)`.
        let cases: &[(&str, &str, bool)] = &[
            ("*", ".git", true), ("*", "a/b", false), ("**", "a/b", true), ("**", "", true), ("src/**", "src", false), ("src/**", "src/a/b", true),
            ("**/*.ts", "a.ts", true), ("**/*.ts", "x/y/a.ts", true), ("a/**/b", "a/b", true), ("a/**/b", "a/x/y/b", true), ("*.{ts,js}", "a.js", true),
            ("{src/a,lib}/*.ts", "src/a/x.ts", true), ("[abc].ts", "b.ts", true), ("[!abc].ts", "d.ts", true), ("[^abc].ts", "a.ts", false), ("?.ts", "ab.ts", false),
            ("a\\*b", "a*b", true), ("a\\*b", "axb", false), ("**.ts", "a/b.ts", false), ("a**", "abc/d", false), ("[a-c]x", "bx", true), ("*.TS", "a.ts", false),
            ("{a,{b,c}}", "c", true), ("a/*", "a/.hidden", true), ("**/x", ".a/x", true), ("[]]", "]", true), ("a[", "a[", false), ("{a,b", "{a,b", false), ("*", "a/", false),
        ];
        for (p, s, want) in cases {
            assert_eq!(m(p, s), *want, "{p} against {s}");
        }
    }

    #[test]
    fn other_apps_data_is_an_area_and_the_library_only_from_above() {
        let home = "/home/x";
        assert!(is_protected_root(Path::new("/home/x/Library/Containers/com.app"), Path::new("/home/x/p"), home));
        assert!(!is_protected_root(Path::new("/home/x/Library/Logs"), Path::new("/home/x/p"), home));
        assert!(is_protected_from_walk(Path::new("/home/x/Library"), Path::new("/home/x"), home));
        assert!(!is_protected_from_walk(Path::new("/home/x/Library/Logs/a"), Path::new("/home/x/Library/Logs"), home));
        assert!(is_protected_from_walk(Path::new("/home/x/p/Pics.photoslibrary"), Path::new("/home/x/p"), home));
        if FOLD_CASE {
            assert!(is_protected_root(Path::new("/home/x/library/containerſ/a"), Path::new("/home/x/p"), home));
        }
    }

    #[test]
    fn a_protected_name_is_followed_through_links_and_parents() {
        let base = std::env::temp_dir().join(format!("turn-host-protected-{}", std::process::id()));
        let kept = base.join("a").join(TOPICS_FOLDER);
        std::fs::create_dir_all(&kept).unwrap();
        std::fs::create_dir_all(base.join("notes")).unwrap();
        assert!(reaches_topics_folder(&kept.join("not-there-yet")));
        assert!(reaches_topics_folder(&base.join("notes/../a").join(TOPICS_FOLDER)));
        assert!(!reaches_topics_folder(&base.join("a")));
        // The name where there is no such folder is only a name.
        assert!(!reaches_topics_folder(&base.join("notes").join(TOPICS_FOLDER)));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&kept, base.join("notes/other")).unwrap();
            assert!(reaches_topics_folder(&base.join("notes/other/x")));
        }
        assert!(is_protected_from_walk(&kept, &base, ""));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn grep_excludes_the_library_from_home_and_media_everywhere() {
        let ex = protected_dir_excludes(Path::new("/home/x"), "/home/x");
        assert_eq!(ex[0], "Library");
        // Any case where the disk folds it, the plain name where it does not (Linux).
        let photos = if FOLD_CASE { caseless("*.photoslibrary") } else { "*.photoslibrary".to_string() };
        assert!(ex.contains(&photos), "{ex:?}");
        let lib = protected_dir_excludes(Path::new("/home/x/Library"), "/home/x");
        assert_eq!(&lib[..6], PROTECTED_LIBRARY_DIRS.iter().map(|s| s.to_string()).collect::<Vec<_>>().as_slice());
    }
}
