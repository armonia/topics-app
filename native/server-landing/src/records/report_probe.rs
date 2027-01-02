//! The repository, seen by the delivery-report checks
//! (`server/services/deliveryReportProbe.ts`).
//!
//! Every call is best-effort: these checks annotate a delivery, so a git that is
//! slow, absent or in a strange state degrades into "could not be asked", which
//! never becomes an accusation. Git is asked in `prepare` only; the answers it
//! returns never run git again.

use std::collections::{HashMap, HashSet};
use std::path::{is_separator, Component, Path, PathBuf, MAIN_SEPARATOR, MAIN_SEPARATOR_STR};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use regex::Regex;

use super::report_checks::{extract_claims, git_questions, is_js_space, pattern, Claim, OffMain, RepoProbe};
use crate::ports::{Command, Runner};

/// How long a git answer stays fresh.
const TRACKED_TTL: Duration = Duration::from_secs(30);
const MAX_SHA_ROOTS: usize = 48;
const MAX_ROOT_CANDIDATES: usize = 64;
const GIT_LOOKUP_TIMEOUT: Duration = Duration::from_millis(1_500);
const GIT_SLOW_TIMEOUT: Duration = Duration::from_secs(20);
const SHA_LOOKUP_CONCURRENCY: usize = 4;
const DISCOVERED_ROOT_TTL: Duration = Duration::from_secs(5 * 60);
/// Refs that stand for "main" in a repository.
const DEFAULT_REFS: [&str; 5] = ["origin/HEAD", "main", "master", "origin/main", "origin/master"];

struct Patterns {
    /// The `(?<![\w:/])` and `(?!\/)` around a leading `/` are checked by hand.
    reported_path: Regex,
    ignore_rule: Regex,
}

static PATTERNS: LazyLock<Patterns> = LazyLock::new(|| Patterns {
    reported_path: pattern(r#"(?:~/|/)[^{S}`"'()<>{}\[\],;]+|(?:[0-9A-Za-z_.\-]+/)+[0-9A-Za-z_.\-]+"#),
    ignore_rule: pattern(r":[0-9]+:([^\t]*)\t"),
});

#[derive(Clone, Debug, Default)]
pub struct SearchContext {
    /// Additional repository directories known to the server.
    pub known_roots: Vec<String>,
    /// Home used when a report names a path with `~` or a home-relative path.
    pub home: Option<PathBuf>,
    /// Task and topic ids of the board: a token inside one is a card citation.
    pub known_ids: HashSet<String>,
}

// ---- paths, as `node:path` writes them ---------------------------------------

/// Lexical normalization: no `.`, `..` collapsed, no trailing separator.
fn normalize(path: &str) -> String {
    let mut parts: Vec<Component<'_>> = Vec::new();
    for part in Path::new(path).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => match parts.last() {
                Some(Component::Normal(_)) => {
                    parts.pop();
                }
                Some(Component::RootDir | Component::Prefix(_)) => {}
                _ => parts.push(part),
            },
            _ => parts.push(part),
        }
    }
    if parts.is_empty() {
        return ".".to_string();
    }
    parts.iter().collect::<PathBuf>().to_string_lossy().into_owned()
}

fn is_absolute(path: &str) -> bool {
    Path::new(path).has_root()
}

/// `join`: an absolute second part is appended, not taken as a new root.
fn join(base: &str, part: &str) -> String {
    match (base.is_empty(), part.is_empty()) {
        (true, _) => normalize(part),
        (_, true) => normalize(base),
        _ => normalize(&format!("{base}{MAIN_SEPARATOR}{part}")),
    }
}

/// `resolve(base, path)`; a relative `base` starts at the working directory.
fn resolve_from(base: &str, path: &str) -> String {
    let joined = if is_absolute(path) { normalize(path) } else { join(base, path) };
    if is_absolute(&joined) {
        return joined;
    }
    let cwd = std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default();
    join(&cwd, &joined)
}

fn resolve(path: &str) -> String {
    resolve_from("", path)
}

fn basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches(is_separator);
    trimmed.rsplit(is_separator).next().unwrap_or(trimmed)
}

fn dirname(path: &str) -> String {
    if path.is_empty() {
        return ".".to_string();
    }
    let trimmed = path.trim_end_matches(is_separator);
    if trimmed.is_empty() {
        return MAIN_SEPARATOR_STR.to_string();
    }
    match trimmed.rfind(is_separator) {
        None => ".".to_string(),
        Some(0) => MAIN_SEPARATOR_STR.to_string(),
        Some(i) => trimmed[..i].to_string(),
    }
}

fn exists(path: &str) -> bool {
    Path::new(path).exists()
}

fn home_dir() -> String {
    #[allow(deprecated)]
    let home = std::env::home_dir();
    home.map(|h| h.to_string_lossy().into_owned()).unwrap_or_default()
}

fn real_path(path: &str) -> String {
    match std::fs::canonicalize(path) {
        Ok(real) => {
            let real = real.to_string_lossy();
            // Windows answers in the verbatim form, `realpathSync` does not.
            real.strip_prefix(r"\\?\").unwrap_or(&real).to_string()
        }
        Err(_) => path.to_string(),
    }
}

// ---- reading the report ------------------------------------------------------

#[derive(Debug, PartialEq, Eq)]
struct ReportPath {
    path: String,
    /// In UTF-16 units, as every position here.
    start: usize,
}

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn unit_char(unit: u16) -> Option<char> {
    char::from_u32(u32::from(unit))
}

fn is_space_unit(unit: u16) -> bool {
    unit_char(unit).is_some_and(is_js_space)
}

/// Absolute and relative paths named by a report, each at its first mention.
fn report_paths(report: &str) -> (Vec<ReportPath>, Vec<ReportPath>) {
    let (mut absolute, mut relative) = (Vec::new(), Vec::new());
    let mut seen = HashSet::new();
    let (mut from, mut counted, mut offset) = (0, 0, 0);
    while let Some(m) = PATTERNS.reported_path.find_at(report, from) {
        let text = m.as_str();
        if text.starts_with('/') {
            let before = report[..m.start()].bytes().last();
            let glued = before.is_some_and(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'/'));
            if glued || text.as_bytes().get(1) == Some(&b'/') {
                from = m.start() + 1;
                continue;
            }
        }
        from = m.end();
        let path = text
            .trim_end_matches(['.', ',', ';', ':', '!', '?'])
            .trim_end_matches([')', ']', '}', '>']);
        if path.is_empty() || path.contains("://") {
            continue;
        }
        offset += report[counted..m.start()].encode_utf16().count();
        counted = m.start();
        if seen.insert(path.to_string()) {
            let list = if path.starts_with("~/") || is_absolute(path) { &mut absolute } else { &mut relative };
            list.push(ReportPath { path: path.to_string(), start: offset });
        }
    }
    (absolute, relative)
}

