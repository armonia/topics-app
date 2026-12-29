//! The live checkout guard: `live-checkout-branch-guard.ts`, `live-shell.ts` and
//! `live-folder.ts`, with their messages. No command and no file tool writes in
//! the checkout the production server runs from; every other main working tree
//! keeps its HEAD, its index and its tree. A linked worktree is the agent's own.
//!
//! The one copy of the rules in Rust, std only: `server-worktrees` and
//! `server-native-agent` compile this file too.

use std::collections::HashMap;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Runs git in a folder; `None` when it fails.
pub type GuardGit<'a> = &'a dyn Fn(&str, &[&str]) -> Option<String>;

/// `git -C dir args...` with the server's 5 s ceiling; none when git fails.
fn git(dir: &str, args: &[&str]) -> Option<String> {
    let mut child = Command::new("git").arg("-C").arg(dir).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let out = child.wait_with_output().ok()?;
                return status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned());
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// `liveCheckoutRefusal`: why `command`, run in `cwd`, must not run against the checkout at `root`.
pub fn refusal(command: &str, cwd: &Path, root: &str) -> Option<String> {
    evaluate(command, &cwd.to_string_lossy(), Some(root), None, &git)
}

// ── The live folder ────────────────────────────────────────────────────────

fn home() -> String {
    let set = |key: &str| std::env::var_os(key).filter(|v| !v.is_empty());
    let home = set("HOME").or_else(|| if cfg!(windows) { set("USERPROFILE") } else { None });
    home.map_or_else(|| "~".into(), |h| h.to_string_lossy().into_owned())
}

/// A path as the file system knows it. On Windows Git Bash spells a drive `/c/x`
/// and its temp folder `/tmp`; what only that shell can place is `None`.
fn native(path: &str) -> Option<String> {
    if !cfg!(windows) || !path.starts_with('/') || path.starts_with("//") {
        return Some(path.to_string());
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => drop(parts.pop()),
            part => parts.push(part),
        }
    }
    match parts.split_first() {
        Some((drive, rest)) if drive.len() == 1 && drive.as_bytes()[0].is_ascii_alphabetic() => Some(format!("{}:/{}", drive.to_ascii_uppercase(), rest.join("/"))),
        Some((&"tmp", rest)) => Some(format!("{}/{}", std::env::temp_dir().to_string_lossy().replace('\\', "/").trim_end_matches('/'), rest.join("/"))),
        _ => None,
    }
}

fn has_drive(path: &str) -> bool {
    matches!(path.as_bytes(), [d, b':', ..] if d.is_ascii_alphabetic())
}

fn is_absolute(path: &str) -> bool {
    (if has_drive(path) { &path[2..] } else { path }).starts_with(['/', '\\'])
}

/// `None` when only the shell knows where `tail` leads.
fn join(base: &str, tail: &str) -> Option<String> {
    let tail = native(tail)?;
    Some(if is_absolute(&tail) { tail } else { format!("{}/{tail}", base.trim_end_matches(['/', '\\'])) })
}

fn split(path: &str) -> Vec<String> {
    let parts: Vec<&str> = if cfg!(windows) { path.split(['/', '\\']).collect() } else { path.split('/').collect() };
    parts.into_iter().map(str::to_string).collect()
}

/// The folder as the kernel walks it: links followed, `..` taken after them, what
/// does not exist kept as written. `None` when the links never end.
fn resolve(path: &str) -> Option<String> {
    let full = native(path)?;
    let (drive, rest) = if has_drive(&full) { full.split_at(2) } else { ("", full.as_str()) };
    let mut todo: std::collections::VecDeque<String> = split(rest).into();
    let mut done: Vec<String> = Vec::new();
    let mut hops = 0;
    while let Some(part) = todo.pop_front() {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            done.pop();
            continue;
        }
        let here = format!("{drive}/{}", done.iter().chain([&part]).cloned().collect::<Vec<_>>().join("/"));
        let Ok(target) = std::fs::read_link(&here) else {
            done.push(part);
            continue;
        };
        hops += 1;
        if hops > 40 {
            return None;
        }
        let target = target.to_string_lossy().into_owned();
        let target = native(target.strip_prefix(r"\\?\").unwrap_or(&target))?;
        if is_absolute(&target) {
            done.clear();
        }
        let rest = if has_drive(&target) { &target[2..] } else { &target };
        for part in split(rest).into_iter().rev() {
            todo.push_front(part);
        }
    }
    Some(format!("{drive}/{}", done.join("/")))
}

/// The identity of what `path` leads to; `None` when it is missing.
#[cfg(unix)]
fn identity(path: &str) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(path).ok().map(|m| (m.dev(), m.ino()))
}

/// Windows gives no stable inode here: its canonical spelling, case folded.
#[cfg(not(unix))]
fn identity(path: &str) -> Option<String> {
    std::fs::canonicalize(path).ok().map(|p| p.to_string_lossy().to_lowercase())
}

fn parent(path: &str) -> String {
    match path.rfind('/') {
        Some(0) => "/".into(),
        Some(at) => path[..at].to_string(),
        None => path.to_string(),
    }
}

/// A `.git` FILE that points into `worktrees/`: a checkout with a HEAD and an index of its own.
fn is_linked(dir: &str) -> bool {
    let Ok(text) = std::fs::read_to_string(format!("{}/.git", dir.trim_end_matches('/'))) else { return false };
    let Some(target) = text.strip_prefix("gitdir:") else { return false };
    let target = target.trim_end();
    let parts: Vec<&str> = target.trim_end_matches(['/', '\\']).split(['/', '\\']).collect();
    !target.contains(['\n', '\r']) && parts.len() > 2 && parts[parts.len() - 2] == "worktrees"
}

/// True when `path` is in the folder `root`, linked worktrees excepted. In doubt, true.
pub fn inside(path: &str, root: &str) -> bool {
    let Some(wanted) = resolve(root).and_then(|r| identity(&r)) else { return false };
    let Some(mut at) = resolve(path) else { return true };
    loop {
        // By identity: case and any other spelling the file system accepts are the same folder.
        if identity(&at).as_ref() == Some(&wanted) {
            return true;
        }
        if is_linked(&at) {
            return false;
        }
        let up = parent(&at);
        if up == at || (at.len() == 2 && has_drive(&at)) {
            return false;
        }
        at = up;
    }
}

