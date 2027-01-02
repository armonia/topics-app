//! `server/services/worktree-gc-saved.ts`: is this folder saved in full? The one
//! rule of `worktree_gc_mode = saved`, asked by every timed road that removes a
//! folder, through `gate.rs`. It answers `None` only when it could read
//! everything and found nothing the machine would miss; any doubt, or a read
//! that fails, is a reason. A commit on a local branch only is NOT saved here.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use regex::Regex;
use topics_server_core::rusqlite::{self, params_from_iter, Connection};
use topics_server_core::{js, Db};
use topics_server_files::{exec, paths};

use super::disk::{canonical_text, inside};
use super::process_cwds::ProcessRead;
use super::salvage::only_in_folder;
use super::session_reap::RESUME_WINDOW_MS;
use super::slim::shown_by_tests;
use crate::api::{git, run_git, LONG};
use crate::lifecycle::{list_repo_worktrees, path_key, read_lock_off_disk, worktree_admin_dir};

/// `repo`: the main checkout the folder belongs to. `branch`: the one its row or
/// git's list names.
#[derive(Debug, Clone, PartialEq)]
pub struct CleanupFolder {
    pub path: String,
    pub repo: String,
    pub branch: Option<String>,
    pub id: Option<String>,
    /// The card whose closing asks: its own chats do not hold the folder.
    pub closed_card: Option<String>,
}

const LS_REMOTE_TIMEOUT: Duration = Duration::from_secs(30);
const MEMO_TTL_MS: i64 = 60_000;

/// An answer good for a minute, per repository.
struct Memo<T>(Mutex<HashMap<String, (i64, T)>>);

impl<T: Clone> Memo<T> {
    fn get(&self, key: &str, now: i64, ask: impl FnOnce() -> T) -> T {
        let mut known = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((at, answer)) = known.get(key) {
            if now - at < MEMO_TTL_MS {
                return answer.clone();
            }
        }
        let answer = ask();
        known.insert(key.to_owned(), (now, answer.clone()));
        answer
    }
}

impl<T> Default for Memo<T> {
    fn default() -> Self {
        Memo(Mutex::default())
    }
}

#[derive(Debug, Clone)]
struct Tips {
    tips: Vec<String>,
    unread: Vec<String>,
}

/// Asked to the remotes themselves (`ls-remote`), never to `refs/remotes`: those
/// still name a branch that was deleted over there. The head a forge keeps for each
/// pull request counts too: after a squash merge and a deleted branch it is what
/// still holds the commits. A remote without those refs answers with its branches.
fn remote_tips(repo: &Path) -> Tips {
    let list = git(repo, &["remote"]);
    if !list.ok() {
        return Tips { tips: Vec::new(), unread: vec!["git remote".into()] };
    }
    let (mut tips, mut known, mut unread) = (Vec::new(), HashSet::new(), Vec::new());
    for name in list.stdout.split('\n').map(str::trim).filter(|l| !l.is_empty()) {
        let env = vec![("GIT_TERMINAL_PROMPT".to_owned(), "0".to_owned())];
        let out = run_git(repo, &["ls-remote", name, "refs/heads/*", "refs/pull/*/head"], env, LS_REMOTE_TIMEOUT);
        if !out.ok() {
            unread.push(name.to_owned());
            continue;
        }
        for line in out.stdout.split('\n') {
            let sha = line.split('\t').next().unwrap_or("");
            let is_sha = matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
            if is_sha && known.insert(sha.to_owned()) {
                tips.push(sha.to_owned());
            }
        }
    }
    Tips { tips, unread }
}

