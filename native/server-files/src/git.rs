//! The git routes of `server/routes/files.ts`. Status and line counts come from
//! `topics-native` (gix, no process); the rest runs git as Bun does.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use crate::exec::{self, Run, COMMIT, QUERY, WRITE};
use crate::files::{body_path, leading_int};
use crate::{allowed_path, fail, field, json_status, ok, paths, trash, Answer, Host, Request, Response, Watch};

pub(crate) fn route(host: &dyn Host, request: &Request, route: (&str, &str)) -> Option<Answer> {
    let handler: fn(&dyn Host, &Request) -> Answer = match route {
        ("GET", "/api/git/status") => status,
        ("GET", "/api/git/diff") => diff,
        ("GET", "/api/git/hunks") => hunks,
        ("POST", "/api/git/apply-hunks") => apply_hunks,
        ("GET", "/api/git/branches") => branches,
        ("POST", "/api/git/checkout") => checkout,
        ("GET", "/api/git/log") => log,
        ("GET", "/api/git/show") => show,
        ("GET", "/api/git/commit-files") => commit_files,
        ("POST", "/api/git/stage") => stage,
        ("POST", "/api/git/stage-all") => stage_all,
        ("GET", "/api/git/diff-summary") => diff_summary,
        ("POST", "/api/git/unstage") => unstage,
        ("POST", "/api/git/unstage-all") => unstage_all,
        ("POST", "/api/git/discard") => discard,
        ("POST", "/api/git/commit") => commit,
        ("POST", "/api/git/pull") => pull,
        ("POST", "/api/git/fetch") => fetch,
        ("POST", "/api/git/push") => push,
        ("POST", "/api/git/init") => init,
        ("POST", "/api/git/create-branch") => create_branch,
        ("POST", "/api/git/delete-branch") => delete_branch,
        ("GET", "/api/git/remotes") => remotes,
        ("POST", "/api/git/remote-add") => remote_add,
        ("POST", "/api/git/remote-remove") => remote_remove,
        ("GET", "/api/git/line-changes") => line_changes,
        _ => return None,
    };
    Some(handler(host, request))
}

// --- shared -----------------------------------------------------------------

/// `git --no-optional-locks <args>`: a read that never takes the index lock.
fn read(dir: &Path, args: &[&str]) -> std::io::Result<exec::Output> {
    let mut all = vec!["--no-optional-locks"];
    all.extend_from_slice(args);
    exec::git(dir, &all, QUERY)
}

fn failed<E: std::fmt::Display>(label: &'static str) -> impl Fn(E) -> Response {
    move |error| fail(500, format!("{label}: {error}"))
}

/// The resolved folder of the `path` query parameter.
fn query_path(host: &dyn Host, request: &Request) -> Result<PathBuf, Response> {
    let raw = request.filled("path").ok_or_else(|| fail(400, "path parameter required"))?;
    allowed_path(host, raw)
}

fn path_and_file<'a>(host: &dyn Host, request: &'a Request, missing: &str) -> Result<(PathBuf, &'a str), Response> {
    let (Some(dir), Some(file)) = (request.filled("path"), request.filled("file")) else {
        return Err(fail(400, missing));
    };
    Ok((allowed_path(host, dir)?, file))
}

/// Git's own message, or ours when it said nothing.
fn or_said(stderr: &str, fallback: &str) -> String {
    let said = stderr.trim();
    if said.is_empty() { fallback.to_owned() } else { said.to_owned() }
}

/// A command whose only news is that it worked.
fn act(dir: &Path, args: &[&str], timeout: Duration, fallback: &str, label: &'static str) -> Result<(), Response> {
    let done = exec::git(dir, args, timeout).map_err(failed(label))?;
    if !done.ok() {
        return Err(fail(400, or_said(&done.stderr, fallback)));
    }
    invalidate_status(dir);
    Ok(())
}

// SECURITY (inherited from Bun's `GIT_REF_REGEX`): a name that starts with "-"
// passes and reaches git as an option. `checkout` with "-f" discards every
// uncommitted change and answers ok. Refuse the leading dash on both sides.
fn valid_ref(name: &str) -> bool {
    name.len() <= 200 && !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || "_./-".contains(c))
}

