//! `server/services/turn-checkpoints.ts`: the snapshots of a worktree on
//! `refs/topics/checkpoints/<session>/<seq>`. Taking one reads the worktree
//! through a throwaway index and never touches the user's index, HEAD or files.
//!
//! Every git process goes through the runner of the files slice.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_files::{exec, paths};

use crate::{js, Env};

pub(crate) const REF_ROOT: &str = "refs/topics/checkpoints";
const KEEP_PER_SESSION: usize = 50;
const GIT_TIMEOUT: Duration = Duration::from_secs(30);

pub(crate) struct Git {
    pub ok: bool,
    pub stdout: String,
    pub stderr: String,
}

pub(crate) fn git_env(cwd: &str, args: &[&str], env: &[(&str, String)]) -> Git {
    let failed = |stderr: String| Git { ok: false, stdout: String::new(), stderr };
    if !Path::new(cwd).exists() {
        return failed(format!("working directory does not exist: {cwd}"));
    }
    let argv: Vec<&str> = std::iter::once("git").chain(args.iter().copied()).collect();
    let run = exec::Run {
        cwd: Some(PathBuf::from(cwd)),
        env: env.iter().map(|(k, v)| (k.to_string(), v.clone())).collect(),
        stdin: None,
    };
    match exec::run(&argv, run, GIT_TIMEOUT) {
        // NUL-separated output is raw data: trimming it would eat the leading
        // space of the first file name, and the restore would miss that file.
        Ok(out) => {
            let ok = out.ok();
            let stdout = if args.contains(&"-z") { out.stdout } else { out.stdout.trim().to_owned() };
            Git { ok, stdout, stderr: out.stderr.trim().to_owned() }
        }
        Err(e) => failed(format!("cannot start git: {e}")),
    }
}

pub(crate) fn git(cwd: &str, args: &[&str]) -> Git {
    git_env(cwd, args, &[])
}

pub(crate) fn git_ok(cwd: &str, args: &[&str], env: &[(&str, String)]) -> Result<String, String> {
    let out = git_env(cwd, args, env);
    if out.ok { Ok(out.stdout) } else { Err(out.stderr) }
}

pub(crate) fn is_repo(project: &str) -> bool {
    let out = git(project, &["rev-parse", "--is-inside-work-tree"]);
    out.ok && out.stdout == "true"
}

/// `isOwnGitRoot(.., strict: false)`: never a repository rooted at the home folder or above.
fn is_own_root(env: &Env, dir: &str) -> bool {
    let out = git(dir, &["rev-parse", "--show-toplevel"]);
    if !out.ok {
        return false;
    }
    let top = paths::real_or_same(Path::new(&out.stdout));
    let own = paths::real_or_same(Path::new(dir));
    if top == own {
        return true;
    }
    if own.components().any(|c| c.as_os_str() == "worktrees") {
        return false;
    }
    !paths::real_or_same(&env.home).starts_with(&top) && top.parent().is_some()
}

/// `sessionRefSlug`.
pub(crate) fn slug(session: &str) -> String {
    let mut out = String::new();
    for c in session.chars() {
        // One dash per UTF-16 unit, as the regex of Bun sees the string.
        match c {
            'a'..='z' | 'A'..='Z' | '0'..='9' | '_' | '-' => out.push(c),
            '.' if out.ends_with('.') => {}
            '.' => out.push('.'),
            _ => out.extend(std::iter::repeat_n('-', c.len_utf16())),
        }
    }
    let mut out = out.trim_start_matches(['.', '-']).to_owned();
    if out.to_ascii_lowercase().ends_with(".lock") {
        out.truncate(out.len() - 5);
    }
    if out.is_empty() { "session".to_owned() } else { out }
}

/// One checkpoint ref (`TurnCheckpoint`).
#[derive(Debug, Clone)]
pub struct TurnCheckpoint {
    pub reference: String,
    pub commit: String,
    pub seq: u64,
    pub label: String,
    pub created_at: String,
    /// `before`, `after` or `manual`.
    pub kind: &'static str,
}

impl TurnCheckpoint {
    pub(crate) fn to_json(&self) -> Value {
        json!({ "ref": self.reference, "commit": self.commit, "seq": self.seq, "label": self.label, "createdAt": self.created_at, "kind": self.kind })
    }
}