/// The head of the local `main` of a project that never publishes: there it is
/// where work is saved, and a remote, if any, is an archive that stands still.
fn local_main_where_nothing_is_published(db: &Db, repo: &Path) -> Option<String> {
    let silent: Vec<Option<String>> = db
        .read_blocking(|c| {
            c.prepare("SELECT path FROM projects WHERE publish_mode = 'none'")?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .ok()?;
    let here = canonical_text(&repo.to_string_lossy());
    silent.iter().flatten().any(|path| canonical_text(path) == here).then_some(())?;
    let head = git(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{}^{{commit}}", topics_server_core::work_branch::of(repo))]);
    head.ok().then(|| head.stdout.trim().to_owned())
}

/// A symbolic link of the main checkout with the paths it stands for.
#[derive(Debug, Clone)]
struct Link {
    link: String,
    targets: Vec<String>,
}

/// Every symbolic link of a checkout, or `None` when they could not all be read.
fn links_of(repo: &Path) -> Option<Vec<Link>> {
    let mut out = Vec::new();
    let mut stack: Vec<PathBuf> = vec![repo.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir).ok()? {
            let entry = entry.ok()?;
            if entry.file_name() == ".git" {
                continue;
            }
            let kind = entry.file_type().ok()?;
            let path = entry.path();
            if kind.is_dir() {
                stack.push(path);
            } else if kind.is_symlink() {
                let mut targets = Vec::new();
                if let Ok(to) = fs::read_link(&path) {
                    targets.push(paths::text(&paths::resolve(dir.join(to))));
                }
                // It leads nowhere: the first spelling is all there is.
                if let Ok(real) = fs::canonicalize(&path) {
                    targets.push(real.to_string_lossy().into_owned());
                }
                out.push(Link { link: path.to_string_lossy().into_owned(), targets });
            }
        }
    }
    Some(out)
}

/// What the answers about one repository are shared through; one per gate.
#[derive(Default)]
pub struct SavedMemo {
    tips: Memo<Tips>,
    links: Memo<Option<Vec<Link>>>,
}

pub struct SavedSources<'a> {
    /// Cards, agents and chats. `None`: nobody can say who uses the folder, so it stays.
    pub db: Option<&'a Db>,
    pub read_processes: &'a dyn Fn() -> ProcessRead,
    pub now_ms: i64,
    pub memo: &'a SavedMemo,
}

/// A line of `git status --porcelain --ignored` that is not `node_modules`: the
/// only ignored thing nobody can miss.
fn is_kept_by_status(line: &str) -> bool {
    if line.trim().is_empty() {
        return false;
    }
    let path: String = line.chars().skip(3).collect();
    let path = path.trim();
    let path = path.strip_suffix('/').unwrap_or(path);
    path != "node_modules" && !path.ends_with("/node_modules")
}

/// Precious names: always the worktree's own work, whatever folder they are in.
fn is_precious(path: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(^|/)(\.env[^/]*|[^/]*\.local\.json|[^/]*\.sqlite[^/]*|[^/]*\.db|[^/]*\.pem|[^/]*\.key|\.claude-task-summary\.md)$").expect("static pattern"))
        .is_match(path)
}

/// The exact files the scripts of this repo write, whole path anchored.
fn is_script_output(path: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(concat!(
            r"^\.cache/checks/(client-app|client-node|client-tests|server|e2e|relay)\.tsbuildinfo$",
            r"|^\.cache/checks/eslint-(client|relay|server)-[0-9a-f]{16}\.cache$",
            r"|^desktop-tauri/src-tauri/binaries/(topics-server|turn-host|pty-bridge|webrtc-bridge)-((aarch64|x86_64|universal)-apple-darwin|x86_64-pc-windows-msvc\.exe|x86_64-unknown-linux-gnu)$",
            r"|^design-conformity\.json$",
            r"|^openspec/coverage-map\.json$",
        ))
        .expect("static pattern")
    })
    .is_match(path)
}

/// Ceilings for comparing an ignored folder with its copy in the main checkout.
const COMPARE_MAX_FILES: usize = 500;
const COMPARE_MAX_BYTES: u64 = 512 * 1024 * 1024;
const CHUNK: usize = 1024 * 1024;