/// The path of the folder inside its repository ("sub/dir/"), and the name of
/// the repository. Real paths on both sides, or a symlink loses the prefix.
fn repo_prefix(dir: &Path, root: &str) -> (String, String) {
    let none = (String::new(), String::new());
    if root.is_empty() {
        return none;
    }
    let real = paths::real_or_same(dir);
    let root = paths::real_or_same(Path::new(root));
    match paths::below(&real, &root) {
        Some(rel) if !rel.as_os_str().is_empty() => {
            let prefix = paths::text(&rel).replace(std::path::MAIN_SEPARATOR, "/") + "/";
            (prefix, root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
        }
        _ => none,
    }
}

fn toplevel(dir: &Path, label: &'static str) -> Result<String, Response> {
    let done = exec::git(dir, &["rev-parse", "--show-toplevel"], QUERY).map_err(failed(label))?;
    // A timeout must not read as "not a repository": the scope would be dropped.
    if done.timed_out {
        return Err(fail(500, format!("{label}: git rev-parse --show-toplevel timed out")));
    }
    Ok(done.stdout.trim().to_owned())
}

#[derive(Clone)]
pub(crate) struct Entry {
    pub(crate) path: String,
    pub(crate) status: String,
    orig: Option<String>,
}

/// `status --porcelain -z`. The two characters are read by position: never trimmed.
pub(crate) fn parse_porcelain(text: &str) -> Vec<Entry> {
    let mut fields = text.split('\0');
    let mut out = Vec::new();
    while let Some(record) = fields.next() {
        let (Some(status), Some(path)) = (record.get(..2), record.get(3..).filter(|p| !p.is_empty())) else { continue };
        let orig = if status.contains(['R', 'C']) { fields.next().filter(|o| !o.is_empty()) } else { None };
        out.push(Entry { path: path.to_owned(), status: status.to_owned(), orig: orig.map(str::to_owned) });
    }
    out
}

#[derive(Clone, Copy)]
struct Stat {
    added: u64,
    removed: u64,
    binary: bool,
}

impl Stat {
    fn json(self) -> Value {
        let mut out = json!({ "added": self.added, "removed": self.removed });
        if self.binary {
            out["binary"] = true.into();
        }
        out
    }
}

/// `diff --numstat -z`.
fn parse_numstat(text: &str) -> HashMap<String, Stat> {
    let mut fields = text.split('\0');
    let mut out = HashMap::new();
    while let Some(record) = fields.next() {
        let mut parts = record.splitn(3, '\t');
        let (Some(a), Some(d), Some(path)) = (parts.next(), parts.next(), parts.next()) else { continue };
        let path = if path.is_empty() {
            fields.next(); // the old name
            match fields.next().filter(|p| !p.is_empty()) {
                Some(new) => new,
                None => continue,
            }
        } else {
            path
        };
        let binary = a == "-" || d == "-";
        let count = |s: &str| if binary { 0 } else { s.parse().unwrap_or(0) };
        out.insert(path.to_owned(), Stat { added: count(a), removed: count(d), binary });
    }
    out
}

// --- status ------------------------------------------------------------------

const NUMSTAT_MAX_FILES: usize = 400;
const STATUS_TTL: Duration = Duration::from_secs(5);
const STATUS_ENTRIES: usize = 500;

#[derive(Default)]
struct Slot {
    cached: Option<(String, Instant)>,
}

/// One slot per folder: callers in the same instant share one computation.
static STATUS: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<Slot>>>>> = LazyLock::new(Default::default);

/// Drops the cached status. A computation already running keeps its own slot, so
/// a reader after the change cannot be handed what was read before it.
pub fn invalidate_status(dir: &Path) {
    STATUS.lock().unwrap_or_else(|e| e.into_inner()).remove(dir);
}

struct Counts {
    staged: HashMap<String, Stat>,
    unstaged: HashMap<String, Stat>,
}

/// The two numstats from git, for every path or for those gix could not count.
fn read_numstats(dir: &Path, only: Option<&[String]>) -> Counts {
    let empty = Counts { staged: HashMap::new(), unstaged: HashMap::new() };
    if only.is_some_and(<[String]>::is_empty) {
        return empty;
    }
    let count = |cached: bool| {
        let mut args: Vec<&str> = match only {
            Some(_) => vec!["--literal-pathspecs", "--no-optional-locks", "diff"],
            None => vec!["--no-optional-locks", "diff"],
        };
        if cached {
            args.push("--cached");
        }
        args.extend(["--numstat", "-z", "--"]);
        args.extend(only.unwrap_or_default().iter().map(String::as_str));
        match exec::git(dir, &args, QUERY) {
            Ok(done) if done.ok() => parse_numstat(&done.stdout),
            _ => HashMap::new(),
        }
    };
    std::thread::scope(|scope| {
        let unstaged = scope.spawn(|| count(false));
        let staged = count(true);
        Counts { staged, unstaged: unstaged.join().unwrap_or_default() }
    })
}

fn files_json(entries: &[Entry], counts: &Counts, prefix: &str) -> Vec<Value> {
    let with_counts = entries.len() <= NUMSTAT_MAX_FILES;
    entries
        .iter()
        .map(|e| {
            let mut out = Map::new();
            out.insert("path".into(), e.path.clone().into());
            out.insert("status".into(), e.status.clone().into());
            if let Some(orig) = &e.orig {
                out.insert("origPath".into(), orig.clone().into());
            }
            let key = format!("{prefix}{}", e.path);
            for (side, at, stats) in [("staged", 0, &counts.staged), ("unstaged", 1, &counts.unstaged)] {
                let code = e.status.as_bytes().get(at).copied().unwrap_or(b' ');
                if with_counts && code != b' ' && code != b'?' {
                    if let Some(stat) = stats.get(&key) {
                        out.insert(side.into(), stat.json());
                    }
                }
            }
            Value::Object(out)
        })
        .collect()
}

fn scope_entries(entries: &[Entry], prefix: &str) -> Vec<Entry> {
    if prefix.is_empty() {
        return entries.to_vec();
    }
    entries
        .iter()
        .filter_map(|e| {
            let path = e.path.strip_prefix(prefix).filter(|p| !p.is_empty())?;
            let orig = e.orig.as_ref().map(|o| o.strip_prefix(prefix).unwrap_or(o).to_owned());
            Some(Entry { path: path.to_owned(), status: e.status.clone(), orig })
        })
        .collect()
}

/// The status code of the folder itself, when git lists it as one entry.
fn folder_untracked(entries: &[Entry], prefix: &str) -> bool {
    let dir = prefix.trim_end_matches('/');
    !dir.is_empty() && entries.iter().any(|e| e.path.trim_end_matches('/') == dir && e.status == "??")
}

/// `%ar`, computed as git computes it.
fn relative_date(then: i64, now: i64) -> String {
    let seconds = (now - then).abs();
    let plural = |n: i64, unit: &str| format!("{n} {unit}{}", if n == 1 { "" } else { "s" });
    let label = 'label: {
        if seconds < 90 {
            break 'label plural(seconds, "second");
        }
        let minutes = (seconds + 30) / 60;
        if minutes < 90 {
            break 'label plural(minutes, "minute");
        }
        let hours = (minutes + 30) / 60;
        if hours < 36 {
            break 'label plural(hours, "hour");
        }
        let days = (hours + 12) / 24;
        if days < 14 {
            break 'label plural(days, "day");
        }
        if days < 70 {
            break 'label plural((days + 3) / 7, "week");
        }
        let months = (days * 12 + 182) / 365;
        if days < 365 {
            break 'label plural(months, "month");
        }
        let (years, rest) = (months / 12, months % 12);
        if years >= 5 {
            plural((seconds + 183 * 86_400) / (365 * 86_400), "year")
        } else if rest == 0 {
            plural(years, "year")
        } else {
            format!("{}, {}", plural(years, "year"), plural(rest, "month"))
        }
    };
    if then > now { "in the future".into() } else { format!("{label} ago") }
}

struct Computed {
    branch: String,
    /// hash, message, author, ago
    last: [String; 4],
    files: Vec<Value>,
    ahead: u64,
    behind: u64,
    folder_untracked: bool,
    repo_name: String,
}

impl Computed {
    fn json(self) -> String {
        let [hash, message, author, ago] = self.last;
        json!({
            "branch": self.branch,
            "lastCommit": { "hash": hash, "message": message, "author": author, "ago": ago },
            "files": self.files,
            "ahead": self.ahead,
            "behind": self.behind,
            "folderUntracked": self.folder_untracked,
            "repoName": self.repo_name,
        })
        .to_string()
    }
}

