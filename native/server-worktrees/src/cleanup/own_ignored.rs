//! `server/lib/own-ignored-file.ts`: `git worktree remove` deletes ignored files
//! without a word, and some of them are the only copy.

use std::fs::{self, File};
use std::io::{self, Read};
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;

use crate::api::git;

/// Ignored paths that rebuild themselves: losing them costs time, never work.
static DISPOSABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(^|/)(node_modules|\.next|\.turbo|target|dist|build|out|coverage|test-results|playwright-report|\.venv|venv",
        r"|__pycache__|\.pytest_cache|\.cache|\.parcel-cache|\.svelte-kit|\.astro|\.vercel|\.wrangler|\.open-next",
        r"|generated/prisma|dist-[^/]+)(/|$)|test-results\.json$|\.DS_Store$|\.tsbuildinfo$|\.log$|\.pyc$",
    ))
    .expect("constant pattern")
});

/// Names that are work even inside a folder that rebuilds itself (`build/.env`).
static PRECIOUS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(^|/)(\.env[^/]*|[^/]*\.local\.json|[^/]*\.sqlite[^/]*|[^/]*\.db|[^/]*\.pem|[^/]*\.key",
        r"|\.claude-task-summary\.md)$",
    ))
    .expect("constant pattern")
});

/// The same names as pathspecs, at any depth.
const PRECIOUS_PATHSPECS: [&str; 8] = [
    ":(glob)**/.env*",
    ":(glob)**/*.local.json",
    ":(glob)**/*.sqlite*",
    ":(glob)**/*.db",
    ":(glob)**/*.pem",
    ":(glob)**/*.key",
    ":(glob)**/.claude-task-summary.md",
    ":(glob)**/.claude/settings.local.json",
];

/// Past these an ignored folder is not compared with its copy in main: it stays.
const FOLDER_COMPARE_MAX_FILES: usize = 500;
const FOLDER_COMPARE_MAX_BYTES: u64 = 512 * 1024 * 1024;
const CHUNK: u64 = 1024 * 1024;

pub fn is_disposable_ignored(path: &str) -> bool {
    DISPOSABLE.is_match(path)
}

pub fn is_precious(path: &str) -> bool {
    PRECIOUS.is_match(path)
}

/// The ignored paths of `git status --porcelain --ignored=matching`.
pub fn ignored_paths(porcelain: &str) -> Vec<String> {
    let ignored = porcelain.split('\n').filter_map(|l| l.strip_prefix("!! "));
    ignored.map(|p| p.strip_suffix('/').unwrap_or(p).to_owned()).collect()
}

struct Budget {
    files: usize,
    bytes: u64,
}

impl Budget {
    fn new(files: usize) -> Budget {
        Budget { files, bytes: FOLDER_COMPARE_MAX_BYTES }
    }

    fn take(&mut self, size: u64) -> bool {
        let (Some(files), Some(bytes)) = (self.files.checked_sub(1), self.bytes.checked_sub(size)) else { return false };
        *self = Budget { files, bytes };
        true
    }
}

fn same_bytes(a: &Path, b: &Path, size: u64) -> io::Result<bool> {
    let (mut fa, mut fb) = (File::open(a)?, File::open(b)?);
    let (mut ba, mut bb) = (Vec::new(), Vec::new());
    let mut left = size;
    while left > 0 {
        let n = left.min(CHUNK);
        ba.clear();
        bb.clear();
        fa.by_ref().take(n).read_to_end(&mut ba)?;
        fb.by_ref().take(n).read_to_end(&mut bb)?;
        if ba.len() as u64 != n || ba != bb {
            return Ok(false);
        }
        left -= n;
    }
    Ok(true)
}

/// Sizes first, contents only when they match. Unreadable or over budget: not the same.
fn same_file(a: &Path, b: &Path, budget: &mut Budget) -> bool {
    let (Ok(sa), Ok(sb)) = (fs::metadata(a), fs::metadata(b)) else { return false };
    sa.is_file() && sb.is_file() && sa.len() == sb.len() && budget.take(sa.len()) && same_bytes(a, b, sa.len()).unwrap_or(false)
}