fn same_bytes(a: &Path, b: &Path, size: u64) -> std::io::Result<bool> {
    let (mut fa, mut fb) = (fs::File::open(a)?, fs::File::open(b)?);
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

/// Every regular file under `dir`; `None` when something else is in there, a
/// folder cannot be read or there are too many.
fn list_files(dir: &Path, rel: &str, out: &mut Vec<String>) -> Option<()> {
    for entry in fs::read_dir(dir.join(rel)).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let below = if rel.is_empty() { name } else { format!("{rel}/{name}") };
        let kind = entry.file_type().ok()?;
        if kind.is_dir() {
            list_files(dir, &below, out)?;
        } else if kind.is_file() {
            out.push(below);
            if out.len() > COMPARE_MAX_FILES {
                return None;
            }
        } else {
            return None;
        }
    }
    Some(())
}

/// Is EVERY file at the ignored path `p` a script output by exact name, or a byte
/// copy of the same path in the main checkout? A precious name, a link (even at
/// `p` itself), an unreadable folder or a ceiling passed answers no.
fn is_rebuilt_or_copied(p: &str, worktree: &Path, main: &Path) -> bool {
    let rel = p.strip_suffix('/').unwrap_or(p);
    let Ok(top) = fs::symlink_metadata(worktree.join(rel)) else { return false };
    let mut inside = Vec::new();
    if top.is_dir() {
        if list_files(&worktree.join(rel), "", &mut inside).is_none() {
            return false;
        }
    } else if top.is_file() {
        inside.push(String::new());
    } else {
        return false;
    }
    let (mut files, mut bytes) = (COMPARE_MAX_FILES, COMPARE_MAX_BYTES);
    inside.iter().all(|f| {
        let file = if f.is_empty() { rel.to_owned() } else { format!("{rel}/{f}") };
        if is_precious(&file) {
            return false;
        }
        if is_script_output(&file) {
            return true;
        }
        let (a, b) = (worktree.join(&file), main.join(&file));
        let (Ok(sa), Ok(sb)) = (fs::metadata(&a), fs::metadata(&b)) else { return false };
        if !sa.is_file() || !sb.is_file() || sa.len() != sb.len() || files == 0 || sa.len() > bytes {
            return false;
        }
        files -= 1;
        bytes -= sa.len();
        same_bytes(&a, &b, sa.len()).unwrap_or(false)
    })
}

/// The first file git does not hold: changed, never added, or ignored. Asked of
/// git by presence, never by name: `out/`, `build/` and `*.log` are regenerable
/// only until a person puts a video in there.
pub fn file_only_in_folder(path: &Path, repo: &Path) -> Option<String> {
    file_git_does_not_hold(path, repo, &|_| false)
}

/// The same for a folder about to go to a Trash, which takes it whole: what a run of tests
/// showed can be looked at there, and does not keep the folder where it is.
pub(super) fn file_that_keeps(path: &Path, repo: &Path) -> Option<String> {
    file_git_does_not_hold(path, repo, &shown_by_tests)
}

fn file_git_does_not_hold(path: &Path, repo: &Path, goes_along: &dyn Fn(&str) -> bool) -> Option<String> {
    // `matching`: the path the ignore rule names (`client/node_modules/`), neither each file inside it nor the folder above.
    let status = run_git(path, &["--no-optional-locks", "status", "--porcelain=v1", "--ignored=matching", "--ignore-submodules=none"], Vec::new(), LONG);
    if !status.ok() {
        return Some("git non risponde".into());
    }
    if !status.complete() {
        return Some(format!("git non legge tutta la cartella: {}", status.stderr.trim()));
    }
    let lines: Vec<&str> = status.stdout.split('\n').filter(|l| is_kept_by_status(l)).collect();
    let tail = |l: &str| l.chars().skip(3).collect::<String>();
    if let Some(changed) = lines.iter().find(|l| !l.starts_with("!! ")) {
        return Some(format!("file non salvati: {}", tail(changed)));
    }
    lines.iter().map(|l| tail(l)).find(|p| !goes_along(p) && !is_rebuilt_or_copied(p, path, repo)).map(|p| format!("file ignorato suo: {p}"))
}

/// Every spelling of a folder: as stored, resolved, as the volume stores it.
fn names_of(path: &str) -> Vec<String> {
    let mut names = vec![path.to_owned()];
    let mut add = |name: String| {
        if !names.contains(&name) {
            names.push(name);
        }
    };
    add(canonical_text(path));
    if let Ok(real) = Path::new(path).canonicalize() {
        add(real.to_string_lossy().into_owned());
    }
    names
}