fn find_units(haystack: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    let last = haystack.len().checked_sub(needle.len())?;
    (from..=last).find(|&i| haystack[i..i + needle.len()] == *needle)
}

/// The `/i` of JavaScript without `u`: simple upper case, and nothing outside
/// ASCII ever folds into it.
fn fold(unit: u16) -> u16 {
    let Some(c) = unit_char(unit) else { return unit };
    let mut upper = c.to_uppercase();
    match (upper.next(), upper.next()) {
        (Some(u), None) if u.len_utf16() == 1 && !(u32::from(c) >= 128 && u32::from(u) < 128) => u as u16,
        _ => unit,
    }
}

/// Where the report names a root: by full path, else by its folder name.
fn root_mention(report: &[u16], root: &str) -> Option<usize> {
    let name = basename(root);
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }
    let name = units(name);
    let full = units(root);
    if let Some(at) = find_units(report, &full, 0) {
        return Some((at + full.len()).saturating_sub(name.len()));
    }
    let opens = |u: u16| is_space_unit(u) || unit_char(u).is_some_and(|c| "/\\`'\"(".contains(c));
    let closes = |u: u16| is_space_unit(u) || unit_char(u).is_some_and(|c| "/\\`'\":,;.)".contains(c));
    let folded: Vec<u16> = name.iter().map(|&u| fold(u)).collect();
    (0..=report.len().checked_sub(name.len())?).find(|&at| {
        (at == 0 || opens(report[at - 1]))
            && report.get(at + name.len()).is_none_or(|&u| closes(u))
            && report[at..at + name.len()].iter().map(|&u| fold(u)).eq(folded.iter().copied())
    })
}

/// `name/sub/path` after the mention of a root: the `sub/path` part.
fn nested_after(report: &[u16], root: &str, mention: usize) -> Option<String> {
    let after = mention + basename(root).encode_utf16().count();
    let rest = report.get(after..)?.strip_prefix(&[u16::from(b'/')])?;
    let end = rest
        .iter()
        .position(|&u| is_space_unit(u) || unit_char(u).is_some_and(|c| "`\"'()<>{}[],;".contains(c)))
        .unwrap_or(rest.len());
    let suffix = String::from_utf16_lossy(&rest[..end]);
    let path = suffix
        .trim_end_matches(['.', ',', ';', ':', '!', '?'])
        .trim_end_matches([')', ']', '}', '>']);
    (!path.is_empty()).then(|| path.to_string())
}

/// Every occurrence of every sha, grouped by sha in the order given. Positions
/// are those of the lower-cased text, as in Bun.
fn sha_positions(report: &str, shas: &[String]) -> Vec<(String, usize)> {
    let lower = units(&report.to_lowercase());
    let mut out = Vec::new();
    for sha in shas {
        let needle = units(&sha.to_lowercase());
        let mut from = 0;
        while !needle.is_empty() {
            let Some(at) = find_units(&lower, &needle, from) else { break };
            out.push((sha.clone(), at));
            from = at + needle.len();
        }
    }
    out
}

/// The shas of the sentence, else of the paragraph, around a mention.
fn shas_for_mention(report: &[u16], position: usize, positions: &[(String, usize)]) -> HashSet<String> {
    let ends_sentence = |i: usize| match unit_char(report[i]) {
        Some('!' | '?' | ';' | '\n') => true,
        Some('.') => report.get(i + 1).is_none_or(|&u| is_space_unit(u)),
        _ => false,
    };
    let at = position.min(report.len());
    let start = (0..at).rev().find(|&i| ends_sentence(i)).map_or(0, |i| i + 1);
    let end = (at..report.len()).find(|&i| ends_sentence(i)).unwrap_or(report.len());
    let same: HashSet<String> =
        positions.iter().filter(|p| p.1 >= start && p.1 < end).map(|p| p.0.clone()).collect();
    if !same.is_empty() {
        return same;
    }
    let blank = |i: usize| report.get(i..i + 2) == Some(&[u16::from(b'\n'), u16::from(b'\n')]);
    // With no blank line before, Bun's `lastIndexOf(..) + 2` gives 1, not 0.
    let from = (0..=at).rev().find(|&i| blank(i)).map_or(1, |i| i + 2);
    let to = (at..report.len()).find(|&i| blank(i)).unwrap_or(report.len());
    let paragraph: Vec<&(String, usize)> = positions.iter().filter(|p| p.1 >= from && p.1 < to).collect();
    // The last one before the mention in list order (by sha, not by position).
    let chosen = paragraph.iter().rev().find(|p| p.1 < position).or_else(|| paragraph.first());
    chosen.map(|p| p.0.clone()).into_iter().collect()
}

// ---- roots -------------------------------------------------------------------

fn nearest_existing_directory(path: &str) -> Option<String> {
    let mut current = resolve(path);
    for _ in 0..12 {
        match std::fs::metadata(&current) {
            Ok(found) if found.is_dir() => return Some(current),
            Ok(_) => current = dirname(&current),
            Err(_) => {
                let parent = dirname(&current);
                if parent == current {
                    return None;
                }
                current = parent;
            }
        }
    }
    None
}

