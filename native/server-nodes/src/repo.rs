//! What a run is on disk: its repository, its worktree and its delivery branch.
//! `shared/board-base.ts`, `server/lib/project-identity.ts`,
//! `server/services/{delivery-facts,node-run-head,node-run-liveness,task-worktree}.ts`.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension};

/// `projectIdForPath`: the folder name and a hash of the whole path, over UTF-16 units.
pub(crate) fn board_id(path: &str) -> String {
    let trimmed = path.trim_end_matches(['\\', '/']);
    let name = trimmed.rsplit(['\\', '/']).next().filter(|n| !n.is_empty()).unwrap_or("project");
    let hash = path.encode_utf16().fold(0i32, |h, unit| h.wrapping_shl(5).wrapping_sub(h).wrapping_add(i32::from(unit)));
    let mut n = hash.unsigned_abs();
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit(n % 36, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            break;
        }
    }
    let digits: String = digits.iter().rev().take(6).collect();
    format!("{name}-{digits}")
}

fn projects(db: &Connection) -> rusqlite::Result<Vec<(String, String)>> {
    let mut stmt = db.prepare("SELECT id, path FROM projects")?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    rows.collect()
}

/// The store id of a project given either of its names; the name itself when
/// there is no such project.
pub(crate) fn store_id(db: &Connection, project: &str) -> String {
    let direct = db.query_row("SELECT id FROM projects WHERE id = ?", [project], |r| r.get::<_, String>(0)).optional();
    match direct {
        Ok(Some(id)) => id,
        Ok(None) => projects(db)
            .ok()
            .and_then(|rows| rows.into_iter().rev().find(|(_, path)| board_id(path) == project).map(|(id, _)| id))
            .unwrap_or_else(|| project.to_string()),
        Err(_) => project.to_string(),
    }
}

pub(crate) fn project_path(db: &Connection, project: &str) -> rusqlite::Result<Option<String>> {
    let path = db
        .query_row("SELECT path FROM projects WHERE id = ?", [store_id(db, project)], |r| r.get::<_, Option<String>>(0))
        .optional()?;
    Ok(path.flatten().filter(|p| !p.is_empty()))
}

/// `git -C <cwd> <args>`: the exit code and the standard output. A git that does
/// not start is 1, one that does not end in 30 seconds is 124.
pub(crate) fn git(cwd: &str, args: &[&str]) -> (i32, String) {
    let child = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();
    let Ok(mut child) = child else { return (1, String::new()) };
    let Some(mut pipe) = child.stdout.take() else { return (1, String::new()) };
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = pipe.read_to_end(&mut out);
        String::from_utf8_lossy(&out).into_owned()
    });
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut pause = Duration::from_micros(200);
    let code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(1),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(pause),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break 124;
            }
        }
        pause = (pause * 2).min(Duration::from_millis(5));
    };
    (code, reader.join().unwrap_or_default())
}

/// As [`git`] for a command whose complaint is read: the exit code and stderr.
pub(crate) fn git_full(cwd: &str, args: &[&str]) -> (i32, String) {
    let out = Command::new("git").arg("-C").arg(cwd).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).output();
    match out {
        Ok(out) => (out.status.code().unwrap_or(1), String::from_utf8_lossy(&out.stderr).into_owned()),
        Err(_) => (1, String::new()),
    }
}

/// `host/owner/repo`, lowercased, for any spelling of a remote URL.
pub(crate) fn normalize_remote_url(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let (host, path) = match scp_like(s) {
        Some((host, path)) => (host.to_string(), path.to_string()),
        None => {
            let url = url::Url::parse(s).ok()?;
            (url.host_str().filter(|h| !h.is_empty())?.to_string(), url.path().to_string())
        }
    };
    let path = path.trim_start_matches('/').trim_end_matches('/');
    let cut = path.len().checked_sub(4).filter(|&at| path.get(at..).is_some_and(|end| end.eq_ignore_ascii_case(".git")));
    let path = &path[..cut.unwrap_or(path.len())];
    (!path.is_empty()).then(|| format!("{}/{}", host.to_lowercase(), path.to_lowercase()))
}