fn marks(n: usize) -> String {
    vec!["?"; n].join(", ")
}

/// An open card, an agent that runs or can be resumed, or an open chat. A table
/// that cannot be read is an error.
fn used_by(f: &CleanupFolder, names: &[String], branches: &[String], c: &Connection, now_ms: i64) -> rusqlite::Result<Option<String>> {
    let rows: Vec<(String, Option<String>)> = c
        .prepare(&format!("SELECT id, branch_name AS branch FROM worktrees WHERE abs_path IN ({})", marks(names.len())))?
        .query_map(params_from_iter(names), |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut ids: Vec<String> = Vec::new();
    for id in rows.iter().map(|r| &r.0).chain(f.id.iter()) {
        if !ids.contains(id) {
            ids.push(id.clone());
        }
    }
    let mut all: Vec<String> = branches.to_vec();
    for branch in rows.iter().filter_map(|r| r.1.as_ref()) {
        if !all.contains(branch) {
            all.push(branch.clone());
        }
    }
    // Every chat of the folder, not the first one: several can share it, each with a card of its own.
    let sql = format!(
        "SELECT status FROM tasks WHERE COALESCE(archived, 0) = 0 AND status <> 'done' AND (
           assigned_topic_id IN (SELECT id FROM topics WHERE worktree_id IN ({ids}))
           OR id IN (SELECT task_id FROM task_attempts WHERE state <> 'discarded' AND worktree_id IN ({ids}))
           OR delivery_branch IN ({all})) LIMIT 1",
        ids = marks(ids.len()),
        all = marks(all.len()),
    );
    let asked = ids.iter().chain(&ids).chain(&all);
    let card: Option<String> = c.prepare(&sql)?.query_map(params_from_iter(asked), |r| r.get(0))?.next().transpose()?;
    if let Some(status) = card {
        return Ok(Some(format!("card non chiusa: {status}")));
    }

    let is_inside = |p: &str| [p.to_owned(), canonical_text(p)].iter().any(|spelling| names.iter().any(|n| inside(spelling, n)));
    // A closed card resumes nothing: only an agent still running counts for it.
    let resumable = if f.closed_card.is_some() { "" } else { " OR ended_at IS NULL OR ended_at > ?" };
    let since = f.closed_card.is_none().then(|| js::iso_time(now_ms - RESUME_WINDOW_MS));
    let agents: Vec<String> = c
        .prepare(&format!("SELECT cwd FROM subagents WHERE cwd IS NOT NULL AND (state = 'running'{resumable})"))?
        .query_map(params_from_iter(since), |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    if agents.iter().any(|cwd| is_inside(cwd)) {
        return Ok(Some("agente in corso o riprendibile".into()));
    }
    // The chats of the card that is closing are over with it; anybody else's still holds.
    let own: HashSet<String> = match &f.closed_card {
        Some(card) => c
            .prepare("SELECT assigned_topic_id FROM tasks WHERE id = ?1 UNION SELECT topic_id FROM task_attempts WHERE task_id = ?1")?
            .query_map([card], |r| r.get::<_, Option<String>>(0))?
            .filter_map(rusqlite::Result::transpose)
            .collect::<rusqlite::Result<_>>()?,
        None => HashSet::new(),
    };
    // Two reads, each on `idx_topics_archived`: COALESCE walked every chat ever made. No value still means open.
    let chats: Vec<(String, Option<String>, Option<String>)> = c
        .prepare(
            "SELECT id, worktree_id, project_path FROM topics WHERE archived = 0 AND (worktree_id IS NOT NULL OR project_path IS NOT NULL)
             UNION ALL SELECT id, worktree_id, project_path FROM topics WHERE archived IS NULL AND (worktree_id IS NOT NULL OR project_path IS NOT NULL)",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let bound = chats.iter().filter(|chat| !own.contains(&chat.0)).any(|(_, worktree, path)| {
        worktree.as_ref().is_some_and(|w| ids.contains(w)) || path.as_deref().is_some_and(|p| !p.is_empty() && is_inside(p))
    });
    Ok(bound.then(|| "chat non archiviata sulla cartella".to_owned()))
}