fn has_git_marker(path: &str) -> bool {
    let mut current = resolve(path);
    for _ in 0..12 {
        if exists(&join(&current, ".git")) {
            return true;
        }
        let parent = dirname(&current);
        if parent == current {
            return false;
        }
        current = parent;
    }
    false
}

/// A path inside `.git` stands for its repository.
fn normalize_candidate(path: &str) -> String {
    let resolved = resolve(path);
    let parts: Vec<&str> = resolved.split(MAIN_SEPARATOR).collect();
    match parts.iter().position(|p| *p == ".git") {
        Some(at) if at > 0 => {
            let root = parts[..at].join(MAIN_SEPARATOR_STR);
            if root.is_empty() { MAIN_SEPARATOR_STR.to_string() } else { root }
        }
        _ => resolved,
    }
}

fn with_separator(path: &str) -> String {
    if path.ends_with(MAIN_SEPARATOR) { path.to_string() } else { format!("{path}{MAIN_SEPARATOR}") }
}

fn is_within(path: &str, root: &str) -> bool {
    let (target, base) = (resolve(path), resolve(root));
    target == base || target.starts_with(&with_separator(&base))
}

fn display_root(root: &str, home: &str) -> String {
    if root == home {
        return "~".to_string();
    }
    match root.strip_prefix(&with_separator(home)) {
        Some(rest) => format!("~/{rest}"),
        None => root.to_string(),
    }
}

#[derive(Default)]
struct Candidate {
    path: String,
    cited: bool,
    expected: bool,
    card_root: bool,
    git_marker: bool,
    shas: HashSet<String>,
}

struct Candidates<'a> {
    home: &'a str,
    list: Vec<Candidate>,
    by_path: HashMap<String, usize>,
}

impl Candidates<'_> {
    /// `report` is true when a report names the path, `expected` when it is under a known root.
    fn add(&mut self, path: &str, report: bool, expected: bool, exact: bool, card_root: bool, shas: &HashSet<String>) {
        let normalized = normalize_candidate(path);
        let dir = if exact { normalized } else { nearest_existing_directory(&normalized).unwrap_or(normalized) };
        let key = resolve(&dir);
        // A missing path falls back to its nearest folder; the bare home is no
        // repository and would make every sha unverifiable there.
        if !exact && key == resolve(self.home) && !has_git_marker(&dir) {
            return;
        }
        let index = *self.by_path.entry(key.clone()).or_insert_with(|| {
            self.list.push(Candidate { path: key, git_marker: has_git_marker(&dir), ..Candidate::default() });
            self.list.len() - 1
        });
        let Some(hit) = self.list.get_mut(index) else { return };
        hit.cited |= report;
        hit.expected |= report && expected;
        hit.shas.extend(shas.iter().cloned());
        hit.card_root |= card_root;
    }
}

// ---- git ---------------------------------------------------------------------

/// "git answered" and "git could not be asked" are different things.
#[derive(Debug, PartialEq, Eq)]
enum Git {
    Out(String),
    Exit(i32, String),
    Unasked,
}

fn git(runner: &dyn Runner, args: &[&str], timeout: Duration, cwd: &str) -> Git {
    // A missing directory is a program that cannot start, not an exit 1.
    if !Path::new(cwd).is_dir() {
        return Git::Unasked;
    }
    let mut argv = vec!["git"];
    argv.extend_from_slice(args);
    let out = runner.run(&Command { argv: &argv, cwd: Some(cwd), timeout, ..Command::default() });
    match out.code {
        0 => Git::Out(out.stdout),
        124 => Git::Unasked,
        // The runner also says 1 when the program could not start, and 1 is a
        // real answer of `merge-base` and `check-ignore`: see whether git runs.
        1 => {
            let version = Command { argv: &["git", "--version"], cwd: Some(cwd), timeout, ..Command::default() };
            if runner.run(&version).code == 0 { Git::Exit(1, out.stderr) } else { Git::Unasked }
        }
        code => Git::Exit(code, out.stderr),
    }
}

/// Runs `question` on every item at once, answers in the order of the items.
fn together<T: Sync, R: Send>(items: &[T], question: impl Fn(&T) -> R + Sync) -> Vec<R> {
    std::thread::scope(|scope| {
        let question = &question;
        let threads: Vec<_> = items.iter().map(|item| scope.spawn(move || question(item))).collect();
        threads.into_iter().map(|t| t.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic))).collect()
    })
}

/// The branches holding `sha` when it is off the default branch of `root`;
/// `None` when it is on main or git cannot say.
fn off_default_branch(runner: &dyn Runner, root: &str, sha: &str) -> Option<Vec<String>> {
    let mut resolved = 0;
    for default in DEFAULT_REFS {
        let commit = format!("{default}^{{commit}}");
        let found = git(runner, &["rev-parse", "--verify", "--quiet", &commit], GIT_LOOKUP_TIMEOUT, root);
        if !matches!(found, Git::Out(_)) {
            continue;
        }
        resolved += 1;
        match git(runner, &["merge-base", "--is-ancestor", sha, default], GIT_LOOKUP_TIMEOUT, root) {
            Git::Exit(1, _) => {}
            // On main, or not an answer.
            _ => return None,
        }
    }
    if resolved == 0 {
        return None;
    }
    let args = ["branch", "-a", "--contains", sha, "--format=%(refname:short)"];
    let branches = match git(runner, &args, GIT_LOOKUP_TIMEOUT, root) {
        Git::Out(out) => out
            .split('\n')
            .map(|line| line.trim_matches(is_js_space).to_string())
            .filter(|line| !line.is_empty())
            .take(3)
            .collect(),
        _ => Vec::new(),
    };
    Some(branches)
}

