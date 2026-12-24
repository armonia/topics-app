//! The part of `server/routes/checkpoints.ts` that needs neither the running
//! turns nor the message writers: the two lists and the manual checkpoint, with
//! the snapshot of `services/turn-checkpoints.ts`.
//!
//! Every git process goes through the runner of the files slice.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use topics_server_files::{exec, paths};

use crate::{js, Answer, Env, Reply, Request};

const REF_ROOT: &str = "refs/topics/checkpoints";
const KEEP_PER_SESSION: usize = 50;
const GIT_TIMEOUT: Duration = Duration::from_secs(30);

struct Git {
    ok: bool,
    stdout: String,
    stderr: String,
}

fn git_env(cwd: &str, args: &[&str], env: &[(&str, String)]) -> Git {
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
        Ok(out) => Git { ok: out.ok(), stdout: out.stdout.trim().to_owned(), stderr: out.stderr.trim().to_owned() },
        Err(e) => failed(format!("cannot start git: {e}")),
    }
}

fn git(cwd: &str, args: &[&str]) -> Git {
    git_env(cwd, args, &[])
}

fn git_ok(cwd: &str, args: &[&str], env: &[(&str, String)]) -> Result<String, String> {
    let out = git_env(cwd, args, env);
    if out.ok { Ok(out.stdout) } else { Err(out.stderr) }
}