/// Every regular file under `dir`; `None` when it holds anything else (a link, a
/// socket), too many files, or cannot be read.
fn list_files(dir: &Path, rel: &str, out: &mut Vec<String>) -> Option<()> {
    for entry in fs::read_dir(dir.join(rel)).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = if rel.is_empty() { name } else { format!("{rel}/{name}") };
        let kind = entry.file_type().ok()?;
        if kind.is_dir() {
            list_files(dir, &path, out)?;
        } else if kind.is_file() && out.len() < FOLDER_COMPARE_MAX_FILES {
            out.push(path);
        } else {
            return None;
        }
    }
    Some(())
}

/// Every file of the ignored folder rebuilds itself or is a byte copy of the one in main.
fn folder_is_not_own(folder: &str, worktree: &Path, main: &Path) -> bool {
    let dir = worktree.join(folder);
    let mut files = Vec::new();
    if !dir.is_dir() || list_files(&dir, "", &mut files).is_none() {
        return false;
    }
    let mut budget = Budget::new(FOLDER_COMPARE_MAX_FILES);
    files.iter().all(|file| {
        let rel = format!("{folder}/{file}");
        !is_precious(&rel) && (is_disposable_ignored(&rel) || same_file(&worktree.join(&rel), &main.join(&rel), &mut budget))
    })
}

fn is_copy_of_main(path: &str, worktree: &Path, main: Option<&Path>) -> bool {
    main.is_some_and(|main| same_file(&worktree.join(path), &main.join(path), &mut Budget::new(1)))
}

/// The first of `paths` that is the worktree's own.
pub fn first_own_ignored(paths: &[String], worktree: &Path, main: Option<&Path>) -> Option<String> {
    let is_own = |path: &&String| {
        let rebuilt = is_disposable_ignored(path) && !is_precious(path);
        let in_main = || is_copy_of_main(path, worktree, main) || main.is_some_and(|main| folder_is_not_own(path, worktree, main));
        !rebuilt && !in_main()
    };
    paths.iter().find(is_own).cloned()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OwnIgnored {
    /// Git did not answer: the folder stays.
    Unreadable,
    /// The first file of its own, if any.
    Found(Option<String>),
}

pub fn find_own_ignored_file(worktree: &Path, main: Option<&Path>) -> OwnIgnored {
    let main = main.filter(|m| !m.as_os_str().is_empty());
    let status = git(worktree, &["--no-optional-locks", "status", "--porcelain", "--ignored=matching"]);
    if !status.ok() {
        return OwnIgnored::Unreadable;
    }
    if let Some(own) = first_own_ignored(&ignored_paths(&status.stdout), worktree, main) {
        return OwnIgnored::Found(Some(own));
    }
    // Precious names alone: this enters the folders that status sums up as `!! build/`.
    let mut args = vec!["ls-files", "-o", "-i", "--exclude-standard", "-z", "--"];
    args.extend(PRECIOUS_PATHSPECS);
    let precious = git(worktree, &args);
    if !precious.ok() {
        return OwnIgnored::Unreadable;
    }
    let mut names = precious.stdout.split('\0').filter(|p| !p.is_empty());
    OwnIgnored::Found(names.find(|p| !is_copy_of_main(p, worktree, main)).map(str::to_owned))
}

/// Why the ignored files keep the folder; `None` when it may go.
pub fn own_ignored_at(worktree: &Path, main: Option<&Path>) -> Option<String> {
    match find_own_ignored_file(worktree, main) {
        OwnIgnored::Unreadable => Some("file ignorati illeggibili: git non ha risposto".to_owned()),
        OwnIgnored::Found(path) => path.map(|p| format!("file ignorato suo: {p}")),
    }
}