/// The checkpoints a user may go back to: every kind but `after`, newest first.
pub(crate) fn restore_points(project: &str, session: &str) -> Vec<TurnCheckpoint> {
    list_points(project, session).into_iter().filter(|p| p.kind != "after").collect()
}

/// The checkpoints of one session, newest first.
pub(crate) fn list_points(project: &str, session: &str) -> Vec<TurnCheckpoint> {
    if !is_repo(project) {
        return Vec::new();
    }
    let prefix = format!("{REF_ROOT}/{}", slug(session));
    let format = "--format=%(refname)%09%(objectname)%09%(subject)%09%(creatordate:iso-strict)%09%(trailers:key=Topics-Kind,valueonly)";
    let out = git(project, &["for-each-ref", format, &prefix]);
    if !out.ok {
        return Vec::new();
    }
    let mut points = Vec::new();
    for line in out.stdout.split('\n') {
        let mut fields = line.split('\t');
        let (Some(reference), Some(commit)) = (fields.next(), fields.next()) else { continue };
        let tail = reference.get(prefix.len() + 1..).unwrap_or_default();
        let digits: String = tail.chars().take_while(char::is_ascii_digit).collect();
        let Ok(seq) = digits.parse::<u64>() else { continue };
        let subject = fields.next().unwrap_or_default();
        let label = subject.strip_prefix("topics-checkpoint:").map(str::trim_start).unwrap_or(subject);
        let created_at = fields.next().unwrap_or_default();
        let kind = match fields.next().unwrap_or_default().trim() {
            "after" => "after",
            "manual" => "manual",
            _ => "before",
        };
        points.push(TurnCheckpoint {
            reference: reference.to_owned(),
            commit: commit.to_owned(),
            seq,
            label: label.to_owned(),
            created_at: created_at.to_owned(),
            kind,
        });
    }
    points.sort_by_key(|p| std::cmp::Reverse(p.seq));
    points
}

/// A temporary folder for a throwaway git index, removed with everything in it.
struct IndexDir(PathBuf);

impl IndexDir {
    fn new() -> std::io::Result<IndexDir> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
        let name = format!("topics-ckpt-index-{}-{nanos}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
        let dir = std::env::temp_dir().join(name);
        // `create_dir` fails on an existing folder: what `Drop` removes is only what was made here.
        std::fs::create_dir(&dir)?;
        Ok(IndexDir(dir))
    }
}

impl Drop for IndexDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// `withWorktreeIndex`: the worktree as it stands (untracked files included,
/// ignored ones not), recorded into a temporary index handed to `with`.
pub(crate) fn with_worktree_index<T>(
    env: &Env,
    project: &str,
    with: impl FnOnce(&[(&str, String)]) -> Result<T, String>,
) -> Result<T, String> {
    let dir = IndexDir::new().map_err(|e| e.to_string())?;
    let index = [("GIT_INDEX_FILE", paths::text(&dir.0.join("index")))];
    if !is_own_root(env, project) {
        return Err("refusing to snapshot: no repo of its own here".into());
    }
    git_ok(project, &["add", "-A", "--", "."], &index)?;
    with(&index)
}

/// Keeps the newest `keep` restore points and every mark younger than the oldest.
fn prune(project: &str, session: &str, keep: usize) {
    let all = list_points(project, session);
    let Some(floor) = all.iter().filter(|p| p.kind != "after").take(keep).last().map(|p| p.seq) else { return };
    for point in all.iter().filter(|p| p.seq < floor) {
        git(project, &["update-ref", "-d", &point.reference, &point.commit]);
    }
}

/// `captureTurnCheckpoint`: the worktree as it is now, on a new ref. `kind` is
/// `before`, `after` or `manual`. `None` outside a repository, or when a restore
/// point already holds these bytes (an `after` mark is always recorded). This is
/// what the chat calls at the start (`before`) and at the end (`after`) of a
/// turn, when the setting `turnCheckpointsEnabled` is on. Blocking.
pub fn capture_turn_checkpoint(
    env: &Env,
    project: &str,
    session: &str,
    label: &str,
    kind: &'static str,
) -> Result<Option<TurnCheckpoint>, String> {
    capture_keeping(env, project, session, label, kind, KEEP_PER_SESSION)
}