fn unpublished(f: &CleanupFolder, head: &str, branches: &[String], tips: &Tips) -> Option<String> {
    let path = Path::new(&f.path);
    let mut mine = vec![head.to_owned()];
    for branch in branches {
        let out = git(path, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}^{{commit}}")]);
        match out.code {
            0 if !mine.contains(&out.stdout.trim().to_owned()) => mine.push(out.stdout.trim().to_owned()),
            0 | 1 => {}
            _ => return Some("ramo illeggibile".into()),
        }
    }
    let lines: Vec<String> = mine.into_iter().chain(tips.tips.iter().map(|t| format!("^{t}"))).collect();
    let run = exec::Run { cwd: Some(path.to_path_buf()), env: Vec::new(), stdin: Some(format!("{}\n", lines.join("\n")).into_bytes()) };
    let count = exec::run(&["git", "rev-list", "--count", "--ignore-missing", "--stdin"], run, LONG)
        .ok()
        .filter(|out| out.code == Some(0))
        .and_then(|out| out.stdout.trim().parse::<u64>().ok());
    match count {
        Some(0) => None,
        None => Some("storia illeggibile".into()),
        Some(_) if !tips.unread.is_empty() => Some(format!("remoto illeggibile: {}", tips.unread.join(", "))),
        Some(n) => Some(format!("commit non pubblicati: {n}")),
    }
}

/// Why this commit is saved only in this repository, or `None` when a remote has it (the
/// local main, for a project that never publishes). Any doubt is a reason.
pub fn unpublished_commit(db: &Db, repo: &str, sha: &str, now_ms: i64, memo: &SavedMemo) -> Option<String> {
    let at = Path::new(repo);
    // A commit git no longer has would count as none.
    if !git(at, &["cat-file", "-e", &format!("{sha}^{{commit}}")]).ok() {
        return Some("commit illeggibile".into());
    }
    let mut tips = memo.tips.get(repo, now_ms, || remote_tips(at));
    tips.tips.extend(local_main_where_nothing_is_published(db, at));
    let whole = CleanupFolder { path: repo.to_owned(), repo: repo.to_owned(), branch: None, id: None, closed_card: None };
    unpublished(&whole, sha, &[], &tips)
}

/// A registered checkout inside this one would go away with it: no mode allows that.
pub fn nested_checkout(f: &CleanupFolder) -> Option<String> {
    let Some(listed) = list_repo_worktrees(Path::new(&f.repo)) else { return Some("git non risponde".into()) };
    let outer = path_key(&f.path);
    let inner = listed.iter().find(|w| path_key(&w.path) != outer && inside(&path_key(&w.path), &outer))?;
    Some(format!("contiene un'altra copia registrata in git: {}", inner.path))
}

/// The same rule for a folder that is no checkout (a card's evidence): no repository
/// to ask, so the folder is walked for whatever is a repository. A registered copy, a
/// clone, a bare one or a copy git has lost: their commits may be nowhere else.
/// `Err` when a folder cannot be read.
pub fn nested_checkout_under(dir: &Path) -> std::io::Result<Option<String>> {
    repository_under(dir, true, None)
}

/// The same inside a folder that may be a checkout itself: its own `.git` is not the
/// answer. Past `until` it gives up with an error, and whoever asked keeps the folder.
pub fn nested_repository_inside(dir: &Path, until: Instant) -> std::io::Result<Option<String>> {
    repository_under(dir, false, Some(until))
}

/// A repository with no `.git` of its own: a bare one.
fn bare_repository(dir: &Path) -> bool {
    dir.join("HEAD").is_file() && dir.join("objects").is_dir() && dir.join("refs").is_dir()
}

pub(super) fn is_repository(dir: &Path) -> bool {
    fs::symlink_metadata(dir.join(".git")).is_ok() || bare_repository(dir)
}