/// The nearest folder at or above `dir` holding a `.git`.
fn top_of(dir: &str) -> Option<String> {
    let mut at = resolve(dir)?;
    loop {
        if identity(&format!("{}/.git", at.trim_end_matches('/'))).is_some() {
            return Some(at);
        }
        let up = parent(&at);
        if up == at {
            return None;
        }
        at = up;
    }
}

/// `evaluateFileWrite`: why a file tool must not write `path`.
pub fn file_write(path: Option<&str>, cwd: &str, live_root: &str) -> Option<String> {
    if live_root.is_empty() {
        return None;
    }
    let tail = "Work in your own worktree (the working directory you were started in).";
    let Some(path) = path.filter(|p| !p.is_empty()) else { return Some(format!("Refused: no path to check against the live checkout. {tail}")) };
    let expanded = match path.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with(['/', '\\']) => format!("{}{rest}", home()),
        _ => path.to_string(),
    };
    let refused = join(cwd, &expanded).is_none_or(|p| inside(&p, live_root));
    refused.then(|| format!("Refused: {path} is inside the live checkout the Topics server runs from. {tail}"))
}

// ── The shell text (`live-shell.ts`) ───────────────────────────────────────

enum Part {
    Lit { text: String, quoted: bool },
    Var(String),
    Sub { tokens: Vec<Token>, text: String },
    /// An expansion nothing here can know.
    Odd { text: String, subs: Vec<Vec<Token>> },
}

enum Token {
    Op(String),
    Word(Vec<Part>),
    /// The word after `>`, `<` and the like.
    Target(Vec<Part>),
    Here(Vec<Part>),
    Doc { body: String, subs: Vec<Vec<Token>> },
}

#[derive(Clone, Copy, PartialEq)]
enum Redirect {
    None,
    Target,
    Here,
    Doc,
}

struct Pending {
    delimiter: String,
    tabs: bool,
    expand: bool,
    at: usize,
}

struct Reader {
    tokens: Vec<Token>,
    parts: Option<Vec<Part>>,
    redirect: Redirect,
    strip_tabs: bool,
    pending: Vec<Pending>,
}

impl Reader {
    fn add(&mut self, part: Part) {
        self.parts.get_or_insert_with(Vec::new).push(part);
    }

    fn lit(&mut self, text: &str, quoted: bool) {
        if let Some(Part::Lit { text: last, quoted: was }) = self.parts.as_mut().and_then(|p| p.last_mut()) {
            if *was == quoted {
                last.push_str(text);
                return;
            }
        }
        self.add(Part::Lit { text: text.to_string(), quoted });
    }

    fn flush(&mut self) {
        let Some(parts) = self.parts.take() else { return };
        match self.redirect {
            Redirect::Doc => {
                let delimiter = parts
                    .iter()
                    .map(|p| match p {
                        Part::Lit { text, .. } => text.clone(),
                        Part::Var(name) => format!("${name}"),
                        _ => String::new(),
                    })
                    .collect();
                let expand = !parts.iter().any(|p| matches!(p, Part::Lit { quoted: true, .. }));
                self.pending.push(Pending { delimiter, tabs: self.strip_tabs, expand, at: self.tokens.len() });
                self.tokens.push(Token::Doc { body: String::new(), subs: Vec::new() });
            }
            Redirect::Target => self.tokens.push(Token::Target(parts)),
            Redirect::Here => self.tokens.push(Token::Here(parts)),
            Redirect::None => self.tokens.push(Token::Word(parts)),
        }
        self.redirect = Redirect::None;
    }
}

fn starts(src: &[char], at: usize, text: &str) -> bool {
    text.chars().enumerate().all(|(k, c)| src.get(at + k) == Some(&c))
}

fn slice(src: &[char], from: usize, to: usize) -> String {
    src[from.min(src.len())..to.clamp(from.min(src.len()), src.len())].iter().collect()
}

fn name_at(src: &[char], from: usize) -> Option<String> {
    src.get(from).filter(|c| c.is_ascii_alphabetic() || **c == '_')?;
    Some(src[from..].iter().take_while(|c| c.is_ascii_alphanumeric() || **c == '_').collect())
}

fn is_name(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    name_at(&chars, 0).is_some_and(|name| name == text)
}

fn substitution(reader: &mut Reader, src: &[char], start: usize, open: usize, end: char, depth: usize) -> usize {
    // Deeper than any real command: left unread, so the caller doubts it.
    let (tokens, stop) = if depth > 24 { (Vec::new(), src.len()) } else { read(src, open, Some(end), depth + 1) };
    reader.add(Part::Sub { tokens, text: slice(src, start, stop) });
    stop
}

fn substitutions_in(text: &[char], depth: usize) -> Vec<Vec<Token>> {
    let mut out = Vec::new();
    let mut at = 0;
    while at < text.len() && depth <= 24 {
        if text[at] == '\\' {
            at += 2;
            continue;
        }
        let open = if starts(text, at, "$(") && text.get(at + 2) != Some(&'(') { 2 } else if text[at] == '`' { 1 } else { 0 };
        if open == 0 {
            at += 1;
            continue;
        }
        let (tokens, end) = read(text, at + open, Some(if open == 2 { ')' } else { '`' }), depth + 1);
        out.push(tokens);
        at = end.max(at + 1);
    }
    out
}

