//! `turn-checkpoints.ts`: the working tree saved before and after every turn,
//! under `refs/topics/checkpoints/<session>/<seq>`. The index, HEAD and the files
//! of the user are never touched: the snapshot goes through a temporary index.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use topics_server_core::js;

use super::root::is_own_git_root;
use crate::api::{run_git, GitResult, TIMEOUT_CODE};

/// Outside `refs/heads/`: invisible to `log`, `status` and `branch`, never pushed.
pub const CHECKPOINT_REF_ROOT: &str = "refs/topics/checkpoints";
/// Restore points a session keeps.
pub const KEEP_PER_SESSION: usize = 50;
/// The turn waits for the snapshot: a git stuck on `index.lock` must not hold it.
pub const CHECKPOINT_GIT_TIMEOUT: Duration = Duration::from_secs(30);

pub(super) type Env = Vec<(String, String)>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckpointKind {
    /// Taken before the turn writes: a restore point.
    Before,
    /// The end of a turn. Never offered as a restore point.
    After,
    /// Saved by the user: a restore point.
    Manual,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnCheckpoint {
    #[serde(rename = "ref")]
    pub reference: String,
    pub commit: String,
    pub seq: u64,
    pub label: String,
    pub created_at: String,
    pub kind: CheckpointKind,
}

/// One git with a ceiling, its output trimmed. Never an error: 127 when it cannot
/// start, 124 past the ceiling.
pub fn checkpoint_git(cwd: &Path, args: &[&str], env: Env, timeout: Duration) -> GitResult {
    if !cwd.exists() {
        let stderr = format!("working directory does not exist: {}", cwd.display());
        return GitResult { code: 127, stdout: String::new(), stderr };
    }
    let out = run_git(cwd, args, env, timeout);
    if out.code != TIMEOUT_CODE {
        // NUL-separated output is data: a trim would eat the leading blank of the first name.
        let stdout = if args.contains(&"-z") { out.stdout } else { out.stdout.trim().to_owned() };
        return GitResult { code: out.code, stdout, stderr: out.stderr.trim().to_owned() };
    }
    let stderr = format!("git {} timed out after {} ms and was killed", args.first().unwrap_or(&""), timeout.as_millis());
    eprintln!("[turn-checkpoints] {stderr} (index.lock held by another process?)");
    GitResult { code: TIMEOUT_CODE, stdout: String::new(), stderr }
}

fn ask(cwd: &Path, args: &[&str]) -> GitResult {
    checkpoint_git(cwd, args, Env::new(), CHECKPOINT_GIT_TIMEOUT)
}

/// The output, or git's own words as the error.
pub(super) fn answer_of(out: GitResult, name: &str) -> Result<String, String> {
    match out.code {
        0 => Ok(out.stdout),
        code if out.stderr.is_empty() => Err(format!("git {name} exited {code}")),
        _ => Err(out.stderr),
    }
}

fn must(cwd: &Path, args: &[&str], env: Env) -> Result<String, String> {
    answer_of(checkpoint_git(cwd, args, env, CHECKPOINT_GIT_TIMEOUT), args.first().unwrap_or(&""))
}

/// A session key as one segment of a ref name.
pub fn session_ref_slug(session_key: &str) -> String {
    let mut slug = String::new();
    for c in session_key.chars() {
        match c {
            '.' if slug.ends_with('.') => {}
            'A'..='Z' | 'a'..='z' | '0'..='9' | '.' | '_' | '-' => slug.push(c),
            // One per UTF-16 unit, as the refs already written have it.
            c => slug.extend(std::iter::repeat_n('-', c.len_utf16())),
        }
    }
    let slug = slug.trim_start_matches(['.', '-']);
    let stem = slug.len().saturating_sub(".lock".len());
    let slug = match slug.get(stem..) {
        Some(end) if end.eq_ignore_ascii_case(".lock") => &slug[..stem],
        _ => slug,
    };
    if slug.is_empty() { "session".to_owned() } else { slug.to_owned() }
}

fn session_ref_prefix(session_key: &str) -> String {
    format!("{CHECKPOINT_REF_ROOT}/{}", session_ref_slug(session_key))
}

pub fn is_git_repo(project: &Path) -> bool {
    !project.as_os_str().is_empty() && project.exists() && {
        let out = ask(project, &["rev-parse", "--is-inside-work-tree"]);
        out.ok() && out.stdout == "true"
    }
}

/// The checkpoints of a session, newest first. The refs are the only state.
pub fn list_turn_checkpoints(project: &Path, session_key: &str) -> Vec<TurnCheckpoint> {
    if !is_git_repo(project) {
        return Vec::new();
    }
    let prefix = session_ref_prefix(session_key);
    let format = "--format=%(refname)%09%(objectname)%09%(subject)%09%(creatordate:iso-strict)%09%(trailers:key=Topics-Kind,valueonly)";
    let out = ask(project, &["for-each-ref", format, &prefix]);
    if !out.ok() {
        return Vec::new();
    }
    let read = |line: &str| {
        let mut fields = line.split('\t');
        let (reference, commit) = (fields.next()?, fields.next().filter(|commit| !commit.is_empty())?);
        let leaf = reference.strip_prefix(&prefix)?.strip_prefix('/')?;
        let digits = leaf.find(|c: char| !c.is_ascii_digit()).unwrap_or(leaf.len());
        let subject = fields.next().unwrap_or_default();
        Some(TurnCheckpoint {
            reference: reference.to_owned(),
            commit: commit.to_owned(),
            seq: leaf[..digits].parse().ok()?,
            label: subject.strip_prefix("topics-checkpoint:").map_or(subject, str::trim_start).to_owned(),
            created_at: fields.next().unwrap_or_default().to_owned(),
            // No trailer: a ref written before kinds existed.
            kind: match fields.next().unwrap_or_default().trim() {
                "after" => CheckpointKind::After,
                "manual" => CheckpointKind::Manual,
                _ => CheckpointKind::Before,
            },
        })
    };
    let mut all: Vec<TurnCheckpoint> = out.stdout.lines().filter_map(read).collect();
    all.sort_by_key(|checkpoint| std::cmp::Reverse(checkpoint.seq));
    all
}

/// Where a user may go back to: every kind but `after`.
pub fn list_restore_points(project: &Path, session_key: &str) -> Vec<TurnCheckpoint> {
    let mut all = list_turn_checkpoints(project, session_key);
    all.retain(|checkpoint| checkpoint.kind != CheckpointKind::After);
    all
}

/// A folder of its own for the temporary index, removed when dropped.
struct IndexDir(PathBuf);

impl IndexDir {
    fn new() -> std::io::Result<Self> {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let name = format!("topics-ckpt-index-{}-{}-{}", std::process::id(), js::now_ms(), NEXT.fetch_add(1, Ordering::Relaxed));
        let dir = std::env::temp_dir().join(name);
        // Fails when the name is taken: nobody else's folder is ever removed.
        std::fs::create_dir(&dir)?;
        Ok(IndexDir(dir))
    }
}

impl Drop for IndexDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Records the working tree as it stands (new files in, ignored files out) in a
/// temporary index, and calls `then` with the environment that selects it.
pub fn with_worktree_index<T>(project: &Path, then: impl FnOnce(&Env) -> Result<T, String>) -> Result<T, String> {
    let dir = IndexDir::new().map_err(|error| error.to_string())?;
    let env: Env = vec![("GIT_INDEX_FILE".into(), dir.0.join("index").to_string_lossy().into_owned())];
    if !is_own_git_root(project, false) {
        return Err("refusing to snapshot: no repo of its own here".into());
    }
    must(project, &["add", "-A", "--", "."], env.clone())?;
    then(&env)
}

/// Saves the working tree in a new ref. `None` when there is nothing to record:
/// no repository, or the bytes of the last restore point. An `after` is always
/// recorded: it says that the turn ended, even when it wrote nothing.
pub fn capture_turn_checkpoint(
    project: &Path,
    session_key: &str,
    label: &str,
    kind: CheckpointKind,
    keep: usize,
) -> Result<Option<TurnCheckpoint>, String> {
    if !is_git_repo(project) {
        return Ok(None);
    }
    with_worktree_index(project, |env| {
        let tree = must(project, &["write-tree"], env.clone())?;
        let latest = list_turn_checkpoints(project, session_key).into_iter().next();
        if let Some(latest) = latest.as_ref().filter(|last| kind != CheckpointKind::After && last.kind != CheckpointKind::After) {
            let last_tree = ask(project, &["rev-parse", &format!("{}^{{tree}}", latest.commit)]);
            if last_tree.ok() && last_tree.stdout == tree {
                return Ok(None);
            }
        }
        // No parent on a branch without commits.
        let head = ask(project, &["rev-parse", "HEAD"]);
        let created_at = js::iso_time(js::now_ms());
        let kind_name = match kind {
            CheckpointKind::Before => "before",
            CheckpointKind::After => "after",
            CheckpointKind::Manual => "manual",
        };
        let message = format!(
            "topics-checkpoint: {label}\n\nTopics-Session: {session_key}\nTopics-Time: {created_at}\nTopics-Kind: {kind_name}\n"
        );
        let mut args = vec!["commit-tree", &tree];
        if head.ok() && !head.stdout.is_empty() {
            args.extend(["-p", &head.stdout]);
        }
        args.extend(["-m", &message]);
        // A fixed identity: no person's name goes into these objects.
        let signed = [
            ("GIT_AUTHOR_NAME", "Topics"),
            ("GIT_AUTHOR_EMAIL", "checkpoints@topics.local"),
            ("GIT_COMMITTER_NAME", "Topics"),
            ("GIT_COMMITTER_EMAIL", "checkpoints@topics.local"),
            ("GIT_AUTHOR_DATE", &created_at),
            ("GIT_COMMITTER_DATE", &created_at),
        ];
        let commit = must(project, &args, signed.map(|(key, value)| (key.to_owned(), value.to_owned())).to_vec())?;
        let seq = latest.map_or(0, |last| last.seq + 1);
        // Padded, so that git's own order is the order in time.
        let reference = format!("{}/{seq:010}", session_ref_prefix(session_key));
        must(project, &["update-ref", &reference, &commit], Env::new())?;
        prune_turn_checkpoints(project, session_key, keep);
        Ok(Some(TurnCheckpoint { reference, commit, seq, label: label.to_owned(), created_at, kind }))
    })
}

fn delete_refs<'a>(project: &Path, doomed: impl Iterator<Item = &'a TurnCheckpoint>) -> usize {
    doomed.map(|old| ask(project, &["update-ref", "-d", &old.reference, &old.commit])).count()
}

/// Drops what is older than the newest `keep` restore points, and answers how
/// many. Restore points, not refs: a turn writes two refs.
pub fn prune_turn_checkpoints(project: &Path, session_key: &str, keep: usize) -> usize {
    let all = list_turn_checkpoints(project, session_key);
    let points = all.iter().filter(|checkpoint| checkpoint.kind != CheckpointKind::After);
    // With no restore point there is nothing to count from: the marks stay.
    let Some(floor) = points.take(keep).last().map(|oldest| oldest.seq) else { return 0 };
    delete_refs(project, all.iter().filter(|checkpoint| checkpoint.seq < floor))
}

/// Deletes every checkpoint of a session that is being closed.
pub fn drop_turn_checkpoints(project: &Path, session_key: &str) -> usize {
    delete_refs(project, list_turn_checkpoints(project, session_key).iter())
}