fn repository_under(dir: &Path, itself: bool, until: Option<Instant>) -> std::io::Result<Option<String>> {
    if until.is_some_and(|until| Instant::now() >= until) {
        return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "la cartella non si è letta in tempo"));
    }
    if itself && bare_repository(dir) {
        return Ok(Some(format!("contiene un repository git: {}", dir.display())));
    }
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_name() == ".git" {
            if !itself {
                continue;
            }
            let registered = worktree_admin_dir(dir).is_some_and(|admin| admin.exists());
            let what = if registered { "un'altra copia registrata in git" } else { "un repository git" };
            return Ok(Some(format!("contiene {what}: {}", dir.display())));
        } else if entry.file_type()?.is_dir() {
            if let Some(inner) = repository_under(&entry.path(), true, until)? {
                return Ok(Some(inner));
            }
        }
    }
    Ok(None)
}

/// Why the folder must stay, or `None` when everything in it is saved and nobody
/// uses it. `own_ignored`: `findOwnIgnoredFile` turned into its keep reason.
pub fn not_fully_saved(f: &CleanupFolder, src: &SavedSources, own_ignored: &dyn Fn(&Path, &Path) -> Option<String>) -> Option<String> {
    let (path, repo) = (Path::new(&f.path), Path::new(&f.repo));
    if let Err(error) = fs::symlink_metadata(path) {
        return Some(format!("lettura fallita: {error}"));
    }
    if !worktree_admin_dir(path).is_some_and(|admin| admin.exists()) {
        return Some("cartella non registrata in git".into());
    }
    let Some(lock) = read_lock_off_disk(path) else { return Some("lucchetto illeggibile".into()) };
    if lock.locked && !lock.locked_by_topics() {
        return Some("lucchetto di un altro".into());
    }
    let head = git(path, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    let on = git(path, &["symbolic-ref", "--short", "--quiet", "HEAD"]);
    if !head.ok() || on.code > 1 {
        return Some("git non risponde".into());
    }
    let mut branches: Vec<String> = f.branch.iter().filter(|b| !b.is_empty()).cloned().collect();
    let current = on.stdout.trim();
    if !current.is_empty() && !branches.iter().any(|b| b == current) {
        branches.push(current.to_owned());
    }
    let names = names_of(&f.path);
    let Some(db) = src.db else { return Some("registro illeggibile".into()) };
    match db.read_blocking(|c| used_by(f, &names, &branches, c, src.now_ms)) {
        Err(error) => return Some(format!("lettura fallita: {error}")),
        Ok(Some(user)) => return Some(user),
        Ok(None) => {}
    }
    if let Some(early) = file_that_keeps(path, repo) {
        return Some(early);
    }
    if let Some(only) = only_in_folder(path, || own_ignored(path, repo)) {
        return Some(only);
    }
    let mut tips = src.memo.tips.get(&f.repo, src.now_ms, || remote_tips(repo));
    tips.tips.extend(local_main_where_nothing_is_published(db, repo));
    if let Some(local) = unpublished(f, head.stdout.trim(), &branches, &tips) {
        return Some(local);
    }
    let Some(links) = src.memo.links.get(&f.repo, src.now_ms, || links_of(repo)) else {
        return Some("collegamenti del checkout principale illeggibili".into());
    };
    if let Some(link) = links.iter().find(|l| l.targets.iter().any(|t| names.iter().any(|n| inside(t, n)))) {
        return Some(format!("collegamento del checkout principale: {}", link.link));
    }
    let processes = match (src.read_processes)() {
        Ok(processes) => processes,
        Err(unread) => return Some(format!("processi non leggibili: {unread}")),
    };
    if let Some(found) = processes.iter().find(|p| names.iter().any(|n| inside(&p.cwd, n))) {
        let command = if found.command.is_empty() { "senza nome" } else { &found.command };
        return Some(format!("processo nella cartella: {command}"));
    }
    // The files again, last of all: the questions above take seconds, and somebody may have written meanwhile.
    file_that_keeps(path, repo)
}