/// `[user@]host:path`, where the path does not start with `//`.
fn scp_like(s: &str) -> Option<(&str, &str)> {
    let word = |t: &str| !t.is_empty() && t.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b));
    let (before, path) = s.split_once(':')?;
    let host = match before.split_once('@') {
        Some((user, host)) if word(user) => host,
        Some(_) => return None,
        None => before,
    };
    (word(host) && !path.is_empty() && !path.starts_with("//") && !path.contains(['\n', '\r', '\u{2028}', '\u{2029}']))
        .then_some((host, path))
}

pub(crate) fn origin_of(repo: &str) -> Option<String> {
    let (code, out) = git(repo, &["remote", "get-url", "origin"]);
    (code == 0).then(|| normalize_remote_url(&out)).flatten()
}

pub(crate) struct Worktree {
    pub path: String,
    branch: Option<String>,
    mode: Option<String>,
}

fn worktree_by_id(db: &Connection, id: &str) -> rusqlite::Result<Option<Worktree>> {
    db.query_row("SELECT abs_path, branch_name, mode FROM worktrees WHERE id = ?", [id], |r| {
        Ok(Worktree { path: r.get(0)?, branch: r.get(1)?, mode: r.get(2)? })
    })
    .optional()
}

/// The card's worktree on this machine: the live link through its chat, else
/// (for a card that runs here) the last attempt that had one.
pub(crate) fn worktree_of_task(
    db: &Connection,
    hostname: &str,
    task: &str,
    topic: Option<&str>,
    machine: Option<&str>,
) -> rusqlite::Result<Option<Worktree>> {
    if let Some(topic) = topic.filter(|t| !t.is_empty()) {
        let linked: Option<String> = db
            .query_row("SELECT worktree_id FROM topics WHERE id = ?", [topic], |r| r.get(0))
            .optional()?
            .flatten();
        if let Some(id) = linked.filter(|id| !id.is_empty()) {
            return worktree_by_id(db, &id);
        }
    }
    if let Some(machine) = machine.filter(|m| !m.is_empty()) {
        let local = db
            .query_row("SELECT id FROM machines WHERE hostname = ?", [hostname], |r| r.get::<_, String>(0))
            .optional()
            .ok()
            .flatten();
        if local.as_deref() != Some(machine) {
            return Ok(None);
        }
    }
    // Best effort, as in Bun.
    let last: Option<String> = db
        .query_row(
            "SELECT worktree_id FROM task_attempts WHERE task_id = ? AND worktree_id IS NOT NULL ORDER BY idx DESC LIMIT 1",
            [task],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    match last.filter(|id| !id.is_empty()) {
        Some(id) => Ok(worktree_by_id(db, &id).ok().flatten()),
        None => Ok(None),
    }
}

/// The reason a run's worktree moved off the branch it was born on, if it did.
pub(crate) fn head_mismatch(worktree: Option<&Worktree>) -> Option<String> {
    let wt = worktree?;
    let born = wt.branch.as_deref().filter(|b| !b.is_empty() && wt.mode.as_deref() == Some("branch"))?;
    let (code, out) = git(&wt.path, &["symbolic-ref", "--short", "-q", "HEAD"]);
    let head = if code == 0 { out.trim() } else { "" };
    // The words are Bun's: they reach the card as they are.
    (!head.is_empty() && head != born).then(|| {
        format!("il worktree della corsa è passato al ramo `{head}`, non più su `{born}`: non consegno il ramo registrato come se fosse nuovo, sistemalo a mano sul nodo.")
    })
}

pub(crate) struct Facts {
    pub base_sha: Option<String>,
    pub commit_count: u64,
}

fn default_branch(repo: &str) -> String {
    let (code, out) = git(repo, &["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
    let remote_head = out.trim();
    if code == 0 && !remote_head.is_empty() {
        return remote_head.strip_prefix("origin/").unwrap_or(remote_head).to_string();
    }
    ["main", "master"]
        .into_iter()
        .find(|b| git(repo, &["rev-parse", "--verify", "-q", &format!("refs/heads/{b}")]).0 == 0)
        .unwrap_or("main")
        .to_string()
}

fn verified(repo: &str, reference: &str) -> Option<String> {
    let (code, out) = git(repo, &["rev-parse", "--verify", "-q", reference]);
    (code == 0).then(|| out.trim().to_string())
}

pub(crate) fn delivery_facts(repo: &str, branch: Option<&str>) -> Facts {
    let base = default_branch(repo);
    let branch = branch.filter(|b| !b.is_empty() && verified(repo, &format!("refs/heads/{b}")).is_some());
    let Some(branch) = branch else {
        let tip = verified(repo, &format!("refs/heads/{base}")).filter(|t| !t.is_empty());
        return Facts { base_sha: tip, commit_count: 0 };
    };
    // The published main, not this checkout's own.
    let remote = format!("refs/remotes/origin/{base}");
    let trunk = match verified(repo, &remote) {
        Some(sha) if !sha.is_empty() => remote,
        _ => format!("refs/heads/{base}"),
    };
    let (code, out) = git(repo, &["merge-base", &trunk, &format!("refs/heads/{branch}")]);
    if code != 0 {
        return Facts { base_sha: None, commit_count: 0 };
    }
    let sha = out.trim().to_string();
    let (code, out) = git(repo, &["rev-list", "--count", &format!("{sha}..refs/heads/{branch}")]);
    let commit_count = if code == 0 { out.trim().parse().unwrap_or(0) } else { 0 };
    Facts { base_sha: Some(sha), commit_count }
}

/// pid cwds: `/proc` on Linux, one `lsof` elsewhere; empty when neither answers.
fn process_cwds() -> Vec<PathBuf> {
    if cfg!(target_os = "linux") {
        let Ok(entries) = std::fs::read_dir("/proc") else { return Vec::new() };
        return entries
            .flatten()
            .filter(|e| e.file_name().to_str().is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())))
            .filter_map(|e| std::fs::read_link(e.path().join("cwd")).ok())
            .collect();
    }
    let out = Command::new("lsof").args(["-a", "-d", "cwd", "-Fpn"]).stdin(Stdio::null()).stderr(Stdio::null()).output();
    let Ok(out) = out else { return Vec::new() };
    String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.strip_prefix('n')).map(PathBuf::from).collect()
}

