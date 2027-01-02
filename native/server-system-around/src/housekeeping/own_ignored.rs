//! `lib/own-ignored-file.ts`: the check before a worktree folder is freed, for
//! ignored files that exist nowhere else.

use std::io::Read;
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;
use topics_server_files::exec;

pub const PRECIOUS_GLOBS: [&str; 8] = [".env*", "*.local.json", "*.sqlite*", "*.db", "*.pem", "*.key", ".claude-task-summary.md", ".claude/settings.local.json"];
pub const FOLDER_COMPARE_MAX_FILES: i64 = 500;
pub const FOLDER_COMPARE_MAX_BYTES: i64 = 512 * 1024 * 1024;
const CHUNK: usize = 1024 * 1024;
const GIT_TIMEOUT: Duration = Duration::from_secs(30);

/// Ignored paths that rebuild themselves.
pub fn is_disposable(path: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(^|/)(node_modules|\.next|\.turbo|target|dist|build|out|coverage|test-results|playwright-report|\.venv|venv|__pycache__|\.pytest_cache|\.cache|\.parcel-cache|\.svelte-kit|\.astro|\.vercel|\.wrangler|\.open-next|generated/prisma|dist-[^/]+|\.build-client|reports/mutation)(/|$)|(^|/)openspec/coverage-map\.json$|(^|/)design-conformity\.json$|test-results\.json$|\.DS_Store$|\.tsbuildinfo$|\.log$|\.pyc$")
            .expect("static pattern")
    })
    .is_match(path)
}

/// A precious name counts even under a regenerable folder.
pub fn is_precious(path: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(^|/)(\.env[^/]*|[^/]*\.local\.json|[^/]*\.sqlite[^/]*|[^/]*\.db|[^/]*\.pem|[^/]*\.key|\.claude-task-summary\.md)$").expect("static pattern"))
        .is_match(path)
}

/// The ignored paths of `git status --porcelain --ignored=matching`.
pub fn ignored_paths(porcelain: &str) -> Vec<String> {
    porcelain.split('\n').filter_map(|l| l.strip_prefix("!! ")).map(|l| l.strip_suffix('/').unwrap_or(l).to_owned()).collect()
}

struct Budget {
    files: i64,
    bytes: i64,
}

fn same_bytes(a: &Path, b: &Path, size: u64) -> std::io::Result<bool> {
    let (mut fa, mut fb) = (std::fs::File::open(a)?, std::fs::File::open(b)?);
    let (mut ba, mut bb) = (vec![0u8; CHUNK], vec![0u8; CHUNK]);
    let mut left = size;
    while left > 0 {
        let n = left.min(CHUNK as u64) as usize;
        fa.read_exact(&mut ba[..n])?;
        fb.read_exact(&mut bb[..n])?;
        if ba[..n] != bb[..n] {
            return Ok(false);
        }
        left -= n as u64;
    }
    Ok(true)
}

/// Sizes first, contents only when they match. Unreadable or over budget is "not the same".
fn same_file(a: &Path, b: &Path, budget: &mut Budget) -> bool {
    let (Ok(sa), Ok(sb)) = (std::fs::metadata(a), std::fs::metadata(b)) else { return false };
    if !sa.is_file() || !sb.is_file() || sa.len() != sb.len() {
        return false;
    }
    let files = budget.files;
    budget.files -= 1;
    if files <= 0 {
        return false;
    }
    budget.bytes -= sa.len() as i64;
    budget.bytes >= 0 && same_bytes(a, b, sa.len()).unwrap_or(false)
}

fn one_file_is_copy(a: &Path, b: &Path) -> bool {
    same_file(a, b, &mut Budget { files: 1, bytes: FOLDER_COMPARE_MAX_BYTES })
}

/// Every regular file under `dir`; `None` when something else is in there or there are too many.
fn list_files(dir: &Path, rel: &str, out: &mut Vec<String>) -> Option<()> {
    for e in std::fs::read_dir(dir.join(rel)).ok()? {
        let e = e.ok()?;
        let name = e.file_name().to_string_lossy().into_owned();
        let r = if rel.is_empty() { name } else { format!("{rel}/{name}") };
        let kind = e.file_type().ok()?;
        if kind.is_dir() {
            list_files(dir, &r, out)?;
        } else if kind.is_file() {
            out.push(r);
            if out.len() as i64 > FOLDER_COMPARE_MAX_FILES {
                return None;
            }
        } else {
            return None;
        }
    }
    Some(())
}