/// With gix, in this process.
fn native_status(dir: &Path, native: topics_native::GitStatus) -> Computed {
    let (prefix, repo_name) = repo_prefix(dir, &native.root);
    let parsed: Vec<Entry> = native
        .entries
        .into_iter()
        .map(|e| Entry { path: e.path, status: e.status, orig: e.orig_path })
        .collect();
    let scoped = scope_entries(&parsed, &prefix);
    let mut counts = Counts { staged: HashMap::new(), unstaged: HashMap::new() };
    if scoped.len() <= NUMSTAT_MAX_FILES {
        let original: HashMap<&str, &Entry> = parsed.iter().map(|e| (e.path.as_str(), e)).collect();
        let wanted: Vec<topics_native::GitStatusEntry> = scoped
            .iter()
            .map(|e| {
                let path = format!("{prefix}{}", e.path);
                let orig_path = original.get(path.as_str()).and_then(|o| o.orig.clone());
                topics_native::GitStatusEntry { path, status: e.status.clone(), orig_path }
            })
            .collect();
        let numstat = topics_native::compute_git_numstat(&native.root, &wanted);
        crate::native::git(&crate::native::NUMSTAT, &numstat);
        match numstat {
            Ok(found) => {
                let stat = |e: topics_native::GitNumstatEntry| (e.path, Stat { added: e.added.into(), removed: e.removed.into(), binary: e.binary });
                counts.staged.extend(found.staged.into_iter().map(stat));
                counts.unstaged.extend(found.unstaged.into_iter().map(stat));
                let unsupported: Vec<String> = found.unsupported.into_iter().filter(|p| p.starts_with(&prefix)).collect();
                let rest = read_numstats(Path::new(&native.root), Some(&unsupported));
                counts.staged.extend(rest.staged);
                counts.unstaged.extend(rest.unstaged);
            }
            Err(_) => counts = read_numstats(Path::new(&native.root), None),
        }
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let short = native.last_commit.as_ref().map(|c| c.short.clone());
    let last = native
        .last_commit
        .map(|c| [c.hash, c.subject, c.author, relative_date(c.time, now)])
        .unwrap_or_default();
    Computed {
        branch: native.branch.or(short).unwrap_or_else(|| "HEAD".into()),
        last,
        files: files_json(&scoped, &counts, &prefix),
        ahead: native.ahead.into(),
        behind: native.behind.into(),
        folder_untracked: folder_untracked(&parsed, &prefix),
        repo_name,
    }
}

/// The `## main...origin/main [ahead 1, behind 2]` record of `status --branch`.
fn branch_header(header: &str) -> (Option<String>, u64, u64) {
    let body = header.trim_start_matches('#').trim_start();
    if body.starts_with("HEAD (no branch)") {
        return (None, 0, 0);
    }
    if let Some(unborn) = body.strip_prefix("No commits yet on ").or_else(|| body.strip_prefix("Initial commit on ")) {
        return (Some(unborn.to_owned()), 0, 0);
    }
    let (head, bracket) = match body.strip_suffix(']').and_then(|b| b.rsplit_once(" [")) {
        Some((head, inside)) => (head, inside),
        None => (body, ""),
    };
    let count = |word: &str| bracket.split(", ").find_map(|p| p.strip_prefix(word)).and_then(|n| n.parse().ok()).unwrap_or(0);
    let branch = head.split_once("...").map_or(head, |(b, _)| b);
    (Some(branch.to_owned()), count("ahead "), count("behind "))
}

/// With git itself, when gix fails on a repository. `None` = not a repository.
fn spawned_status(dir: &Path) -> std::io::Result<Option<Computed>> {
    let probe = exec::git(dir, &["rev-parse", "--git-dir", "--show-toplevel"], QUERY)?;
    if !probe.ok() {
        return Ok(None);
    }
    let (prefix, repo_name) = repo_prefix(dir, probe.stdout.split('\n').nth(1).unwrap_or_default().trim());
    let (status, log, counts) = std::thread::scope(|scope| {
        let status = scope.spawn(|| read(dir, &["status", "--porcelain", "-z", "--branch"]));
        let log = scope.spawn(|| exec::git(dir, &["log", "-1", "--format=%h|%H|%s|%an|%ar"], QUERY));
        let counts = read_numstats(dir, None);
        (status.join(), log.join(), counts)
    });
    let text = |run: std::thread::Result<std::io::Result<exec::Output>>| run.ok().and_then(Result::ok).map(|o| o.stdout).unwrap_or_default();
    let (status, log) = (text(status), text(log));
    let (header, entries) = match status.starts_with("## ") {
        true => status.split_once('\0').unwrap_or((&status, "")),
        false => ("", status.as_str()),
    };
    let (branch, ahead, behind) = if header.is_empty() { (None, 0, 0) } else { branch_header(header) };
    let mut fields = log.trim().split('|').map(str::to_owned);
    let mut next = || fields.next().unwrap_or_default();
    let short = next();
    let last = [next(), next(), next(), next()];
    let parsed = parse_porcelain(entries);
    Ok(Some(Computed {
        branch: branch.unwrap_or_else(|| if short.is_empty() { "HEAD".into() } else { short }),
        last,
        files: files_json(&scope_entries(&parsed, &prefix), &counts, &prefix),
        ahead,
        behind,
        folder_untracked: folder_untracked(&parsed, &prefix),
        repo_name,
    }))
}

fn compute_status(dir: &Path) -> std::io::Result<Option<String>> {
    status_with(dir, crate::native::git_is_on())
}

/// `in_process`: with gix, git the program only where gix cannot. Off: git alone.
fn status_with(dir: &Path, in_process: bool) -> std::io::Result<Option<String>> {
    if !in_process {
        return Ok(spawned_status(dir)?.map(Computed::json));
    }
    let answered = topics_native::compute_git_status(&paths::text(dir));
    crate::native::git(&crate::native::STATUS, &answered);
    let computed = match answered {
        Ok(found) => found.map(|native| native_status(dir, native)),
        Err(_) => spawned_status(dir)?,
    };
    Ok(computed.map(Computed::json))
}

fn status_slot(dir: &Path) -> Arc<Mutex<Slot>> {
    let mut all = STATUS.lock().unwrap_or_else(|e| e.into_inner());
    if all.len() >= STATUS_ENTRIES && !all.contains_key(dir) {
        all.clear();
    }
    all.entry(dir.to_path_buf()).or_default().clone()
}

/// The status a watcher pushes, left in the cache for the poll that follows the
/// push. `None`: not a repository, or git failed.
pub fn refresh_status(dir: &Path) -> Option<String> {
    let slot = status_slot(dir);
    let mut slot = slot.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((body, at)) = &slot.cached {
        if at.elapsed() < STATUS_TTL {
            return Some(body.clone());
        }
    }
    let body = compute_status(dir).ok().flatten()?;
    slot.cached = Some((body.clone(), Instant::now()));
    Some(body)
}

fn status(host: &dyn Host, request: &Request) -> Answer {
    let dir = query_path(host, request)?;
    let slot = status_slot(&dir);
    let mut slot = slot.lock().unwrap_or_else(|e| e.into_inner());
    let answer = |body: String| {
        let headers = vec![("content-type", "application/json".into()), ("cache-control", "no-store".into())];
        Response::new(200, headers, body)
    };
    if let Some((body, at)) = &slot.cached {
        if at.elapsed() < STATUS_TTL {
            let mut response = answer(body.clone());
            // Kept or not, a window asked: the watcher goes by that.
            response.watch = Some(Watch::GitDir(dir));
            return Ok(response);
        }
    }
    let Some(body) = compute_status(&dir).map_err(failed("Git error"))? else {
        return Ok(ok(json!({ "notGit": true, "branch": "", "files": [], "ahead": 0, "behind": 0, "lastCommit": null })));
    };
    slot.cached = Some((body.clone(), Instant::now()));
    let mut response = answer(body);
    response.watch = Some(Watch::GitDir(dir));
    Ok(response)
}

// --- diffs -------------------------------------------------------------------

fn diff(host: &dyn Host, request: &Request) -> Answer {
    let (dir, file) = path_and_file(host, request, "path and file parameters required")?;
    let label = "Git diff error";
    let mut done = read(&dir, &["diff", "--", file]).map_err(failed(label))?;
    if done.stdout.trim().is_empty() {
        done = read(&dir, &["diff", "--cached", "--", file]).map_err(failed(label))?;
    }
    Ok(Response::text(done.stdout))
}

struct Hunk {
    context: String,
    old_start: i64,
    old_count: i64,
    lines: Vec<String>,
    added: i64,
    removed: i64,
}

/// `@@ -a[,b] +c[,d] @@ context`
fn hunk_header(line: &str) -> Option<(i64, i64, i64, i64, &str)> {
    let rest = line.strip_prefix("@@ -")?;
    let (old, rest) = rest.split_once(" +")?;
    let (new, context) = rest.split_once(" @@")?;
    let side = |text: &str| -> Option<(i64, i64)> {
        match text.split_once(',') {
            Some((start, count)) => Some((start.parse().ok()?, count.parse().ok()?)),
            None => Some((text.parse().ok()?, 1)),
        }
    };
    let (old_start, old_count) = side(old)?;
    let (new_start, new_count) = side(new)?;
    Some((old_start, old_count, new_start, new_count, context))
}

/// The header of the first file of a unified diff, and its hunks.
fn parse_diff(diff: &str) -> (Vec<String>, Vec<Hunk>) {
    let mut header: Vec<String> = Vec::new();
    let mut hunks: Vec<Hunk> = Vec::new();
    for line in diff.split('\n') {
        if let Some((old_start, old_count, _, _, context)) = hunk_header(line) {
            let context = context.trim().to_owned();
            hunks.push(Hunk { context, old_start, old_count, lines: Vec::new(), added: 0, removed: 0 });
            continue;
        }
        let Some(hunk) = hunks.last_mut() else {
            if line.starts_with("diff --git") && !header.is_empty() {
                break;
            }
            header.push(line.to_owned());
            continue;
        };
        if line.starts_with("diff --git") {
            break;
        }
        if line.is_empty() {
            continue;
        }
        hunk.lines.push(line.to_owned());
        hunk.added += i64::from(line.starts_with('+'));
        hunk.removed += i64::from(line.starts_with('-'));
    }
    (header, hunks)
}

/// A patch of the chosen hunks, with the new side renumbered for the ones left out.
fn build_patch(header: Vec<String>, hunks: &[Hunk], wanted: &[Value]) -> Option<String> {
    let mut chosen: Vec<usize> = wanted.iter().filter_map(Value::as_u64).map(|i| i as usize).filter(|i| *i < hunks.len()).collect();
    chosen.sort_unstable();
    chosen.dedup();
    if chosen.is_empty() {
        return None;
    }
    let mut out = header;
    let mut delta = 0;
    for hunk in chosen.iter().map(|i| &hunks[*i]) {
        let grown = hunk.added - hunk.removed;
        let context = if hunk.context.is_empty() { String::new() } else { format!(" {}", hunk.context) };
        out.push(format!("@@ -{},{} +{},{} @@{context}", hunk.old_start, hunk.old_count, hunk.old_start + delta, hunk.old_count + grown));
        out.extend(hunk.lines.iter().cloned());
        delta += grown;
    }
    Some(out.join("\n") + "\n")
}

fn hunks(host: &dyn Host, request: &Request) -> Answer {
    let staged = request.param("side") == Some("staged");
    let (dir, file) = path_and_file(host, request, "path and file required")?;
    let args: &[&str] = if staged { &["diff", "--cached", "--", file] } else { &["diff", "--", file] };
    let done = read(&dir, args).map_err(failed("Git hunks error"))?;
    let list: Vec<Value> = parse_diff(&done.stdout)
        .1
        .iter()
        .enumerate()
        .map(|(i, h)| json!({ "index": i, "context": h.context, "added": h.added, "removed": h.removed, "oldStart": h.old_start }))
        .collect();
    Ok(ok(json!({ "hunks": list })))
}

fn apply_hunks(host: &dyn Host, request: &Request) -> Answer {
    let body = request.json();
    let wanted = body["hunks"].as_array().cloned().unwrap_or_default();
    let (Some(path), Some(file), false) = (field(&body, "path"), field(&body, "file"), wanted.is_empty()) else {
        return Err(fail(400, "path, file and hunks are required"));
    };
    let action = body["action"].as_str().filter(|a| matches!(*a, "stage" | "unstage" | "discard")).ok_or_else(|| fail(400, "invalid action"))?;
    let dir = allowed_path(host, path)?;
    let label = "Apply hunks error";
    let args: &[&str] = if action == "unstage" { &["diff", "--cached", "--", file] } else { &["diff", "--", file] };
    let done = read(&dir, args).map_err(failed(label))?;
    let (header, parsed) = parse_diff(&done.stdout);
    let patch = build_patch(header, &parsed, &wanted).ok_or_else(|| fail(409, "Those hunks are gone: reload the diff"))?;
    let apply: &[&str] = match action {
        "stage" => &["git", "apply", "--cached", "-"],
        "unstage" => &["git", "apply", "--cached", "-R", "-"],
        _ => &["git", "apply", "-R", "-"],
    };
    let run = Run { cwd: Some(dir.clone()), stdin: Some(patch.into_bytes()), env: Vec::new() };
    let applied = exec::run(apply, run, QUERY).map_err(failed(label))?;
    if !applied.ok() {
        // git apply is all or nothing: there is no half patch to undo.
        return Err(fail(409, or_said(&applied.stderr, "git apply non è riuscito")));
    }
    invalidate_status(&dir);
    Ok(ok(json!({ "ok": true })))
}

fn show(host: &dyn Host, request: &Request) -> Answer {
    let rev = request.filled("rev").unwrap_or("HEAD");
    // The value goes into `<rev>:<file>`: no spaces, no colon, no range.
    let shaped = rev.len() <= 200 && rev.chars().all(|c| c.is_ascii_alphanumeric() || "_./^~@{}-".contains(c));
    if !shaped || rev.contains("..") {
        return Err(fail(400, "invalid rev"));
    }
    let side = request.param("side");
    if side.is_some_and(|s| s != "index") {
        return Err(fail(400, "invalid side"));
    }
    let (dir, file) = path_and_file(host, request, "path and file required")?;
    let label = "Git show error";
    let root = exec::git(&dir, &["rev-parse", "--show-toplevel"], QUERY).map(|d| d.stdout.trim().to_owned()).unwrap_or_default();
    let file = format!("{}{file}", repo_prefix(&dir, &root).0);
    let spec = if side == Some("index") { format!(":0:{file}") } else { format!("{rev}:{file}") };
    let done = exec::git(&dir, &["show", &spec], QUERY).map_err(failed(label))?;
    Ok(Response::text(if done.ok() { done.stdout } else { String::new() }))
}

fn line_changes(host: &dyn Host, request: &Request) -> Answer {
    let (dir, file) = path_and_file(host, request, "path and file parameters required")?;
    let diff = read(&dir, &["diff", "HEAD", "--", file]).map(|d| d.stdout).unwrap_or_default();
    let changes: Vec<Value> = diff
        .split('\n')
        .filter_map(hunk_header)
        .map(|(_, old_count, start, count, _)| {
            let (to, kind) = match (old_count, count) {
                (0, n) if n > 0 => (start + n - 1, "added"),
                (o, 0) if o > 0 => (start, "deleted"),
                (_, n) => (start + n - 1, "modified"),
            };
            json!({ "from": start, "to": to, "type": kind })
        })
        .collect();
    Ok(ok(json!({ "changes": changes })))
}

// --- branches, log, commits --------------------------------------------------

const BRANCH_FORMAT: &str = "--format=%(refname)|%(refname:short)|%(HEAD)|%(upstream:short)|%(upstream:track,nobracket)";

fn branch_line(line: &str) -> Option<Value> {
    if line.trim().is_empty() {
        return None;
    }
    let mut parts = line.split('|');
    let (refname, name) = (parts.next().filter(|p| !p.is_empty())?, parts.next().filter(|p| !p.is_empty())?);
    if refname.ends_with("/HEAD") {
        return None;
    }
    let current = parts.next() == Some("*");
    let upstream = parts.next().unwrap_or_default();
    let track = parts.next().unwrap_or_default();
    let remote = refname.starts_with("refs/remotes/");
    let count = |word: &str| {
        if remote || upstream.is_empty() {
            return 0u64;
        }
        track.split(", ").find_map(|p| p.strip_prefix(word)).and_then(|n| n.parse().ok()).unwrap_or(0)
    };
    let mut out = json!({ "name": name, "current": current, "isRemote": remote, "ahead": count("ahead "), "behind": count("behind ") });
    if remote {
        match name.split_once('/').filter(|(r, _)| !r.is_empty()) {
            Some((r, short)) => {
                out["remote"] = r.into();
                out["shortName"] = short.into();
            }
            None => out["shortName"] = name.into(),
        }
    }
    Some(out)
}

fn head_entry(name: &str) -> Value {
    json!({ "name": name, "current": true, "isRemote": false, "ahead": 0, "behind": 0 })
}

fn branches(host: &dyn Host, request: &Request) -> Answer {
    let dir = query_path(host, request)?;
    let label = "Git branches error";
    let done = exec::git(&dir, &["branch", "-a", BRANCH_FORMAT], QUERY).map_err(failed(label))?;
    let mut list: Vec<Value> = done.stdout.trim().split('\n').filter_map(branch_line).collect();
    let line = |args: &[&str]| exec::git(&dir, args, QUERY).map(|d| d.stdout.trim().to_owned()).unwrap_or_default();
    // A detached HEAD: no branch is current.
    if !list.is_empty() && !list.iter().any(|b| b["current"] == true) {
        let head = line(&["rev-parse", "--short", "HEAD"]);
        if !head.is_empty() {
            list.insert(0, head_entry(&head));
        }
    }
    // A repository with no commit: git lists nothing, HEAD still has a name.
    if list.is_empty() {
        let head = line(&["symbolic-ref", "--short", "HEAD"]);
        if !head.is_empty() {
            list.push(head_entry(&head));
        }
    }
    Ok(ok(list.into()))
}

fn log(host: &dyn Host, request: &Request) -> Answer {
    let limit = leading_int(request.filled("limit").unwrap_or("20")).map_or("NaN".to_owned(), |n| n.to_string());
    let dir = query_path(host, request)?;
    let label = "Git log error";
    let prefix = repo_prefix(&dir, &toplevel(&dir, label)?).0;
    let max = format!("--max-count={limit}");
    let mut args = vec!["log", &max, "--format=%H|%h|%s|%an|%ar|%aI"];
    if !prefix.is_empty() {
        args.extend(["--", prefix.trim_end_matches('/')]);
    }
    let done = exec::git(&dir, &args, QUERY).map_err(failed(label))?;
    let commits: Vec<Value> = done.stdout.trim().split('\n').filter(|l| !l.is_empty()).map(commit_line).collect();
    Ok(ok(commits.into()))
}

/// `%H|%h|%s|%an|%ar|%aI`; a field the line does not have is left out.
fn commit_line(line: &str) -> Value {
    let names = ["hash", "shortHash", "message", "author", "ago", "date"];
    Value::Object(names.iter().zip(line.split('|')).map(|(k, v)| ((*k).to_owned(), v.into())).collect())
}

fn commit_files(host: &dyn Host, request: &Request) -> Answer {
    let (Some(dir), Some(hash)) = (request.filled("path"), request.filled("hash")) else {
        return Err(fail(400, "path and hash required"));
    };
    if !(4..=64).contains(&hash.len()) || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(fail(400, "invalid hash"));
    }
    let dir = allowed_path(host, dir)?;
    let label = "Git commit-files error";
    let prefix = repo_prefix(&dir, &toplevel(&dir, label)?).0;
    let show = |args: &[&str]| {
        let mut all = vec!["show"];
        all.extend_from_slice(args);
        all.push(hash);
        match exec::git(&dir, &all, QUERY) {
            Ok(done) if done.ok() => done.stdout,
            _ => String::new(),
        }
    };
    let (names, numstat, meta) = std::thread::scope(|scope| {
        let names = scope.spawn(|| show(&["--name-status", "-z", "--format="]));
        let numstat = scope.spawn(|| show(&["--numstat", "-z", "--format="]));
        let meta = show(&["-s", "--format=%H|%h|%s|%an|%ar|%aI"]);
        (names.join().unwrap_or_default(), numstat.join().unwrap_or_default(), meta)
    });
    if meta.trim().is_empty() {
        return Err(fail(404, "Commit not found"));
    }
    let mut out = commit_line(meta.trim());
    for name in ["hash", "shortHash", "message", "author", "ago", "date"] {
        if out.get(name).is_none() {
            out[name] = "".into();
        }
    }
    let counts = parse_numstat(&numstat);
    let mut fields = names.split('\0');
    let mut files = Vec::new();
    while let Some(raw) = fields.next() {
        let mut chars = raw.chars();
        let Some(status) = chars.next().filter(|c| c.is_ascii_uppercase() && chars.all(|d| d.is_ascii_digit())) else { continue };
        let orig = if matches!(status, 'R' | 'C') { fields.next().filter(|o| !o.is_empty()) } else { None };
        let Some(path) = fields.next().filter(|p| !p.is_empty()) else { continue };
        let Some(scoped) = path.strip_prefix(&prefix).filter(|p| !p.is_empty()) else { continue };
        let stat = counts.get(path).copied().unwrap_or(Stat { added: 0, removed: 0, binary: false });
        let mut file = stat.json();
        file["path"] = scoped.into();
        file["status"] = status.to_string().into();
        if let Some(orig) = orig {
            file["origPath"] = orig.strip_prefix(&prefix).unwrap_or(orig).into();
        }
        files.push(file);
    }
    out["files"] = files.into();
    Ok(ok(out))
}