fn inside(dir: &Path, cwd: &Path) -> bool {
    cwd.strip_prefix(dir).is_ok_and(|rest| !rest.to_string_lossy().starts_with(".."))
}

fn millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn newest_top_level_mtime(dir: &Path) -> Option<u64> {
    let mut newest = std::fs::metadata(dir).ok()?.modified().ok()?;
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        if let Ok(time) = std::fs::metadata(entry.path()).and_then(|m| m.modified()) {
            newest = newest.max(time);
        }
    }
    Some(millis(newest))
}

/// When the run last showed life: now if a process sits in its worktree, else
/// the newest change among the top-level entries.
pub(crate) fn alive_at(worktree: Option<&str>) -> Option<u64> {
    let path = Path::new(worktree?);
    if !path.is_absolute() {
        return None;
    }
    let real = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if process_cwds().iter().any(|cwd| inside(&real, cwd) || inside(path, cwd)) {
        return Some(millis(SystemTime::now()));
    }
    newest_top_level_mtime(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_spelling_of_a_remote_is_one_key() {
        for raw in [
            "git@github.com:Owner/Repo.git",
            "ssh://git@github.com/owner/repo",
            "https://github.com/owner/repo.git/\n",
            "github.com:owner/repo",
        ] {
            assert_eq!(normalize_remote_url(raw).as_deref(), Some("github.com/owner/repo"), "{raw}");
        }
        for raw in ["", "  ", "/a/local/path", "../relative", "https://github.com/"] {
            assert_eq!(normalize_remote_url(raw), None, "{raw}");
        }
    }

    /// Values printed by `projectIdForPath` of `shared/board-base.ts`.
    #[test]
    fn board_ids_are_bun_s() {
        assert_eq!(board_id("/Users/a/Projects/some-repo"), "some-repo-2ggpwa");
        assert_eq!(board_id("C:\\Temp\\e2e"), "e2e-loj8ut");
        assert_eq!(board_id("/tmp/città/"), "città-15uvw");
    }
}