/// Is the branch holding `sha` one nobody else can see? `true` only when every
/// question was answered: origin lists none of the holding branches and none has
/// a pull request. A silent origin, a silent GitHub, a commit on no branch or a
/// copy on another remote all answer `false`: nothing is blocked on a doubt.
fn never_published(runner: &dyn Runner, root: &str, sha: &str) -> bool {
    let contains = format!("--contains={sha}");
    let args = ["for-each-ref", &contains, "--format=%(refname)", "refs/heads", "refs/remotes"];
    let Git::Out(refs) = git(runner, &args, GIT_LOOKUP_TIMEOUT, root) else { return false };
    let mut names: Vec<&str> = Vec::new();
    for full in refs.split('\n').map(|line| line.trim_matches(is_js_space)).filter(|line| !line.is_empty()) {
        let Some(name) = full.strip_prefix("refs/heads/").or_else(|| full.strip_prefix("refs/remotes/origin/")) else { return false };
        if name != "HEAD" && !names.contains(&name) {
            names.push(name);
        }
    }
    if names.is_empty() {
        return false;
    }
    let heads: Vec<String> = names.iter().map(|name| format!("refs/heads/{name}")).collect();
    let mut args = vec!["ls-remote", "--heads", "origin"];
    args.extend(heads.iter().map(String::as_str));
    match git(runner, &args, GIT_SLOW_TIMEOUT, root) {
        Git::Out(out) if out.trim().is_empty() => {}
        _ => return false,
    }
    names.iter().all(|name| {
        let argv = ["gh", "pr", "list", "--head", name, "--state", "all", "--json", "number", "--limit", "1"];
        let out = runner.run(&Command { argv: &argv, cwd: Some(root), timeout: GIT_SLOW_TIMEOUT, ..Command::default() });
        out.code == 0 && out.stdout.trim() == "[]"
    })
}

/// A named branch that only this machine has, with the repository that holds it, in the
/// folders the card works in. Nothing is said when the card's own checkout `own` has work
/// of its own, when it holds the branch itself, or when git or GitHub do not answer.
pub(super) fn unpublished_branch(runner: &dyn Runner, own: &str, work_dirs: &[String], names: &[String]) -> Option<(String, String)> {
    if off_default_branch(runner, own, "HEAD").is_some() {
        return None;
    }
    let tip = |root: &str, name: &str| match git(runner, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{name}")], GIT_LOOKUP_TIMEOUT, root) {
        Git::Out(sha) => Some(sha.trim().to_string()),
        _ => None,
    };
    let hidden = |root: &str, name: &str| {
        tip(root, name).is_some_and(|sha| tip(own, name).is_none() && off_default_branch(runner, root, &sha).is_some() && never_published(runner, root, &sha))
    };
    let held = work_dirs.iter().flat_map(|root| names.iter().map(move |name| (root, name)));
    held.into_iter().find(|(root, name)| hidden(root, name)).map(|(root, name)| (name.clone(), display_root(root, &home_dir())))
}

/// Only an ignore rule whose last segment is the cited name counts, and the
/// folder has to exist.
fn ignored_by_name(runner: &dyn Runner, root: &str, citation: &str) -> bool {
    if !exists(&join(root, &dirname(citation))) {
        return false;
    }
    let args = ["check-ignore", "--no-index", "-v", "--", citation];
    let Git::Out(out) = git(runner, &args, GIT_LOOKUP_TIMEOUT, root) else { return false };
    let rule = PATTERNS.ignore_rule.captures(&out).and_then(|c| c.get(1)).map_or("", |m| m.as_str());
    !rule.starts_with('!') && rule.rsplit('/').next() == Some(basename(citation))
}

/// `MEMORY.md` and friends live under `~/.claude`, outside every repository.
fn in_agent_home(citation: &str, home: &str) -> bool {
    let base = join(home, ".claude");
    let projects = join(&base, "projects");
    let mut folders = vec![base.clone()];
    if let Ok(entries) = std::fs::read_dir(&projects) {
        for entry in entries.flatten() {
            let project = join(&projects, &entry.file_name().to_string_lossy());
            folders.push(join(&project, "memory"));
            folders.push(project);
        }
    }
    folders.iter().any(|folder| exists(&join(folder, citation)))
}

/// A cited path as the file system reads it.
fn on_disk(path: &str, root: &str, home: &str) -> String {
    match path.strip_prefix("~/") {
        Some(rest) => join(home, rest),
        None => resolve_from(root, path),
    }
}