/// The expansion at `i`; where the text goes on.
fn dollar(reader: &mut Reader, src: &[char], i: usize, quoted: bool, depth: usize) -> usize {
    let next = src.get(i + 1).copied().unwrap_or('\0');
    if next == '(' && src.get(i + 2) != Some(&'(') {
        return substitution(reader, src, i, i + 2, ')', depth);
    }
    if next == '(' || next == '{' {
        let (open, close) = if next == '(' { ('(', ')') } else { ('{', '}') };
        let mut level = 0i32;
        let mut end = i + 1;
        while end < src.len() {
            if src[end] == open {
                level += 1;
            } else if src[end] == close {
                level -= 1;
                if level == 0 {
                    break;
                }
            }
            end += 1;
        }
        let inner = slice(src, i + 2, end);
        if next == '{' && is_name(&inner) {
            reader.add(Part::Var(inner));
        } else {
            let chars: Vec<char> = inner.chars().collect();
            reader.add(Part::Odd { text: slice(src, i, end + 1), subs: substitutions_in(&chars, depth) });
        }
        return end + 1;
    }
    if let Some(name) = name_at(src, i + 1) {
        let after = i + name.len() + 1;
        reader.add(Part::Var(name));
        return after;
    }
    if next == '$' {
        reader.lit("0", quoted);
        return i + 2;
    }
    if !quoted && next == '\'' {
        let mut end = i + 2;
        while end < src.len() && src[end] != '\'' {
            end += if src[end] == '\\' { 2 } else { 1 };
        }
        reader.add(Part::Odd { text: slice(src, i, end + 1), subs: Vec::new() });
        return end + 1;
    }
    if !quoted && next == '"' {
        return i + 1;
    }
    if next.is_ascii_digit() || "@*#?!-".contains(next) {
        reader.add(Part::Odd { text: format!("${next}"), subs: Vec::new() });
        return i + 2;
    }
    reader.lit("$", quoted);
    i + 1
}

fn read_bodies(reader: &mut Reader, src: &[char], mut i: usize, depth: usize) -> usize {
    for doc in std::mem::take(&mut reader.pending) {
        let mut kept: Vec<String> = Vec::new();
        while i < src.len() {
            let stop = src[i..].iter().position(|c| *c == '\n').map(|at| i + at);
            let line = slice(src, i, stop.unwrap_or(src.len()));
            i = stop.map_or(src.len(), |at| at + 1);
            let candidate = if doc.tabs { line.trim_start_matches('\t') } else { &line };
            if candidate.strip_suffix('\r').unwrap_or(candidate) == doc.delimiter {
                break;
            }
            kept.push(line);
        }
        let text = kept.join("\n");
        let found = if doc.expand { substitutions_in(&text.chars().collect::<Vec<_>>(), depth) } else { Vec::new() };
        if let Some(Token::Doc { body, subs }) = reader.tokens.get_mut(doc.at) {
            *body = text;
            *subs = found;
        }
    }
    i
}

fn read(src: &[char], from: usize, closer: Option<char>, depth: usize) -> (Vec<Token>, usize) {
    let mut i = from;
    let mut reader = Reader { tokens: Vec::new(), parts: None, redirect: Redirect::None, strip_tabs: false, pending: Vec::new() };
    let mut parens = 0i32;
    while i < src.len() {
        let c = src[i];
        let next = src.get(i + 1).copied();
        if closer == Some(c) && (c != ')' || parens == 0) {
            reader.flush();
            return (reader.tokens, i + 1);
        }
        match c {
            '\\' => {
                if next != Some('\n') {
                    reader.lit(&next.map(String::from).unwrap_or_default(), true);
                }
                i += 2;
            }
            '\'' => {
                let end = src[i + 1..].iter().position(|c| *c == '\'').map(|at| i + 1 + at);
                reader.lit(&slice(src, i + 1, end.unwrap_or(src.len())), true);
                i = end.map_or(src.len(), |at| at + 1);
            }
            '"' => {
                i += 1;
                reader.lit("", true);
                while i < src.len() && src[i] != '"' {
                    let d = src[i];
                    let escaped = src.get(i + 1).copied().filter(|e| "$`\"\\\n".contains(*e));
                    if let (true, Some(escaped)) = (d == '\\', escaped) {
                        if escaped != '\n' {
                            reader.lit(&escaped.to_string(), true);
                        }
                        i += 2;
                    } else if d == '$' {
                        i = dollar(&mut reader, src, i, true, depth);
                    } else if d == '`' {
                        i = substitution(&mut reader, src, i, i + 1, '`', depth);
                    } else {
                        reader.lit(&d.to_string(), true);
                        i += 1;
                    }
                }
                i += 1;
            }
            '$' => i = dollar(&mut reader, src, i, false, depth),
            '`' => i = substitution(&mut reader, src, i, i + 1, '`', depth),
            // The byte order mark is no blank to bash; reading it as one only refuses more.
            ' ' | '\t' | '\r' | '\u{FEFF}' => {
                reader.flush();
                i += 1;
            }
            '#' if reader.parts.is_none() => {
                while i < src.len() && src[i] != '\n' {
                    i += 1;
                }
            }
            '\n' => {
                reader.flush();
                i = read_bodies(&mut reader, src, i + 1, depth);
                reader.tokens.push(Token::Op("\n".into()));
            }
            '<' | '>' if next == Some('(') => i = substitution(&mut reader, src, i, i + 2, ')', depth),
            _ if c == '<' || c == '>' || (c == '&' && next == Some('>')) => {
                // `2>file`: the digits name a descriptor, they are no word.
                if matches!(reader.parts.as_deref(), Some([Part::Lit { text, .. }]) if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())) {
                    reader.parts = None;
                }
                reader.flush();
                if starts(src, i, "<<<") {
                    reader.redirect = Redirect::Here;
                    i += 3;
                } else if starts(src, i, "<<") {
                    reader.redirect = Redirect::Doc;
                    reader.strip_tabs = src.get(i + 2) == Some(&'-');
                    i += if reader.strip_tabs { 3 } else { 2 };
                } else {
                    reader.redirect = Redirect::Target;
                    i += 1;
                    while matches!(src.get(i), Some('>' | '&' | '|')) {
                        i += 1;
                    }
                }
            }
            ';' | '&' | '|' | '(' | ')' => {
                reader.flush();
                let two = slice(src, i, i + 2);
                let op = if matches!(two.as_str(), "&&" | "||" | ";;" | "|&") { two } else { c.to_string() };
                if op == "(" {
                    parens += 1;
                }
                if op == ")" {
                    parens -= 1;
                }
                i += op.len();
                reader.tokens.push(Token::Op(op));
            }
            _ => {
                reader.lit(&c.to_string(), false);
                i += 1;
            }
        }
    }
    reader.flush();
    read_bodies(&mut reader, src, src.len(), depth);
    (reader.tokens, src.len())
}