// --- index and working tree ---------------------------------------------------

/// The JSON body with `path` resolved and `file` or `files`.
fn body_files(host: &dyn Host, request: &Request) -> Result<(PathBuf, Vec<String>), Response> {
    let body = request.json();
    let files: Vec<String> = match body.get("files").and_then(Value::as_array) {
        Some(list) => list.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
        None => field(&body, "file").map(str::to_owned).into_iter().collect(),
    };
    let (Some(path), false) = (field(&body, "path"), files.is_empty()) else {
        return Err(fail(400, "path and file(s) required"));
    };
    Ok((allowed_path(host, path)?, files))
}

/// One process for the whole batch; one per file only to name the failures.
fn batch(dir: &Path, command: &[&str], files: &[String], label: &'static str) -> Result<Vec<String>, Response> {
    let run = |paths: &[&str]| {
        let mut args = command.to_vec();
        args.push("--");
        args.extend_from_slice(paths);
        exec::git(dir, &args, WRITE).map(|d| d.ok()).map_err(failed(label))
    };
    let all: Vec<&str> = files.iter().map(String::as_str).collect();
    if run(&all)? {
        return Ok(Vec::new());
    }
    let mut refused = Vec::new();
    for file in &all {
        if !run(&[file])? {
            refused.push((*file).to_owned());
        }
    }
    Ok(refused)
}