fn folder_is_not_own(p: &str, worktree: &Path, main: &Path) -> bool {
    let folder = worktree.join(p);
    if !std::fs::metadata(&folder).is_ok_and(|m| m.is_dir()) {
        return false;
    }
    let mut files = Vec::new();
    if list_files(&folder, "", &mut files).is_none() {
        return false;
    }
    let mut budget = Budget { files: FOLDER_COMPARE_MAX_FILES, bytes: FOLDER_COMPARE_MAX_BYTES };
    files.iter().all(|f| {
        let rel = format!("{p}/{f}");
        !is_precious(&rel) && (is_disposable(&rel) || same_file(&worktree.join(&rel), &main.join(&rel), &mut budget))
    })
}

/// The first ignored path that is the worktree's own.
pub fn first_own_ignored(paths: &[String], worktree: &Path, main: Option<&Path>) -> Option<String> {
    paths
        .iter()
        .find(|p| {
            if is_disposable(p) && !is_precious(p) {
                return false;
            }
            !main.is_some_and(|m| one_file_is_copy(&worktree.join(p), &m.join(p)) || folder_is_not_own(p, worktree, m))
        })
        .cloned()
}

#[derive(Debug, Clone, PartialEq)]
pub enum OwnIgnored {
    /// git did not answer: the folder stays.
    Unreadable,
    Found(Option<String>),
}

fn git(argv: &[&str]) -> Option<String> {
    let done = exec::run(argv, exec::Run::default(), GIT_TIMEOUT).ok()?;
    // A directory git cannot open is named on stderr only, with exit 0: half an answer.
    (done.code == Some(0) && !done.timed_out && done.stderr.trim().is_empty()).then_some(done.stdout)
}

/// The git options that ask about this folder, or `None` when nobody can. With the
/// registration lost git exits 128 in there for good: the main checkout's git dir
/// reads the same tree. With no `.git` at all git would answer about a parent.
fn git_for(worktree: &Path, main: Option<&Path>) -> Option<Vec<String>> {
    let dot_git = worktree.join(".git");
    if !dot_git.exists() {
        return None;
    }
    let base = vec!["-C".to_owned(), worktree.to_string_lossy().into_owned()];
    let admin = std::fs::read_to_string(&dot_git).ok().and_then(|text| text.lines().find_map(|l| l.strip_prefix("gitdir:")).map(|l| l.trim().to_owned()));
    if admin.is_none_or(|admin| worktree.join(admin).exists()) {
        return Some(base);
    }
    let main = main?.to_string_lossy().into_owned();
    let common = git(&["git", "-C", &main, "rev-parse", "--path-format=absolute", "--git-common-dir"])?;
    Some([base, vec![format!("--git-dir={}", common.trim()), format!("--work-tree={}", worktree.display())]].concat())
}

pub fn find_own_ignored_file(worktree: &Path, main: Option<&Path>) -> OwnIgnored {
    let Some(at) = git_for(worktree, main) else { return OwnIgnored::Unreadable };
    let argv = |args: &[&'static str]| -> Vec<String> {
        ["git", "--no-optional-locks"].iter().map(|a| (*a).to_owned()).chain(at.iter().cloned()).chain(args.iter().map(|a| (*a).to_owned())).collect()
    };
    let run = |argv: Vec<String>| git(&argv.iter().map(String::as_str).collect::<Vec<_>>());
    let Some(status) = run(argv(&["status", "--porcelain", "--ignored=matching"])) else { return OwnIgnored::Unreadable };
    if let Some(own) = first_own_ignored(&ignored_paths(&status), worktree, main) {
        return OwnIgnored::Found(Some(own));
    }
    // Second question, precious names only: it enters the folders status sums up as `!! build/`.
    let specs: Vec<String> = PRECIOUS_GLOBS.iter().map(|g| format!(":(glob)**/{g}")).collect();
    let mut ls = argv(&["ls-files", "-o", "-i", "--exclude-standard", "-z", "--"]);
    ls.extend(specs);
    let Some(listed) = run(ls) else { return OwnIgnored::Unreadable };
    let found = listed.split('\0').filter(|f| !f.is_empty()).find(|f| !main.is_some_and(|m| one_file_is_copy(&worktree.join(f), &m.join(f))));
    OwnIgnored::Found(found.map(str::to_owned))
}

/// The keep reason the cleanup plan shows.
pub fn own_ignored_reason(result: &OwnIgnored) -> Option<String> {
    match result {
        OwnIgnored::Unreadable => Some("file ignorati illeggibili: git non ha risposto".into()),
        OwnIgnored::Found(path) => path.as_ref().map(|p| format!("file ignorato suo: {p}")),
    }
}