fn lex(source: &str) -> Vec<Token> {
    read(&source.chars().collect::<Vec<_>>(), 0, None, 0).0
}

// ── The verdict (`evaluateBranchChange`) ───────────────────────────────────

pub const MOVES_HEAD: &str = "Refused: this is a live checkout, and a board agent never changes its branch. Work in your own worktree (the working directory you were started in) and commit there.";

const DOUBT: &str = "Refused: this command names git, and where it runs or what it runs cannot be resolved, so it could touch the live checkout. Name the folder by its full path and write the git command out, or work in your own worktree.";

fn rewrite(sub: &str) -> String {
    format!("Refused: `git {sub}` here would rewrite the index or the tree of a live checkout (the one the production server runs from). To read a file at a commit use `git show <sha>:<file>`; to inspect a merge use `git merge-tree --write-tree` and `git archive <tree> | tar -x -C <dir>`, which never touch the index; for a scratch index run `GIT_INDEX_FILE=$(mktemp) git read-tree ...`; or do the work in your own worktree. Plain `git reset` and `git reset -- <path>` stay allowed (they rebuild the index from HEAD).")
}

/// A folder the shell may stand in, `None` when unknown.
type Dir = Option<String>;
type Vars = HashMap<String, Option<String>>;

#[derive(Clone)]
struct Shell {
    dirs: Vec<Dir>,
    /// Where it stays if a `cd` failed.
    back: Vec<Dir>,
    stack: Vec<Dir>,
    vars: Vars,
    env: Vars,
}

struct Word {
    value: Option<String>,
    text: String,
}

/// Where a command stands among the others.
#[derive(Clone, Copy)]
struct At<'a> {
    before: &'a str,
    after: &'a str,
    branch: bool,
    depth: usize,
}

fn union(a: &[Dir], b: &[Dir]) -> Vec<Dir> {
    let mut all: Vec<Dir> = Vec::new();
    for dir in a.iter().chain(b) {
        if !all.contains(dir) {
            all.push(dir.clone());
        }
    }
    if all.len() > 8 {
        vec![None]
    } else {
        all
    }
}

fn joined(base: Option<&str>, tail: Option<&str>) -> Dir {
    let tail = tail?;
    if is_absolute(tail) {
        join("/", tail)
    } else {
        join(base?, tail)
    }
}

/// `/[*?[]|\{[^}]*(,|\.\.)[^}]*\}/`
fn is_pattern(text: &str) -> bool {
    text.contains(['*', '?', '[']) || text.split('{').skip(1).any(|rest| rest.split_once('}').is_some_and(|(inner, _)| inner.contains(',') || inner.contains("..")))
}

fn mentions_git(text: &str) -> bool {
    text.to_ascii_lowercase().contains("git")
}

/// `/\bgit\b/`
fn says_git(text: &str) -> bool {
    let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    text.match_indices("git").any(|(at, _)| !word(text[..at].chars().next_back()) && !word(text[at + 3..].chars().next()))
}

/// `-` plus letters holding one of `wanted`.
fn cluster(arg: &str, wanted: &str) -> bool {
    arg.strip_prefix('-').is_some_and(|f| !f.is_empty() && f.bytes().all(|b| b.is_ascii_alphabetic()) && f.contains(|c| wanted.contains(c)))
}

fn moves_head(sub: &str, rest: &[Option<String>]) -> bool {
    if sub != "checkout" && sub != "switch" {
        return false;
    }
    let args: Vec<&str> = rest.iter().map(|a| a.as_deref().unwrap_or("?")).collect();
    let long = |a: &str| a == "--orphan" || a == "--detach";
    // File restores never move HEAD.
    if args.contains(&"--") && !args.iter().any(|a| long(a) || matches!(*a, "-b" | "-B" | "-c" | "-C")) {
        return false;
    }
    if args.iter().any(|a| matches!(*a, "-p" | "--patch" | "--ours" | "--theirs" | "--merge")) {
        return false;
    }
    if args.iter().any(|a| long(a) || ["-b", "-B", "-c", "-C"].iter().any(|s| a.starts_with(s)) || *a == "-d") {
        return true;
    }
    let positional: Vec<&str> = args.iter().copied().filter(|a| !a.starts_with('-')).collect();
    // `git checkout .` restores the tree; anything else here names a ref.
    !(positional.is_empty() || (sub == "checkout" && positional == ["."]))
}

const READ_ONLY_SUBCOMMANDS: &str = "status log show diff blame annotate rev-parse rev-list ls-files ls-tree ls-remote cat-file merge-base merge-tree describe shortlog grep for-each-ref show-ref show-branch fetch push remote config tag notes archive count-objects fsck name-rev var version help check-ignore check-attr check-ref-format cherry range-diff diff-tree diff-index diff-files whatchanged gc prune maintenance repack pack-refs commit-graph verify-commit verify-tag hash-object commit-tree mktree write-tree bundle worktree init";