fn settled(dir: &Path, failed: Vec<String>, message: &str) -> Answer {
    if !failed.is_empty() {
        return Err(json_status(400, json!({ "ok": false, "error": message, "failed": failed })));
    }
    invalidate_status(dir);
    Ok(ok(json!({ "ok": true })))
}

fn stage(host: &dyn Host, request: &Request) -> Answer {
    let (dir, files) = body_files(host, request)?;
    let refused = batch(&dir, &["add"], &files, "Stage error")?;
    settled(&dir, refused, "Failed to stage some files")
}

fn unstage(host: &dyn Host, request: &Request) -> Answer {
    let (dir, files) = body_files(host, request)?;
    let refused = batch(&dir, &["reset", "HEAD"], &files, "Unstage error")?;
    settled(&dir, refused, "Failed to unstage some files")
}

/// Is `dir` inside a repository of its own, and not one that only contains it?
fn is_own_root(dir: &Path) -> bool {
    let Ok(done) = exec::git(dir, &["rev-parse", "--show-toplevel"], QUERY) else { return false };
    if !done.ok() || done.stdout.trim().is_empty() {
        return false;
    }
    let top = paths::real_or_same(Path::new(done.stdout.trim()));
    let real = paths::real_or_same(dir);
    if top == real {
        return true;
    }
    if real.components().any(|c| c.as_os_str() == "worktrees") {
        return false;
    }
    let home = paths::real_or_same(&exec::home_dir());
    !(paths::is_inside(&home, &top) || top.parent().is_none())
}