fn read_text(path: &str) -> Option<String> {
    std::fs::read(path).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

// ---- answers -----------------------------------------------------------------

/// What the checks read: the answers `prepare` gathered, and "no accusation"
/// for anything it was not asked. Never git.
#[derive(Clone, Debug, Default)]
pub struct Answers {
    root: String,
    home: String,
    shas: HashMap<String, bool>,
    symbols: HashMap<String, bool>,
    files: Option<Arc<Vec<String>>>,
    locations: HashMap<String, Vec<String>>,
    unverifiable: HashMap<String, Vec<String>>,
    off_main: HashMap<String, OffMain>,
    ignored: HashSet<String>,
}

impl Answers {
    fn migrations_dir(&self) -> String {
        let current = join(&join(&join(&self.root, "runtime"), "db"), "migrations");
        // A card worktree from before the move keeps them under `server/`.
        if std::path::Path::new(&current).is_dir() {
            current
        } else {
            join(&join(&join(&self.root, "server"), "db"), "migrations")
        }
    }
}

impl RepoProbe for Answers {
    fn sha_exists(&self, sha: &str) -> bool {
        self.shas.get(sha).copied().unwrap_or(true)
    }

    fn sha_off_main(&self, sha: &str) -> Option<OffMain> {
        self.off_main.get(sha).cloned()
    }

    fn sha_search_locations(&self, sha: &str) -> Vec<String> {
        self.locations.get(sha).cloned().unwrap_or_default()
    }

    fn sha_search_unverifiable_locations(&self, sha: &str) -> Vec<String> {
        self.unverifiable.get(sha).cloned().unwrap_or_default()
    }

    fn symbol_in_history(&self, name: &str) -> bool {
        self.symbols.get(name).copied().unwrap_or(true)
    }

    fn file_matches(&self, citation: &str) -> bool {
        let c = citation.strip_prefix("./").or_else(|| citation.strip_prefix('/')).unwrap_or(citation);
        // No list means git could not answer: accusing every path would be wrong.
        let Some(files) = self.files.as_ref().filter(|f| !f.is_empty()) else { return true };
        let suffix = format!("/{c}");
        if files.iter().any(|f| f == c || f.ends_with(&suffix)) {
            return true;
        }
        if exists(&on_disk(citation, &self.root, &self.home)) || self.ignored.contains(citation) {
            return true;
        }
        !citation.starts_with("~/") && !is_absolute(citation) && in_agent_home(c, &self.home)
    }

    fn migrations(&self) -> Vec<String> {
        let Ok(entries) = std::fs::read_dir(self.migrations_dir()) else { return Vec::new() };
        entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect()
    }

    fn read_migration(&self, name: &str) -> String {
        read_text(&join(&self.migrations_dir(), name)).unwrap_or_default()
    }

    fn read_line(&self, path: &str, line: u64) -> Option<String> {
        let index = usize::try_from(line.checked_sub(1)?).ok()?;
        read_text(&on_disk(path, &self.root, &self.home))?.split('\n').nth(index).map(str::to_string)
    }
}

// ---- the probe ---------------------------------------------------------------

#[derive(Default)]
struct State {
    discovered: Vec<(String, Instant)>,
    /// `None` = could not be asked; cached like any answer.
    answers: HashMap<String, (Option<bool>, Instant)>,
    tracked: Option<(Arc<Vec<String>>, Instant)>,
}

/// One probe per repository: the one the report talks about.
pub struct GitProbe {
    root: String,
    state: Mutex<State>,
}

/// The process-wide probe of a repository.
pub fn probe_for_root(root: &Path) -> Arc<GitProbe> {
    static PROBES: LazyLock<Mutex<HashMap<PathBuf, Arc<GitProbe>>>> = LazyLock::new(Mutex::default);
    let mut probes = PROBES.lock().unwrap_or_else(PoisonError::into_inner);
    // Keyed by the exact string, as the Bun map.
    let key = PathBuf::from(root.as_os_str());
    Arc::clone(probes.entry(key).or_insert_with(|| {
        Arc::new(GitProbe { root: root.to_string_lossy().into_owned(), state: Mutex::default() })
    }))
}

impl GitProbe {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn remember_root(&self, root: &str) {
        let mut state = self.state();
        state.discovered.retain(|(known, _)| known != root);
        state.discovered.push((root.to_string(), Instant::now()));
        let extra = state.discovered.len().saturating_sub(MAX_SHA_ROOTS);
        state.discovered.drain(..extra);
    }

    /// Most recently seen first.
    fn recent_roots(&self) -> Vec<String> {
        let mut state = self.state();
        state.discovered.retain(|(root, at)| at.elapsed() < DISCOVERED_ROOT_TTL && exists(root));
        state.discovered.iter().rev().map(|(root, _)| root.clone()).collect()
    }

    fn ask(&self, key: String, question: impl FnOnce() -> Option<bool>) -> Option<bool> {
        if let Some((answer, at)) = self.state().answers.get(&key) {
            if at.elapsed() < TRACKED_TTL {
                return *answer;
            }
        }
        let answer = question();
        self.state().answers.insert(key, (answer, Instant::now()));
        answer
    }

    /// `git log` exits 0 with empty output when nothing matches, so the answer is
    /// in the text; a non-zero exit is no answer, and no answer means "yes".
    fn symbol_in_history(&self, runner: &dyn Runner, name: &str) -> bool {
        self.ask(format!("sym:{}:{name}", self.root), || {
            match git(runner, &["log", "--all", "-S", name, "--format=%h", "-1"], GIT_SLOW_TIMEOUT, &self.root) {
                Git::Out(out) => Some(!out.trim_matches(is_js_space).is_empty()),
                _ => None,
            }
        })
        .unwrap_or(true)
    }

    fn tracked_files(&self, runner: &dyn Runner) -> Arc<Vec<String>> {
        if let Some((files, at)) = &self.state().tracked {
            if at.elapsed() < TRACKED_TTL {
                return Arc::clone(files);
            }
        }
        let files: Vec<String> = match git(runner, &["ls-files"], GIT_SLOW_TIMEOUT, &self.root) {
            Git::Out(out) => out.split('\n').filter(|l| !l.is_empty()).map(str::to_string).collect(),
            _ => Vec::new(),
        };
        let files = Arc::new(files);
        self.state().tracked = Some((Arc::clone(&files), Instant::now()));
        files
    }

    fn blank(&self, home: &str) -> Answers {
        Answers { root: self.root.clone(), home: home.to_string(), ..Answers::default() }
    }

    /// The probe before `prepare`: no accusation, but migrations and lines are read.
    pub fn unasked(&self) -> Answers {
        self.blank(&home_dir())
    }

    /// Asks git everything `check_report` will ask about these reports.
    pub fn prepare(&self, runner: &dyn Runner, reports: &[String], context: &SearchContext) -> Answers {
        let known_ids = Some(&context.known_ids);
        let configured = context.home.as_ref().map_or_else(home_dir, |h| h.to_string_lossy().into_owned());
        let home = real_path(&resolve(&configured));
        let mut answers = self.blank(&home);
        let questions: Vec<_> = reports.iter().map(|r| git_questions(r, known_ids)).collect();

        let mut host_roots: Vec<String> = Vec::new();
        for root in context.known_roots.iter().filter(|p| is_absolute(p)) {
            let root = resolve(root);
            if !host_roots.contains(&root) {
                host_roots.push(root);
            }
        }
        let mut known_roots: Vec<String> =
            host_roots.iter().filter(|r| exists(&join(r, ".git"))).cloned().collect();
        for root in self.recent_roots() {
            if !known_roots.contains(&root) {
                known_roots.push(root);
            }
        }
        let expected = |path: &str| host_roots.iter().any(|root| is_within(path, root));

        let mut all_shas: Vec<String> = Vec::new();
        for sha in questions.iter().flat_map(|q| &q.shas) {
            if !all_shas.contains(sha) {
                all_shas.push(sha.clone());
            }
        }

        let mut found = Candidates { home: &home, list: Vec::new(), by_path: HashMap::new() };
        for (report, question) in reports.iter().zip(&questions) {
            let positions = sha_positions(report, &question.shas);
            let text = units(report);
            let (absolute, relative) = report_paths(report);
            for mention in &absolute {
                let path = match mention.path.strip_prefix("~/") {
                    Some(rest) => join(&home, rest),
                    None => mention.path.clone(),
                };
                let shas = shas_for_mention(&text, mention.start, &positions);
                found.add(&path, true, expected(&path), false, false, &shas);
            }
            for mention in &relative {
                let shas = shas_for_mention(&text, mention.start, &positions);
                for path in [join(&home, &mention.path), join(&self.root, &mention.path)] {
                    found.add(&path, true, expected(&path), false, false, &shas);
                }
            }
            for root in &known_roots {
                let Some(mention) = root_mention(&text, root) else { continue };
                let shas = shas_for_mention(&text, mention, &positions);
                found.add(root, true, true, true, false, &shas);
                if let Some(nested) = nested_after(&text, root, mention) {
                    found.add(&join(root, &nested), true, true, false, false, &shas);
                }
            }
        }
        found.add(&self.root, false, false, true, true, &all_shas.iter().cloned().collect());
        for root in &known_roots {
            found.add(root, false, false, true, false, &HashSet::new());
        }

        // Cited repositories first, then the card's, then the rest; capped.
        let candidates = found.list;
        let card = candidates.iter().position(|c| c.card_root);
        let pick = |test: &dyn Fn(&Candidate) -> bool| -> Vec<usize> {
            (0..candidates.len()).filter(|&i| test(&candidates[i])).collect()
        };
        let mut ordered = pick(&|c| c.cited && !c.card_root && (c.expected || c.git_marker));
        ordered.extend(card);
        ordered.extend(pick(&|c| !c.cited && !c.card_root));
        ordered.extend(pick(&|c| c.cited && !c.card_root && !c.expected && !c.git_marker));
        ordered.truncate(MAX_ROOT_CANDIDATES);
        if let (Some(card), false) = (card, card.is_some_and(|c| ordered.contains(&c))) {
            if let Some(last) = ordered.last_mut() {
                *last = card;
            }
        }

        let mut unknown: HashMap<String, Vec<String>> = HashMap::new();
        let mark = |unknown: &mut HashMap<String, Vec<String>>, shas: &HashSet<String>, location: &str| {
            for sha in shas {
                let list = unknown.entry(sha.clone()).or_default();
                if !list.iter().any(|l| l == location) {
                    list.push(location.to_string());
                }
            }
        };
        let chosen: HashSet<usize> = ordered.iter().copied().collect();
        for (i, c) in candidates.iter().enumerate() {
            if !chosen.contains(&i) && (c.git_marker || c.expected || c.card_root) {
                mark(&mut unknown, &c.shas, &display_root(&c.path, &home));
            }
        }

        let selected: Vec<&Candidate> = ordered.iter().map(|&i| &candidates[i]).collect();
        let mut git_roots: Vec<String> = Vec::new();
        let mut root_shas: HashMap<String, HashSet<String>> = HashMap::new();
        let mut card_git_root: Option<String> = None;
        // The card folder is certainly no repository (a board on a plain folder).
        let mut plain_card = false;
        for batch in selected.chunks(SHA_LOOKUP_CONCURRENCY) {
            let tops = together(batch, |c| {
                git(runner, &["-C", &c.path, "rev-parse", "--show-toplevel"], GIT_LOOKUP_TIMEOUT, &self.root)
            });
            for (candidate, answer) in batch.iter().zip(tops) {
                let unresolved = match answer {
                    Git::Out(out) => {
                        let root = resolve(out.trim_matches(is_js_space));
                        if !git_roots.contains(&root) {
                            git_roots.push(root.clone());
                        }
                        self.remember_root(&root);
                        root_shas.entry(root.clone()).or_default().extend(candidate.shas.iter().cloned());
                        if candidate.card_root {
                            card_git_root = Some(root);
                        }
                        continue;
                    }
                    Git::Exit(_, stderr) => !stderr.to_lowercase().contains("not a git repository"),
                    Git::Unasked => true,
                };
                // Git answered, and no `.git` sits above (a broken worktree has one):
                // a plain folder of the card can hold no commit, so it hides none.
                if !unresolved && !candidate.git_marker && is_within(&candidate.path, &self.root) {
                    plain_card |= candidate.card_root;
                    continue;
                }
                if candidate.card_root || candidate.expected || (unresolved && candidate.git_marker) {
                    mark(&mut unknown, &candidate.shas, &display_root(&candidate.path, &home));
                }
            }
        }

        let card_git_root = card_git_root.as_deref();
        let search_sha = |sha: &str, answers: &mut Answers| {
            let mut found = false;
            let mut searched: Vec<String> = Vec::new();
            let mut found_in: Vec<&str> = Vec::new();
            let mut in_card: Option<bool> = None;
            let mut unanswered = false;
            let is_required = |root: &str| {
                card_git_root == Some(root) || root_shas.get(root).is_some_and(|s| s.contains(sha))
            };
            let mut incomplete: Vec<String> = unknown.get(sha).cloned().unwrap_or_default();
            let note = |list: &mut Vec<String>, root: &str| {
                let shown = display_root(root, &home);
                if !list.contains(&shown) {
                    list.push(shown);
                }
            };
            let (required, optional): (Vec<&str>, Vec<&str>) =
                git_roots.iter().map(String::as_str).partition(|r| is_required(r));
            let (required_now, required_left) = required.split_at(required.len().min(MAX_SHA_ROOTS));
            for root in required_left {
                note(&mut incomplete, root);
            }
            let optional_now = &optional[..optional.len().min(MAX_SHA_ROOTS - required_now.len())];
            for (roots, stop_when_found) in [(required_now, false), (optional_now, true)] {
                for batch in roots.chunks(SHA_LOOKUP_CONCURRENCY) {
                    if stop_when_found && found {
                        break;
                    }
                    let results = together(batch, |root| {
                        self.ask(format!("sha:{root}:{sha}"), || {
                            let commit = format!("{sha}^{{commit}}");
                            match git(runner, &["cat-file", "-e", &commit], GIT_LOOKUP_TIMEOUT, root) {
                                Git::Out(_) => Some(true),
                                Git::Exit(..) => Some(false),
                                Git::Unasked => None,
                            }
                        })
                    });
                    for (&root, answer) in batch.iter().zip(results) {
                        searched.push(display_root(root, &home));
                        if card_git_root == Some(root) {
                            in_card = answer;
                        }
                        if answer == Some(true) {
                            found = true;
                            found_in.push(root);
                        } else if answer.is_none() {
                            unanswered = true;
                            if is_required(root) {
                                note(&mut incomplete, root);
                            }
                        }
                    }
                }
            }
            answers.shas.insert(sha.to_string(), found);
            // With no repository of its own, a plain card folder is answered by
            // the others: only if there are some and every one of them said no.
            let others_said_no = plain_card && !searched.is_empty() && !unanswered;
            answers.locations.insert(sha.to_string(), searched);
            if !found && required.is_empty() && incomplete.is_empty() && !others_said_no {
                note(&mut incomplete, card_git_root.unwrap_or(&self.root));
            }
            if !incomplete.is_empty() {
                answers.unverifiable.insert(sha.to_string(), incomplete);
            }
            // Only when the card's repository answered no: a worktree of the card
            // shares its objects, so a commit of its own answers yes there.
            let other = found_in.iter().find(|root| card_git_root != Some(**root));
            if let (true, Some(false), Some(other)) = (found, in_card, other) {
                if let Some(branches) = off_default_branch(runner, other, sha) {
                    let repo = display_root(other, &home);
                    let unpublished = never_published(runner, other, sha);
                    answers.off_main.insert(sha.to_string(), OffMain { repo, branches, unpublished });
                }
            }
        };

        for question in &questions {
            if question.cites_files && answers.files.is_none() {
                answers.files = Some(self.tracked_files(runner));
            }
            // Inside one report only until a symbol is found, as the check reads them.
            for name in &question.symbols {
                let in_history = match answers.symbols.get(name) {
                    Some(&known) => known,
                    None => self.symbol_in_history(runner, name),
                };
                answers.symbols.insert(name.clone(), in_history);
                if in_history {
                    break;
                }
            }
        }
        for sha in &all_shas {
            search_sha(sha, &mut answers);
        }

        // Git is asked only about the names the tracked list does not answer.
        let listed = Answers { files: answers.files.clone(), ..self.blank(&home) };
        let mut asked = HashSet::new();
        for report in reports {
            for claim in extract_claims(report, known_ids) {
                let Claim::File { path, .. } = claim else { continue };
                if asked.insert(path.clone()) && !listed.file_matches(&path) && ignored_by_name(runner, &self.root, &path) {
                    answers.ignored.insert(path);
                }
            }
        }
        answers
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::Output;
    use crate::records::report_checks::check_report;
    use crate::testing::LocalRunner;

    /// A folder of its own, removed on drop.
    struct Scratch(String);

    impl Scratch {
        fn new(name: &str) -> Scratch {
            let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
            let dir = std::env::temp_dir().join(format!("report-probe-{name}-{}-{nanos}", std::process::id()));
            std::fs::create_dir_all(&dir).expect("scratch");
            Scratch(real_path(&dir.to_string_lossy()))
        }

        fn path(&self, part: &str) -> String {
            join(&self.0, part)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn run(dir: &str, args: &[&str]) -> String {
        let mut argv = vec!["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid"];
        argv.extend_from_slice(&["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"]);
        argv.extend_from_slice(args);
        let out = LocalRunner.run(&Command { argv: &argv, cwd: Some(dir), ..Command::default() });
        assert_eq!(out.code, 0, "{args:?}: {}", out.stderr);
        out.stdout.trim().to_string()
    }

    fn commit(dir: &str, file: &str) -> String {
        std::fs::write(join(dir, file), "x\n").expect("write");
        run(dir, &["add", file]);
        run(dir, &["commit", "-qm", file]);
        run(dir, &["rev-parse", "HEAD"])
    }

    fn repo(dir: &str) {
        std::fs::create_dir_all(dir).expect("dir");
        run(dir, &["init", "-q", "-b", "main"]);
        commit(dir, "a.ts");
    }

    fn codes(runner: &dyn Runner, card: &str, report: &str, context: &SearchContext) -> Vec<&'static str> {
        let answers = probe_for_root(Path::new(card)).prepare(runner, &[report.to_string()], context);
        check_report(report, &answers, None, None).iter().map(|f| f.code).collect()
    }

    fn context(scratch: &Scratch, known: &[&str]) -> SearchContext {
        SearchContext {
            known_roots: known.iter().map(|s| s.to_string()).collect(),
            home: Some(PathBuf::from(&scratch.0)),
            known_ids: HashSet::new(),
        }
    }

    #[test]
    fn an_invented_commit_and_file_are_accused() {
        let scratch = Scratch::new("missing");
        let card = scratch.path("card");
        repo(&card);
        let report = "Fatto (commit 0000000deadbee1) in `inventato.ts`.";
        assert_eq!(codes(&LocalRunner, &card, report, &context(&scratch, &[])), ["sha-missing", "file-missing"]);
    }

    #[test]
    fn a_commit_off_main_elsewhere_is_said_until_it_lands() {
        let scratch = Scratch::new("offmain");
        let (card, other) = (scratch.path("card"), scratch.path("other"));
        repo(&card);
        repo(&other);
        run(&other, &["checkout", "-q", "-b", "topics/r3"]);
        let sha = commit(&other, "b.ts");
        let report = format!("Fatto in {other}: commit {sha}.");
        let known = context(&scratch, &[&other]);
        assert_eq!(codes(&LocalRunner, &card, &report, &known), ["sha-off-main"]);
        run(&other, &["checkout", "-q", "main"]);
        run(&other, &["merge", "-q", "--ff-only", "topics/r3"]);
        let second = scratch.path("card2");
        repo(&second);
        assert!(codes(&LocalRunner, &second, &report, &known).is_empty());
    }

    #[test]
    fn an_ignored_name_is_not_accused_and_an_unignored_one_is() {
        let scratch = Scratch::new("ignored");
        let card = scratch.path("card");
        repo(&card);
        std::fs::write(join(&card, ".gitignore"), "LOCAL.md\ndocs/*\n").expect("write");
        let known = context(&scratch, &[]);
        assert!(codes(&LocalRunner, &card, "Aggiornato LOCAL.md.", &known).is_empty());
        assert_eq!(codes(&LocalRunner, &card, "Scritto docs/inventato.md.", &known), ["file-missing"]);
    }

    /// Answers every command with one exit code, as a runner that cannot work.
    struct Stuck(i32);

    impl Runner for Stuck {
        fn run(&self, _: &Command<'_>) -> Output {
            Output { code: self.0, stdout: String::new(), stderr: "stuck".into() }
        }
    }

    #[test]
    fn a_git_that_cannot_be_asked_never_accuses() {
        // 124 is a timeout, 1 with no working git is a program that did not start.
        for code in [124, 1] {
            let scratch = Scratch::new("stuck");
            let card = scratch.path("card");
            repo(&card);
            let report = "commit 0000000deadbee1 in `inventato.ts`, vedi `neverWritten`.";
            assert_eq!(codes(&Stuck(code), &card, report, &context(&scratch, &[])), ["sha-unverifiable"], "{code}");
        }
    }

    #[test]
    fn a_missing_card_repository_is_unverifiable_not_missing() {
        let scratch = Scratch::new("nocwd");
        let gone = scratch.path("gone");
        let report = "commit 0000000deadbee1";
        assert_eq!(codes(&LocalRunner, &gone, report, &context(&scratch, &[])), ["sha-unverifiable"]);
    }

    #[test]
    fn a_card_folder_that_is_no_repository_leaves_no_sha_unverifiable() {
        let scratch = Scratch::new("plain");
        let (card, other) = (scratch.path("card"), scratch.path("other"));
        std::fs::create_dir_all(join(&card, "notes")).expect("dir");
        std::fs::write(join(&card, "notes/todo.md"), "x\n").expect("write");
        repo(&other);
        let sha = run(&other, &["rev-parse", "HEAD"]);
        let known = context(&scratch, &[&card, &other]);
        let report = format!("Commit {sha} in {other}. Appunti in {card}/notes/todo.md.");
        assert!(codes(&LocalRunner, &card, &report, &known).is_empty());
        let invented = "Fatto (commit 0000000deadbee1).";
        assert_eq!(codes(&LocalRunner, &card, invented, &known), ["sha-missing"]);
    }

    #[test]
    fn with_nothing_to_search_a_sha_stays_unverifiable() {
        let scratch = Scratch::new("alone");
        let card = scratch.path("card");
        std::fs::create_dir_all(&card).expect("dir");
        let report = "commit 0000000deadbee1";
        assert_eq!(codes(&LocalRunner, &card, report, &context(&scratch, &[])), ["sha-unverifiable"]);
    }

    #[test]
    fn exit_one_is_an_answer_when_git_runs() {
        struct Ancestor;
        impl Runner for Ancestor {
            fn run(&self, command: &Command<'_>) -> Output {
                let code = if command.argv.contains(&"--version") || command.argv.contains(&"rev-parse") { 0 } else { 1 };
                Output { code, ..Output::default() }
            }
        }
        let scratch = Scratch::new("exit1");
        let asked = git(&Ancestor, &["merge-base", "--is-ancestor", "a", "b"], GIT_LOOKUP_TIMEOUT, &scratch.0);
        assert_eq!(asked, Git::Exit(1, String::new()));
        assert_eq!(off_default_branch(&Ancestor, &scratch.0, "abc"), Some(Vec::new()));
    }

    #[test]
    fn paths_are_read_as_the_bun_pattern_reads_them() {
        let (absolute, relative) = report_paths("è ~/a/b.ts, /tmp/x). https://h.dev/p x:/no //no src/a.ts");
        let names = |list: &[ReportPath]| list.iter().map(|p| p.path.clone()).collect::<Vec<_>>();
        assert_eq!(names(&absolute), ["~/a/b.ts", "/tmp/x"]);
        assert_eq!(names(&relative), ["h.dev/p", "src/a.ts"]);
        assert_eq!(absolute[0].start, 2);
    }

    #[test]
    fn a_root_is_named_by_folder_on_its_boundaries_only() {
        let at = |report: &str| root_mention(&units(report), "/w/Notes-è");
        assert_eq!(at("in notes-È/private."), Some(3));
        assert_eq!(at("in xnotes-è"), None);
        assert_eq!(at("in notes-èx"), None);
        assert_eq!(nested_after(&units("notes-è/private)."), "/w/Notes-è", 0).as_deref(), Some("private"));
    }
}