/// Whether `git <sub> <rest>` writes HEAD, a ref that HEAD follows, the index or the tree. Unknown subcommands do.
fn writes(sub: &str, rest: &[Option<String>], scratch_index: bool) -> bool {
    let has = |wanted: &dyn Fn(&str) -> bool| rest.iter().flatten().any(|a| wanted(a));
    let one_of = |names: &[&str]| has(&|a| names.contains(&a));
    let first = rest.first().and_then(|a| a.as_deref()).unwrap_or("");
    if READ_ONLY_SUBCOMMANDS.split(' ').any(|name| name == sub) {
        return false;
    }
    match sub {
        "checkout" => !rest.is_empty(),
        "read-tree" | "update-index" => !scratch_index,
        "stash" => first != "list" && first != "show",
        "clean" => !has(&|a| a == "--dry-run" || cluster(a, "n")),
        "reset" => {
            let dash = rest.iter().position(|a| a.as_deref() == Some("--"));
            let before = &rest[..dash.unwrap_or(rest.len())];
            if before.iter().flatten().any(|a| matches!(a.as_str(), "--hard" | "--soft" | "--keep" | "--merge")) {
                return true;
            }
            // A path list never moves HEAD; without it a positional other than HEAD names a commit.
            dash.is_none() && before.iter().any(|a| a.as_deref().is_none_or(|a| !a.starts_with('-') && a != "HEAD" && a != "@"))
        }
        "restore" => !one_of(&["--staged", "-S"]) || one_of(&["--worktree", "-W"]),
        "apply" => !one_of(&["--check", "--stat", "--numstat", "--summary"]) || one_of(&["--apply", "--index", "--cached", "--3way"]),
        "branch" => one_of(&["--move", "--copy", "--force"]) || has(&|a| cluster(a, "mMcCf")),
        "symbolic-ref" => one_of(&["-d", "--delete"]) || rest.iter().filter(|a| a.as_deref().is_none_or(|a| !a.starts_with('-'))).count() > 1,
        "reflog" => first == "expire" || first == "delete",
        "bisect" => first != "log" && first != "view",
        "sparse-checkout" => first != "list",
        "submodule" => !["", "status", "summary"].contains(&first),
        "format-patch" => !one_of(&["--stdout"]),
        _ => true,
    }
}

fn is_shell(name: &str) -> bool {
    matches!(name, "sh" | "bash" | "zsh" | "dash" | "ksh")
}

fn is_interpreter(name: &str) -> bool {
    name.strip_prefix("python").is_some_and(|v| v.chars().all(|c| c.is_ascii_digit() || c == '.'))
        || matches!(name, "node" | "bun" | "deno" | "ruby" | "perl" | "awk" | "gawk")
}

fn is_wrapper(name: &str) -> bool {
    "env command exec nohup nice timeout sudo doas xargs stdbuf setsid ionice builtin chronic flock time caffeinate unbuffer parallel watch strace".split(' ').any(|w| w == name)
}

fn base_name(path: &str) -> String {
    let name = path.rsplit(['/', '\\']).next().unwrap_or_default().to_lowercase();
    name.strip_suffix(".exe").map(str::to_string).unwrap_or(name)
}

/// The name of `NAME=` or `NAME+=` at the start of a word, and the length of that head.
fn assigned_name(parts: &[Part]) -> Option<(String, usize)> {
    let Some(Part::Lit { text, .. }) = parts.first() else { return None };
    let (head, _) = text.split_once('=')?;
    let name = head.strip_suffix('+').unwrap_or(head);
    is_name(name).then(|| (name.to_string(), head.len() + 1))
}

struct Guard<'a> {
    only: bool,
    live_root: &'a str,
    names_git: bool,
    home: String,
    git: GuardGit<'a>,
}