fn capture_keeping(
    env: &Env,
    project: &str,
    session: &str,
    label: &str,
    kind: &'static str,
    keep: usize,
) -> Result<Option<TurnCheckpoint>, String> {
    if !is_repo(project) {
        return Ok(None);
    }
    with_worktree_index(env, project, |index| {
        let tree = git_ok(project, &["write-tree"], index)?;
        let existing = list_points(project, session);
        if let Some(latest) = existing.first() {
            let last = git(project, &["rev-parse", &format!("{}^{{tree}}", latest.commit)]);
            if last.ok && last.stdout == tree && kind != "after" && latest.kind != "after" {
                return Ok(None);
            }
        }
        let head = git(project, &["rev-parse", "HEAD"]);
        let created_at = js::now_iso();
        let message = format!("topics-checkpoint: {label}\n\nTopics-Session: {session}\nTopics-Time: {created_at}\nTopics-Kind: {kind}\n");
        let mut args = vec!["commit-tree", &tree];
        if head.ok && !head.stdout.is_empty() {
            args.extend(["-p", &head.stdout]);
        }
        args.extend(["-m", &message]);
        // A fixed identity: these objects must not carry a person's name.
        let identity: Vec<(&str, String)> = [
            ("GIT_AUTHOR_NAME", "Topics"),
            ("GIT_AUTHOR_EMAIL", "checkpoints@topics.local"),
            ("GIT_COMMITTER_NAME", "Topics"),
            ("GIT_COMMITTER_EMAIL", "checkpoints@topics.local"),
            ("GIT_AUTHOR_DATE", &created_at),
            ("GIT_COMMITTER_DATE", &created_at),
        ]
        .into_iter()
        .map(|(k, v)| (k, v.to_owned()))
        .collect();
        let commit = git_ok(project, &args, &identity)?;
        let seq = existing.first().map_or(0, |p| p.seq + 1);
        let reference = format!("{REF_ROOT}/{}/{seq:010}", slug(session));
        git_ok(project, &["update-ref", &reference, &commit], &[])?;
        prune(project, session, keep);
        Ok(Some(TurnCheckpoint { reference, commit, seq, label: label.to_owned(), created_at: created_at.clone(), kind }))
    })
}

/// `dropTurnCheckpoints`: the whole namespace of a session, when its chat is closed.
pub fn drop_turn_checkpoints(project: &str, session: &str) -> usize {
    let all = list_points(project, session);
    for point in &all {
        git(project, &["update-ref", "-d", &point.reference, &point.commit]);
    }
    all.len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::restore::tests::Repo;

    #[test]
    fn session_slugs_match_bun() {
        assert_eq!(slug("topic:ab..c"), "topic-ab.c");
        assert_eq!(slug("...x.LOCK"), "x");
        assert_eq!(slug("::"), "session");
        assert_eq!(slug("a\u{1F600}"), "a--");
    }

    #[test]
    fn snapshots_record_untracked_work_and_touch_neither_index_nor_head() {
        let repo = Repo::new();
        repo.write("staged", "staged");
        repo.git(&["add", "staged"]);
        repo.write("untracked", "mine");
        let (status, head) = (repo.git(&["status", "--porcelain"]), repo.git(&["rev-parse", "HEAD"]));
        let made = capture_turn_checkpoint(&repo.env(), repo.path(), "s", "one", "before").unwrap().unwrap();
        assert_eq!(repo.git(&["show", &format!("{}:untracked", made.commit)]), "mine");
        assert_eq!(repo.git(&["status", "--porcelain"]), status);
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
    }

    #[test]
    fn dedup_marks_pruning_and_drop() {
        let repo = Repo::new();
        let env = repo.env();
        let take = |kind| capture_keeping(&env, repo.path(), "s", "l", kind, 2).unwrap();
        assert!(take("before").is_some());
        assert!(take("before").is_none(), "same bytes, already a restore point");
        assert!(take("after").is_some(), "a mark is always recorded");
        assert!(take("before").is_some(), "a mark is not a restore point");
        repo.write("f", "2");
        assert!(take("manual").is_some());
        let kinds: Vec<&str> = list_points(repo.path(), "s").iter().map(|p| p.kind).collect();
        assert_eq!(kinds, ["manual", "before"]);
        assert_eq!(drop_turn_checkpoints(repo.path(), "s"), 2);
        assert!(list_points(repo.path(), "s").is_empty());
    }
}