fn stage_all(host: &dyn Host, request: &Request) -> Answer {
    let (_, dir) = body_path(host, request)?;
    if !is_own_root(&dir) {
        return Err(fail(400, "Not inside a git repo of its own"));
    }
    // `-- .` keeps a subfolder from staging the rest of its repository.
    act(&dir, &["add", "-A", "--", "."], WRITE, "Stage-all failed", "Stage-all error")?;
    Ok(ok(json!({ "ok": true })))
}

fn unstage_all(host: &dyn Host, request: &Request) -> Answer {
    let (_, dir) = body_path(host, request)?;
    let done = exec::git(&dir, &["reset", "HEAD", "--", "."], WRITE).map_err(failed("Unstage-all error"))?;
    // reset exits 1 when differences remain: only a real error counts.
    let lower = done.stderr.to_lowercase();
    if !done.ok() && (lower.contains("fatal") || lower.contains("error:")) {
        return Err(fail(400, or_said(&done.stderr, "Unstage-all failed")));
    }
    invalidate_status(&dir);
    Ok(ok(json!({ "ok": true })))
}

fn discard(host: &dyn Host, request: &Request) -> Answer {
    let (dir, files) = body_files(host, request)?;
    let label = "Discard error";
    let mut refused = Vec::new();
    for file in &files {
        let status = read(&dir, &["status", "--porcelain", "--", file]).map_err(failed(label))?;
        let done = if status.stdout.trim().starts_with("??") {
            // git has no copy of it: to the trash, and only from inside the folder.
            let path = paths::resolve(dir.join(file));
            path != dir && paths::is_inside(&path, &dir) && path.exists() && trash::move_to_trash(&path).is_ok()
        } else {
            exec::git(&dir, &["checkout", "--", file], WRITE).map_err(failed(label))?.ok()
        };
        if !done {
            refused.push(file.clone());
        }
    }
    let partial = !refused.is_empty() && refused.len() < files.len();
    if partial {
        invalidate_status(&dir);
    }
    settled(&dir, refused, "Failed to discard some files")
}