fn is_repo(project: &str) -> bool {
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
fn slug(session: &str) -> String {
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

struct Point {
    reference: String,
    commit: String,
    seq: u64,
    label: String,
    created_at: String,
    kind: &'static str,
}

/// The checkpoints of one session, newest first.
fn list_points(project: &str, session: &str) -> Vec<Point> {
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
        points.push(Point {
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

/// Keeps the newest `KEEP_PER_SESSION` restore points and every mark younger than the oldest.
fn prune(project: &str, session: &str) {
    let all = list_points(project, session);
    let Some(floor) = all.iter().filter(|p| p.kind != "after").take(KEEP_PER_SESSION).last().map(|p| p.seq) else { return };
    for point in all.iter().filter(|p| p.seq < floor) {
        git(project, &["update-ref", "-d", &point.reference, &point.commit]);
    }
}

/// The manual snapshot of the worktree: its commit, or the newest restore point
/// when that already holds these bytes. The user's index and HEAD are not touched.
fn snapshot(env: &Env, project: &str, session: &str, label: &str) -> Result<Option<String>, String> {
    if !is_repo(project) {
        return Ok(None);
    }
    let dir = IndexDir::new().map_err(|e| e.to_string())?;
    let index = [("GIT_INDEX_FILE", paths::text(&dir.0.join("index")))];
    if !is_own_root(env, project) {
        return Err("refusing to snapshot: no repo of its own here".into());
    }
    git_ok(project, &["add", "-A", "--", "."], &index)?;
    let tree = git_ok(project, &["write-tree"], &index)?;
    let existing = list_points(project, session);
    if let Some(latest) = existing.first() {
        let last = git(project, &["rev-parse", &format!("{}^{{tree}}", latest.commit)]);
        if last.ok && last.stdout == tree && latest.kind != "after" {
            return Ok(Some(latest.commit.clone()));
        }
    }
    let head = git(project, &["rev-parse", "HEAD"]);
    let created_at = js::now_iso();
    let message = format!("topics-checkpoint: {label}\n\nTopics-Session: {session}\nTopics-Time: {created_at}\nTopics-Kind: manual\n");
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
    git_ok(project, &["update-ref", &format!("{REF_ROOT}/{}/{seq:010}", slug(session)), &commit], &[])?;
    prune(project, session);
    Ok(Some(commit))
}

struct Topic {
    session: String,
    project: Option<String>,
}

fn topic(db: &Connection, id: &str) -> rusqlite::Result<Option<Topic>> {
    db.query_row("SELECT session_key, project_path FROM topics WHERE id = ?", [id], |r| {
        Ok(Topic { session: r.get(0)?, project: r.get::<_, Option<String>>(1)?.filter(|p| !p.is_empty()) })
    })
    .optional()
}

/// The global coordinator reads and mutates no project: asked before any route.
fn refused(db: &Connection, id: &str) -> Option<Reply> {
    let coordinator = db
        .query_row("SELECT 1 FROM global_orchestrator_sessions WHERE scope = 'global' AND topic_id = ? LIMIT 1", [id], |_| Ok(()))
        .optional()
        // A database without the table never grants the role.
        .is_ok_and(|row| row.is_some());
    coordinator.then(|| {
        Reply::json(403, json!({ "error": "the global coordinator cannot access project checkpoints", "code": "orchestrator_topic_invariant" }))
    })
}

/// The file of one topic. An id that is not a plain file name is left to Bun.
fn file(env: &Env, id: &str) -> Option<PathBuf> {
    let plain = !id.is_empty() && !id.contains(['/', '\\', '\0', ':']);
    plain.then(|| env.state_dir.join("checkpoints").join(format!("{id}.json")))
}

fn load(path: &Path) -> Value {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_else(|| json!([]))
}

pub fn list(env: &Env, db: &Connection, id: &str) -> Answer {
    if let Some(reply) = refused(db, id) {
        return Ok(Some(reply));
    }
    let Some(path) = file(env, id) else { return Ok(None) };
    Ok(Some(Reply::ok(json!({ "checkpoints": load(&path) }))))
}

/// How many messages the active thread of a session holds (`loadActiveThread`).
fn message_count(db: &Connection, session: &str) -> rusqlite::Result<usize> {
    let mut statement = db.prepare("SELECT id, parent_id, branch_index FROM messages WHERE session_key = ? ORDER BY sort_order ASC")?;
    let rows = statement
        .query_map([session], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<i64>>(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut children: HashMap<Option<&str>, Vec<(&str, i64)>> = HashMap::new();
    for (id, parent, branch) in &rows {
        let parent = parent.as_deref().filter(|p| !p.is_empty());
        children.entry(parent).or_default().push((id, branch.unwrap_or(0)));
    }
    children.values_mut().for_each(|c| c.sort_by_key(|(_, branch)| *branch));
    let mut visited = HashSet::new();
    let mut pending: Vec<Option<&str>> = vec![None];
    let mut count = 0;
    while let Some(parent) = pending.pop() {
        let Some(siblings) = children.get(&parent) else { continue };
        let mut active = 0;
        if siblings.len() > 1 {
            active = db
                .query_row(
                    "SELECT active_branch_index FROM active_branches WHERE parent_id = ? AND session_key = ?",
                    [parent.unwrap_or("__root__"), session],
                    |r| r.get(0),
                )
                .optional()?
                .unwrap_or(0);
        }
        let mut selected: Vec<_> = siblings.iter().filter(|(_, branch)| *branch == active).collect();
        if selected.is_empty() {
            selected = siblings.iter().take(1).collect();
        }
        for (id, _) in selected {
            if visited.insert(*id) {
                count += 1;
                pending.push(Some(id));
            }
        }
    }
    Ok(count)
}

pub fn create(env: &Env, db: &Connection, request: &Request, id: &str) -> Answer {
    if let Some(reply) = refused(db, id) {
        return Ok(Some(reply));
    }
    let Some(path) = file(env, id) else { return Ok(None) };
    let Some(topic) = topic(db, id)? else {
        return Ok(Some(Reply::json(404, json!({ "error": "Topic not found" }))));
    };
    // The description is optional; an invalid body keeps the default.
    let body: Value = serde_json::from_slice(request.body).unwrap_or_else(|_| json!({}));
    // `null.description` throws in Bun, and a non-string description is kept as it is: both its own.
    let described = body.get("description").filter(|v| js::truthy(v));
    if body.is_null() || described.is_some_and(|v| !v.is_string()) {
        return Ok(None);
    }
    let count = message_count(db, &topic.session)?;
    let mut checkpoints = load(&path);
    // A file that is not a list is not ours to rewrite.
    let Some(all) = checkpoints.as_array_mut() else { return Ok(None) };
    let description = described.and_then(Value::as_str).map_or_else(|| format!("Checkpoint at {count} messages"), str::to_owned);

    let mut checkpoint = Map::new();
    checkpoint.insert("idx".into(), all.len().into());
    checkpoint.insert("messageCount".into(), count.into());
    checkpoint.insert("timestamp".into(), js::now_iso().into());
    checkpoint.insert("description".into(), description.clone().into());
    if let Some(project) = topic.project.as_deref().filter(|p| Path::new(p).exists()) {
        let hash = git(project, &["rev-parse", "HEAD"]);
        let branch = git(project, &["rev-parse", "--abbrev-ref", "HEAD"]);
        if hash.ok && branch.ok {
            checkpoint.insert("gitHash".into(), hash.stdout.into());
            checkpoint.insert("gitBranch".into(), branch.stdout.into());
        }
        // Never fatal: a checkpoint without a tree still rolls the conversation back.
        let commit = snapshot(env, project, &topic.session, &description).map(|made| {
            made.or_else(|| list_points(project, &topic.session).into_iter().find(|p| p.kind != "after").map(|p| p.commit))
        });
        match commit {
            Ok(Some(commit)) => {
                checkpoint.insert("treeCommit".into(), commit.into());
            }
            Ok(None) => {}
            Err(e) => eprintln!("[checkpoints] tree snapshot failed for {}: {e}", topic.session),
        }
    }
    let checkpoint = Value::Object(checkpoint);
    all.push(checkpoint.clone());
    let written = path
        .parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|()| std::fs::write(&path, serde_json::to_string_pretty(&checkpoints).unwrap_or_default()));
    Ok(Some(match written {
        Ok(()) => Reply::ok(json!({ "checkpoint": checkpoint })),
        Err(e) => Reply::error(500, &format!("cannot save the checkpoint: {e}")),
    }))
}

pub fn turn_list(db: &Connection, id: &str) -> Answer {
    if let Some(reply) = refused(db, id) {
        return Ok(Some(reply));
    }
    let Some(topic) = topic(db, id)? else {
        return Ok(Some(Reply::json(404, json!({ "error": "Topic not found" }))));
    };
    let points = match topic.project.as_deref().filter(|p| Path::new(p).exists()) {
        Some(project) => list_points(project, &topic.session),
        None => Vec::new(),
    };
    let points: Vec<Value> = points
        .into_iter()
        .filter(|p| p.kind != "after")
        .map(|p| json!({ "ref": p.reference, "commit": p.commit, "seq": p.seq, "label": p.label, "createdAt": p.created_at, "kind": p.kind }))
        .collect();
    Ok(Some(Reply::ok(json!({ "checkpoints": points }))))
}

#[cfg(test)]
mod tests {
    #[test]
    fn session_slugs_match_bun() {
        assert_eq!(super::slug("topic:ab..c"), "topic-ab.c");
        assert_eq!(super::slug("...x.LOCK"), "x");
        assert_eq!(super::slug("::"), "session");
        assert_eq!(super::slug("a\u{1F600}"), "a--");
    }
}