impl Guard<'_> {
    fn risk(&self, s: &Shell) -> bool {
        !self.live_root.is_empty() && s.dirs.iter().any(|d| d.as_deref().is_none_or(|d| inside(d, self.live_root)))
    }

    fn doubt(&self, s: &Shell) -> Option<String> {
        self.risk(s).then(|| DOUBT.to_string())
    }

    fn expand(&self, parts: &[Part], s: &Shell) -> Word {
        let mut value = Some(String::new());
        let mut text = String::new();
        for (index, part) in parts.iter().enumerate() {
            let piece = match part {
                Part::Lit { text: lit, quoted } => {
                    text.push_str(lit);
                    if !quoted && is_pattern(lit) {
                        None
                    } else if index == 0 && !quoted && lit.starts_with('~') {
                        (lit == "~" || lit.starts_with("~/")).then(|| format!("{}{}", self.home, &lit[1..]))
                    } else {
                        Some(lit.clone())
                    }
                }
                Part::Var(name) => {
                    text.push_str(&format!("${{{name}}}"));
                    s.vars.get(name).cloned().flatten()
                }
                Part::Odd { text: odd, .. } => {
                    text.push_str(odd);
                    None
                }
                Part::Sub { text: sub, .. } => {
                    text.push_str(sub);
                    // The few substitutions whose answer is known without running them.
                    let said = sub.strip_prefix("$(").or_else(|| sub.strip_prefix('`')).unwrap_or(sub);
                    let said = said.strip_suffix(')').or_else(|| said.strip_suffix('`')).unwrap_or(said).trim();
                    let here = match s.dirs.as_slice() {
                        [one] => one.clone(),
                        _ => None,
                    };
                    match said {
                        "pwd" => here,
                        "mktemp -d" => {
                            let tmp = std::env::var("TMPDIR").ok().filter(|t| !t.is_empty()).unwrap_or_else(|| "/tmp".into());
                            Some(format!("{}/mktemp.d", tmp.trim_end_matches('/')))
                        }
                        "git rev-parse --show-toplevel" => here.and_then(|d| top_of(&d)),
                        _ => None,
                    }
                }
            };
            value = value.zip(piece).map(|(mut v, p)| {
                v.push_str(&p);
                v
            });
        }
        Word { value, text }
    }

    fn judge(&self, words: &[&[Part]], env: &Vars, s: &Shell) -> Option<String> {
        let args: Vec<Word> = words.iter().map(|w| self.expand(w, s)).collect();
        let mut dirs = s.dirs.clone();
        let mut git_dir: Option<Dir> = env.get("GIT_DIR").cloned();
        let mut work_tree: Option<Dir> = env.get("GIT_WORK_TREE").cloned();
        let mut aliased = false;
        let mut i = 0;
        while i < args.len() && args[i].text.starts_with('-') {
            let option = args[i].text.as_str();
            let next = args.get(i + 1);
            let long = ["--git-dir", "--work-tree"].into_iter().find(|name| option.strip_prefix(name).is_some_and(|rest| rest.is_empty() || rest.starts_with('=')));
            if let (true, Some(next)) = (option == "-C", next) {
                if next.value.as_deref() != Some("") {
                    let moved: Vec<Dir> = dirs.iter().map(|d| joined(d.as_deref(), next.value.as_deref())).collect();
                    dirs = union(&moved, &[]);
                }
                i += 2;
            } else if let Some(name) = long {
                let attached = option.len() > name.len();
                let value = if attached {
                    args[i].value.as_deref().and_then(|v| v.get(name.len() + 1..)).map(str::to_string)
                } else {
                    next.and_then(|n| n.value.clone())
                };
                *(if name == "--git-dir" { &mut git_dir } else { &mut work_tree }) = Some(value);
                i += if attached { 1 } else { 2 };
            } else if matches!(option, "-c" | "--config-env" | "--namespace") {
                if option != "--namespace" && next.is_some_and(|n| n.value.is_none() || n.text.to_ascii_lowercase().starts_with("alias.")) {
                    aliased = true;
                }
                i += 2;
            } else {
                i += 1;
            }
        }
        let sub = args.get(i)?.value.clone();
        let rest: Vec<Option<String>> = args[i + 1..].iter().map(|a| a.value.clone()).collect();
        let sub_name = sub.as_deref().unwrap_or_default();
        // A value that is empty, or a bare line terminator, names no scratch index.
        let named = |v: &str| v.chars().next().is_some_and(|c| !matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'));
        let scratch_index = env.get("GIT_INDEX_FILE").is_some_and(|v| v.as_deref().is_none_or(named));

        // `--prefix=<dir>` and a clone destination write under a folder of their own.
        let mut into: Option<Dir> = None;
        if sub.as_deref() == Some("checkout-index") {
            let at = rest.iter().position(|a| a.as_deref().is_some_and(|a| a == "--prefix" || a.starts_with("--prefix=")));
            if let Some(at) = at {
                let value = match rest[at].as_deref().unwrap_or_default() {
                    "--prefix" => rest.get(at + 1).cloned().flatten(),
                    attached => Some(attached["--prefix=".len()..].to_string()),
                };
                into = Some(value.filter(|v| !v.is_empty()));
            } else if args[i + 1..].iter().any(|a| a.text.starts_with("--prefix")) {
                into = Some(None);
            }
        } else if sub.as_deref() == Some("clone") {
            let mut positional: Vec<Dir> = Vec::new();
            let mut k = 0;
            while k < rest.len() {
                match rest[k].as_deref() {
                    Some("--depth" | "--branch" | "--origin" | "--reference" | "--config" | "--template" | "--jobs" | "-b" | "-o" | "-c" | "-j") => k += 1,
                    Some(a) if a.starts_with('-') => {}
                    _ => positional.push(rest[k].clone()),
                }
                k += 1;
            }
            into = Some(if positional.len() > 1 { positional[1].clone() } else { Some(".".into()) });
        }

        let acts = matches!(sub_name, "checkout-index" | "clone") || sub.is_none() || aliased || writes(sub_name, &rest, scratch_index);
        if !acts {
            return None;
        }
        let moves = sub.is_some() && moves_head(sub_name, &rest);

        if !self.live_root.is_empty() {
            let places: Vec<Dir> = dirs
                .iter()
                .flat_map(|d| {
                    let tree = match &work_tree {
                        None => d.clone(),
                        Some(t) => joined(d.as_deref(), t.as_deref()),
                    };
                    match (&git_dir, &work_tree) {
                        (Some(g), _) => vec![joined(d.as_deref(), g.as_deref()), tree],
                        (None, None) => vec![d.clone()],
                        (None, Some(_)) => vec![d.clone(), tree],
                    }
                })
                .collect();
            let touches = match &into {
                Some(into) => dirs.iter().any(|d| joined(d.as_deref(), into.as_deref()).is_none_or(|t| inside(&t, self.live_root))),
                None => places.iter().any(|p| p.as_deref().is_none_or(|p| inside(p, self.live_root))),
            };
            if touches {
                if sub.is_none() || aliased || places.contains(&None) || into == Some(None) {
                    return Some(DOUBT.to_string());
                }
                return Some(if moves || sub_name == "switch" { MOVES_HEAD.to_string() } else { rewrite(sub_name) });
            }
        }
        if self.only || sub.is_none() {
            return None;
        }
        // Outside the production checkout, any main working tree keeps its HEAD, index and tree.
        if !moves && !matches!(sub_name, "read-tree" | "update-index" | "checkout-index" | "rm" | "stash" | "clean" | "reset") {
            return None;
        }
        for d in dirs.iter().flatten() {
            let out = (self.git)(d, &["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"]).unwrap_or_default();
            let mut lines = out.split('\n').map(str::trim);
            let (own, common, top) = (lines.next().unwrap_or_default(), lines.next().unwrap_or_default(), lines.next().unwrap_or_default());
            if own.is_empty() || own != common {
                continue;
            }
            if moves {
                return Some(MOVES_HEAD.to_string());
            }
            if let (true, Some(Some(into))) = (sub_name == "checkout-index", &into) {
                let target = resolve(&joined(Some(d), Some(into)).unwrap_or_else(|| d.clone()));
                if let (Some(target), Some(root)) = (target, resolve(top)) {
                    if target != root && !target.starts_with(&format!("{root}/")) {
                        continue;
                    }
                }
            }
            return Some(rewrite(sub_name));
        }
        None
    }

    fn script(&self, text: &str, inner: &mut Shell, s_risk: bool, depth: usize) -> Option<String> {
        if depth > 8 {
            return s_risk.then(|| DOUBT.to_string());
        }
        self.run(&lex(text), inner, depth + 1)
    }

    fn call(&self, words: &[&[Part]], extra: &[&Token], env: &Vars, s: &mut Shell, at: At) -> Option<String> {
        let head = self.expand(words[0], s);
        let rest = &words[1..];
        let Some(head_value) = head.value else { return if mentions_git(&head.text) { self.judge(rest, env, s) } else { None } };
        let name = base_name(&head_value);
        let args: Vec<Word> = rest.iter().map(|w| self.expand(w, s)).collect();
        if name == "git" {
            return self.judge(rest, env, s);
        }

        if matches!(name.as_str(), "cd" | "pushd" | "popd") {
            // In a pipeline or in the background the shell that moves is a child.
            if matches!(at.before, "|" | "|&") || matches!(at.after, "|" | "|&" | "&") {
                return None;
            }
            let option = |text: &str| text == "--" || text.strip_prefix('-').is_some_and(|f| !f.is_empty() && f.chars().all(|c| "LPe@n".contains(c)));
            let target = args.iter().find(|a| !option(&a.text));
            let counted = |text: &str| text.strip_prefix(['+', '-']).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
            let next: Vec<Dir> = match target {
                _ if name == "popd" => vec![s.stack.pop().flatten()],
                None if name == "cd" => vec![Some(self.home.clone())],
                None => vec![None],
                Some(t) if t.value.as_deref() == Some("") => return None,
                Some(t) if t.value.as_deref() == Some("-") || counted(&t.text) => vec![None],
                Some(t) => union(&s.dirs.iter().map(|d| joined(d.as_deref(), t.value.as_deref())).collect::<Vec<_>>(), &[]),
            };
            if name == "pushd" {
                s.stack.push(match s.dirs.as_slice() {
                    [one] => one.clone(),
                    _ => None,
                });
            }
            let sure = !at.branch && !matches!(at.before, "&&" | "||") && next.iter().all(|d| d.as_deref().is_some_and(|d| Path::new(d).is_dir()));
            if !sure {
                s.back = union(&s.back, &s.dirs);
            }
            s.dirs = next;
            return None;
        }
        if matches!(name.as_str(), "export" | "declare" | "typeset" | "local" | "readonly") {
            for word in rest {
                let Some((key, value)) = self.assignment(word, s) else { continue };
                if key.starts_with("GIT_") {
                    s.env.insert(key.clone(), value.clone());
                }
                s.vars.insert(key, value);
            }
            return None;
        }
        if name == "unset" || name == "read" {
            for a in args.iter().filter(|a| !a.text.starts_with('-')) {
                s.vars.insert(a.text.clone(), None);
            }
            return None;
        }

        let risky = self.risk(s);
        let unknown = self.names_git && risky;
        if name == "eval" {
            if unknown && args.iter().any(|a| a.value.is_none()) {
                return Some(DOUBT.to_string());
            }
            let text = args.iter().map(|a| a.value.as_ref().unwrap_or(&a.text).clone()).collect::<Vec<_>>().join(" ");
            return self.script(&text, s, risky, at.depth);
        }
        if is_shell(&name) {
            let (mut inline, mut file) = (false, false);
            let mut k = 0;
            while k < args.len() {
                let a = &args[k];
                if cluster(&a.text, "c") {
                    inline = true;
                } else if matches!(a.text.as_str(), "-o" | "+o" | "-O" | "+O") {
                    k += 1;
                } else if !(a.text.len() > 1 && a.text.starts_with(['-', '+'])) {
                    if !inline {
                        file = true;
                        break;
                    }
                    // The whole script comes from somewhere else.
                    let written = rest[k].iter().any(|p| matches!(p, Part::Lit { text, .. } if !text.trim().is_empty()));
                    if unknown && a.value.is_none() && !written {
                        return Some(DOUBT.to_string());
                    }
                    return self.script(a.value.as_ref().unwrap_or(&a.text), &mut s.clone(), risky, at.depth);
                }
                k += 1;
            }
            if inline || file {
                return None;
            }
            for token in extra {
                match token {
                    Token::Doc { body, .. } => return self.script(body, &mut s.clone(), risky, at.depth),
                    Token::Here(parts) => {
                        let word = self.expand(parts, s);
                        return self.script(&word.value.unwrap_or(word.text), &mut s.clone(), risky, at.depth);
                    }
                    _ => {}
                }
            }
            return unknown.then(|| DOUBT.to_string());
        }
        if is_interpreter(&name) {
            let flag = args.iter().position(|a| cluster(&a.text, "ce") && a.text.ends_with(['c', 'e']) || matches!(a.text.as_str(), "--eval" | "--print"));
            let mut code: Vec<String> = match flag {
                Some(at) => vec![args.get(at + 1).map(|a| a.text.clone()).unwrap_or_default()],
                None if name.ends_with("awk") => args.iter().map(|a| a.text.clone()).collect(),
                None => Vec::new(),
            };
            for token in extra {
                code.push(match token {
                    Token::Doc { body, .. } => body.clone(),
                    Token::Here(parts) => self.expand(parts, s).text,
                    _ => String::new(),
                });
            }
            let code = code.join("\n");
            if !says_git(&code) {
                return None;
            }
            let names_live = !self.live_root.is_empty() && code.contains(self.live_root);
            return if names_live { Some(DOUBT.to_string()) } else { self.doubt(s) };
        }
        if name == "find" {
            let mut k = 0;
            while k < args.len() {
                let flag = args[k].text.as_str();
                if !matches!(flag, "-exec" | "-execdir" | "-ok" | "-okdir") {
                    k += 1;
                    continue;
                }
                let mut end = k + 1;
                while end < args.len() && args[end].text != ";" && args[end].text != "+" {
                    end += 1;
                }
                if end == k + 1 {
                    k += 1;
                    continue;
                }
                let mut inner = s.clone();
                if flag.ends_with("dir") {
                    inner.dirs = union(&s.dirs, &[None]);
                }
                if let Some(reason) = self.call(&rest[k + 1..end], &[], env, &mut inner, at) {
                    return Some(reason);
                }
                k = end + 1;
            }
            return None;
        }
        if is_wrapper(&name) {
            let mut inner = s.clone();
            let mut passed = env.clone();
            let mut k = 0;
            while k < args.len() {
                let a = &args[k];
                let chdir = a.text.strip_prefix("--chdir=");
                if name == "env" && (a.text == "-C" || a.text == "--chdir" || chdir.is_some()) {
                    let value = match chdir {
                        Some(_) => a.value.as_deref().and_then(|v| v.strip_prefix("--chdir=")).map(str::to_string),
                        None => args.get(k + 1).and_then(|n| n.value.clone()),
                    };
                    let moved: Vec<Dir> = inner.dirs.iter().map(|d| joined(d.as_deref(), value.as_deref())).collect();
                    inner.dirs = union(&moved, &[]);
                    k += if chdir.is_some() { 1 } else { 2 };
                    continue;
                }
                if name == "env" && (a.text == "-S" || a.text == "--split-string") {
                    let text = args.get(k + 1).map(|n| n.text.clone()).unwrap_or_default();
                    return self.script(&text, &mut inner, risky, at.depth);
                }
                if let Some((key, value)) = self.assignment(rest[k], s) {
                    passed.insert(key, value);
                    k += 1;
                    continue;
                }
                let runs = match &a.value {
                    None => mentions_git(&a.text),
                    Some(value) => {
                        let word = base_name(value);
                        word == "git" || word == "eval" || is_shell(&word) || is_interpreter(&word)
                    }
                };
                if runs {
                    return self.call(&rest[k..], extra, &passed, &mut inner, at);
                }
                k += 1;
            }
        }
        None
    }

    fn assignment(&self, parts: &[Part], s: &Shell) -> Option<(String, Option<String>)> {
        let (name, head) = assigned_name(parts)?;
        let Some(Part::Lit { text, quoted }) = parts.first() else { return None };
        // The value is the word without `NAME=`.
        let first = Part::Lit { text: text[head..].to_string(), quoted: *quoted };
        let mut value = self.expand(std::slice::from_ref(&first), s).value;
        for part in &parts[1..] {
            let piece = self.expand(std::slice::from_ref(part), s).value;
            value = value.zip(piece).map(|(v, p)| v + &p);
        }
        Some((name, value))
    }

    fn exec(&self, words: &[&[Part]], extra: &[&Token], s: &mut Shell, before: &str, after: &str, depth: usize) -> Option<String> {
        fn substitutions<'t>(parts: &'t [Part], out: &mut Vec<&'t [Token]>) {
            for part in parts {
                match part {
                    Part::Sub { tokens, .. } => out.push(tokens),
                    Part::Odd { subs, .. } => out.extend(subs.iter().map(Vec::as_slice)),
                    _ => {}
                }
            }
        }
        let mut nested: Vec<&[Token]> = Vec::new();
        for word in words {
            substitutions(word, &mut nested);
        }
        for token in extra {
            match token {
                Token::Doc { subs, .. } => nested.extend(subs.iter().map(Vec::as_slice)),
                Token::Here(parts) | Token::Target(parts) => substitutions(parts, &mut nested),
                _ => {}
            }
        }
        for tokens in nested {
            let reason = if depth > 8 { self.doubt(s) } else { self.run(tokens, &mut s.clone(), depth + 1) };
            if reason.is_some() {
                return reason;
            }
        }
        let mut words = words;
        let mut branch = false;
        while let Some([Part::Lit { text, .. }]) = words.first().copied() {
            if !matches!(text.as_str(), "if" | "then" | "elif" | "else" | "fi" | "while" | "until" | "do" | "done" | "!" | "time" | "{" | "}" | "coproc") {
                break;
            }
            branch |= matches!(text.as_str(), "then" | "elif" | "else" | "do");
            words = &words[1..];
        }
        if words.first().is_some_and(|w| self.expand(w, s).text == "for") {
            if let Some(name) = words.get(1) {
                let name = self.expand(name, s).text;
                s.vars.insert(name, None);
            }
            return None;
        }
        let mut env = s.env.clone();
        let mut sets: Vec<(String, Option<String>)> = Vec::new();
        let mut k = 0;
        while k < words.len() {
            let Some((name, value)) = self.assignment(words[k], s) else { break };
            env.insert(name.clone(), value.clone());
            sets.push((name, value));
            k += 1;
        }
        if k >= words.len() {
            // An assignment that may not happen leaves the value unknown.
            let unsure = branch || matches!(before, "&&" | "||");
            for (name, value) in sets {
                s.vars.insert(name, if unsure { None } else { value });
            }
            return None;
        }
        self.call(&words[k..], extra, &env, s, At { before, after, branch, depth })
    }

    fn run(&self, tokens: &[Token], shell: &mut Shell, depth: usize) -> Option<String> {
        // A `( … )` works on a copy, dropped at its `)`.
        let mut inner: Vec<Shell> = Vec::new();
        let mut words: Vec<&[Part]> = Vec::new();
        let mut extra: Vec<&Token> = Vec::new();
        let mut before = "";
        for i in 0..=tokens.len() {
            let op = match tokens.get(i) {
                Some(Token::Word(parts)) => {
                    words.push(parts);
                    continue;
                }
                Some(Token::Op(op)) => op.as_str(),
                Some(token) => {
                    extra.push(token);
                    continue;
                }
                None => "",
            };
            if !words.is_empty() || !extra.is_empty() {
                let s = inner.last_mut().unwrap_or(shell);
                if let Some(reason) = self.exec(&words, &extra, s, before, op, depth) {
                    return Some(reason);
                }
                words.clear();
                extra.clear();
            }
            if op == "(" {
                let copy = inner.last().unwrap_or(shell).clone();
                inner.push(copy);
            } else if op == ")" && !inner.is_empty() {
                inner.pop();
            } else if matches!(op, ";" | "\n" | "||" | "&" | ";;") {
                let s = inner.last_mut().unwrap_or(shell);
                s.dirs = union(&s.dirs, &s.back);
                s.back.clear();
            }
            before = op;
        }
        None
    }
}

/// Why `command` must not run in `cwd`. With `only_root`, only the folder at that
/// path is live; `live_root` is the production checkout, held to the stricter rules.
pub fn evaluate(command: &str, cwd: &str, only_root: Option<&str>, live_root: Option<&str>, git: GuardGit) -> Option<String> {
    let only_root = only_root.filter(|r| !r.is_empty());
    let guard = Guard {
        only: only_root.is_some(),
        live_root: only_root.or(live_root).unwrap_or_default(),
        names_git: mentions_git(command),
        home: home(),
        git,
    };
    let tmp = std::env::var("TMPDIR").ok().filter(|t| !t.is_empty()).unwrap_or_else(|| "/tmp".into());
    let vars = [("HOME", guard.home.clone()), ("PWD", cwd.to_string()), ("TMPDIR", tmp)].into_iter().map(|(k, v)| (k.to_string(), Some(v))).collect();
    let mut shell = Shell { dirs: vec![Some(cwd.to_string())], back: Vec::new(), stack: Vec::new(), vars, env: Vars::new() };
    guard.run(&lex(command), &mut shell, 0)
}