fn diff_summary(host: &dyn Host, request: &Request) -> Answer {
    let dir = query_path(host, request)?;
    let label = "Diff summary error";
    let stat = read(&dir, &["diff", "--stat", "HEAD"]).map_err(failed(label))?;
    let status = read(&dir, &["status", "--porcelain", "-z"]).map_err(failed(label))?;
    let [mut added, mut modified, mut deleted, mut untracked]: [Vec<String>; 4] = Default::default();
    for entry in parse_porcelain(&status.stdout) {
        let name = entry.path.rsplit('/').next().filter(|n| !n.is_empty()).unwrap_or(&entry.path).to_owned();
        match entry.status.trim() {
            "??" => untracked.push(name),
            "A" | "AM" => added.push(name),
            "D" => deleted.push(name),
            _ => modified.push(name),
        }
    }
    let parts: Vec<String> = [(&modified, "update", ""), (&added, "add", ""), (&deleted, "remove", ""), (&untracked, "add", "new ")]
        .into_iter()
        .filter(|(list, _, _)| !list.is_empty())
        .map(|(list, verb, new)| match list.len() {
            1..=3 => format!("{verb} {}", list.join(", ")),
            n => format!("{verb} {n} {new}files"),
        })
        .collect();
    let message = if parts.is_empty() { "chore: minor changes".to_owned() } else { parts.join("; ") };
    Ok(ok(json!({
        "message": message,
        "stat": stat.stdout.trim(),
        "files": { "added": added, "modified": modified, "deleted": deleted, "untracked": untracked },
    })))
}

fn commit(host: &dyn Host, request: &Request) -> Answer {
    let body = request.json();
    let (Some(path), Some(message)) = (field(&body, "path"), field(&body, "message")) else {
        return Err(fail(400, "path and message required"));
    };
    let dir = allowed_path(host, path)?;
    let label = "Commit error";
    let files: Vec<String> = body["files"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
    if !files.is_empty() {
        let refused = batch(&dir, &["add"], &files, label)?;
        if !refused.is_empty() {
            return Err(json_status(400, json!({ "ok": false, "error": "Failed to stage some files", "failed": refused })));
        }
    }
    let run = Run { cwd: Some(dir.clone()), env: exec::identity_env(&dir), stdin: None };
    let done = exec::run(&["git", "commit", "-m", message], run, COMMIT).map_err(failed(label))?;
    if !done.ok() {
        return Err(fail(400, or_said(&done.stderr, "Commit failed")));
    }
    invalidate_status(&dir);
    Ok(ok(json!({ "ok": true, "output": done.stdout.trim() })))
}

// --- network -------------------------------------------------------------------

/// git talking to a remote: no prompt on a terminal nobody sees, and a deadline
/// that takes ssh and the credential helper with it.
fn network(host: &dyn Host, dir: &Path, args: &[&str], timeout: Duration, verb: &str) -> Result<exec::Output, Response> {
    host.network_gate().map_err(|e| fail(400, e))?;
    let ssh = std::env::var("GIT_SSH_COMMAND").unwrap_or_else(|_| "ssh -oBatchMode=yes".into());
    let env = [("GIT_TERMINAL_PROMPT", "0"), ("GIT_SSH_COMMAND", &ssh), ("GIT_ASKPASS", ""), ("SSH_ASKPASS", "")]
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .to_vec();
    let argv: Vec<&str> = std::iter::once("git").chain(args.iter().copied()).collect();
    let done = exec::run(&argv, Run { cwd: Some(dir.to_path_buf()), env, stdin: None }, timeout).map_err(|e| fail(400, e.to_string()))?;
    if done.timed_out {
        return Err(fail(504, format!("{verb}: the remote is not answering (timeout)")));
    }
    if !done.ok() {
        return Err(fail(400, or_said(&done.stderr, &format!("{verb} failed"))));
    }
    Ok(done)
}

fn said(done: &exec::Output) -> &str {
    let out = done.stdout.trim();
    if out.is_empty() { done.stderr.trim() } else { out }
}

fn pull(host: &dyn Host, request: &Request) -> Answer {
    let (_, dir) = body_path(host, request)?;
    let done = network(host, &dir, &["pull"], WRITE, "Pull")?;
    invalidate_status(&dir);
    Ok(ok(json!({ "ok": true, "output": done.stdout.trim() })))
}

fn fetch(host: &dyn Host, request: &Request) -> Answer {
    let (_, dir) = body_path(host, request)?;
    let done = network(host, &dir, &["fetch", "--all", "--prune"], Duration::from_secs(60), "Fetch")?;
    // git prints each ref it moved on stderr, and nothing when it brought nothing.
    if !done.stderr.trim().is_empty() {
        invalidate_status(&dir);
    }
    Ok(ok(json!({ "ok": true, "output": said(&done) })))
}

fn push(host: &dyn Host, request: &Request) -> Answer {
    let (_, dir) = body_path(host, request)?;
    let line = |args: &[&str]| exec::git(&dir, args, QUERY).map(|d| d.stdout.trim().to_owned()).map_err(failed("Push error"));
    let branch = line(&["rev-parse", "--abbrev-ref", "HEAD"])?;
    let configured = line(&["config", &format!("branch.{branch}.remote")])?;
    let remote = if configured.is_empty() { "origin" } else { &configured };
    // `-u` for a branch with no upstream, or ahead/behind stay at zero.
    let args: &[&str] = if configured.is_empty() { &["push", "-u", remote, &branch] } else { &["push", remote, &branch] };
    let done = network(host, &dir, args, WRITE, "Push")?;
    invalidate_status(&dir);
    Ok(ok(json!({ "ok": true, "output": said(&done) })))
}

// --- repository ----------------------------------------------------------------

fn init(host: &dyn Host, request: &Request) -> Answer {
    let (_, dir) = body_path(host, request)?;
    if !dir.exists() {
        return Err(fail(404, "directory not found"));
    }
    act(&dir, &["init"], WRITE, "git init failed", "Git init error")?;
    Ok(ok(json!({ "ok": true })))
}

/// `path` and a `name` that can be a ref, for the branch and remote routes.
fn named(host: &dyn Host, body: &Value, what: &str) -> Result<(PathBuf, String), Response> {
    let (Some(path), Some(name)) = (field(body, "path"), field(body, "name")) else {
        return Err(fail(400, "path and name required"));
    };
    if !valid_ref(name) {
        return Err(fail(400, format!("Invalid {what} name")));
    }
    Ok((allowed_path(host, path)?, name.to_owned()))
}

fn create_branch(host: &dyn Host, request: &Request) -> Answer {
    let body = request.json();
    let (dir, name) = named(host, &body, "branch")?;
    let args: &[&str] = if body["checkout"] == false { &["branch", &name] } else { &["checkout", "-b", &name] };
    act(&dir, args, QUERY, "Create branch failed", "Create branch error")?;
    Ok(ok(json!({ "ok": true, "branch": name })))
}

fn delete_branch(host: &dyn Host, request: &Request) -> Answer {
    let body = request.json();
    let (dir, name) = named(host, &body, "branch")?;
    let force = !matches!(body["force"], Value::Null | Value::Bool(false));
    act(&dir, &["branch", if force { "-D" } else { "-d" }, &name], WRITE, "Delete branch failed", "Delete branch error")?;
    Ok(ok(json!({ "ok": true })))
}

fn checkout(host: &dyn Host, request: &Request) -> Answer {
    let body = request.json();
    let (Some(path), Some(branch)) = (field(&body, "path"), field(&body, "branch")) else {
        return Err(fail(400, "path and branch required"));
    };
    if !valid_ref(branch) {
        return Err(fail(400, "Invalid branch name"));
    }
    let dir = allowed_path(host, path)?;
    // `switch`, not `checkout`: on a remote name checkout detaches HEAD silently.
    act(&dir, &["switch", "--", branch], WRITE, "Checkout failed", "Checkout error")?;
    Ok(ok(json!({ "ok": true, "branch": branch })))
}

fn remotes(host: &dyn Host, request: &Request) -> Answer {
    let dir = query_path(host, request)?;
    let done = exec::git(&dir, &["remote", "-v"], QUERY).map_err(failed("Git remotes error"))?;
    let mut seen = HashSet::new();
    let mut order: Vec<(String, String, String)> = Vec::new();
    for line in done.stdout.trim().split('\n') {
        let mut parts = line.split_whitespace();
        let (Some(name), Some(url), Some(kind)) = (parts.next(), parts.next(), parts.next()) else { continue };
        if seen.insert(name.to_owned()) {
            order.push((name.to_owned(), String::new(), String::new()));
        }
        let Some(entry) = order.iter_mut().find(|e| e.0 == name) else { continue };
        match kind {
            "(fetch)" => entry.1 = url.to_owned(),
            "(push)" => entry.2 = url.to_owned(),
            _ => {}
        }
    }
    let list: Vec<Value> = order.into_iter().map(|(name, fetch, push)| json!({ "name": name, "fetchUrl": fetch, "pushUrl": push })).collect();
    Ok(ok(list.into()))
}

fn remote_add(host: &dyn Host, request: &Request) -> Answer {
    let body = request.json();
    let (Some(_), Some(_), Some(_)) = (field(&body, "path"), field(&body, "name"), body.get("url").filter(|u| !u.is_null() && *u != "")) else {
        return Err(fail(400, "path, name, and url required"));
    };
    if !field(&body, "name").is_some_and(valid_ref) {
        return Err(fail(400, "Invalid remote name"));
    }
    let url = body["url"].as_str().filter(|u| !u.starts_with('-')).ok_or_else(|| fail(400, "Invalid remote url"))?;
    let (dir, name) = named(host, &body, "remote")?;
    act(&dir, &["remote", "add", &name, url], WRITE, "Remote add failed", "Remote add error")?;
    Ok(ok(json!({ "ok": true })))
}

fn remote_remove(host: &dyn Host, request: &Request) -> Answer {
    let (dir, name) = named(host, &request.json(), "remote")?;
    act(&dir, &["remote", "remove", &name], WRITE, "Remote remove failed", "Remote remove error")?;
    Ok(ok(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_dates_read_as_git_prints_them() {
        for (ago, expected) in [(5, "5 seconds ago"), (89, "89 seconds ago"), (90, "2 minutes ago"), (86_400 * 13, "13 days ago"), (86_400 * 400, "1 year, 1 month ago")] {
            assert_eq!(relative_date(1_000_000_000 - ago, 1_000_000_000), expected);
        }
    }

    /// D3D-01: the person's switch leaves the status to git the program.
    #[test]
    fn a_status_switched_off_is_read_by_git_and_says_the_same() {
        let dir = std::env::temp_dir().join(format!("status-switch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(exec::git(&dir, &["init", "-q", "-b", "main"], WRITE).unwrap().ok());
        std::fs::write(dir.join("a.txt"), "x").unwrap();
        let files = |in_process| serde_json::from_str::<Value>(&status_with(&dir, in_process).unwrap().unwrap()).unwrap()["files"].clone();
        let calls = || crate::native::snapshots().0["calls"].as_u64().unwrap();
        let before = calls();
        let by_git = files(false);
        assert_eq!(calls(), before);
        assert_eq!(by_git, files(true));
        assert!(calls() > before);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// @covers GIT-HUNK-01
    #[test]
    fn a_patch_renumbers_the_new_side() {
        let diff = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,2 +1,3 @@\n a\n+x\n b\n@@ -9,2 +10,2 @@ fn y\n-c\n+d\n e\n";
        let (header, hunks) = parse_diff(diff);
        let patch = build_patch(header, &hunks, &[json!(1)]).unwrap();
        assert!(patch.contains("@@ -9,2 +9,2 @@ fn y\n-c\n+d\n e\n"), "{patch}");
    }
}
