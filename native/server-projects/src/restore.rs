//! Rollback, turn restore and their plans (`server/routes/checkpoints.ts` and
//! `services/checkpoint-restore-plan.ts`). The most destructive code of the slice.
//!
//! A restore touches only the paths this session changed between the target and
//! its newest snapshot, and among those only the ones the worktree still holds as
//! that snapshot recorded them: whatever is overwritten is therefore in a ref.
//!
//! Where Bun would still destroy unrecorded work this port skips the path instead
//! (see [`unrecorded`]): a file git ignores, a folder or a file that took the
//! place of the other. Every path is relative to the project folder, which may be
//! a subfolder of its repository: nothing outside it is listed or touched.
//!
//! "A turn is running" is Bun's `activeStreams`: the host says which sessions are
//! streaming, and a message row of the session with `partial = 1`, the durable
//! mark of the same fact, counts too.

use std::collections::HashSet;
use std::path::{Component, Path};

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use crate::checkpoints::{active_thread, file, load, refused, topic, Reads, Topic};
use crate::turns::{git, git_env, is_repo, list_points, restore_points, slug, with_worktree_index, TurnCheckpoint, REF_ROOT};
use crate::{js, Env, Outcome, Reply, Request};

const RESTORE_BATCH: usize = 200;

#[derive(Clone, Copy, PartialEq)]
enum State {
    Added,
    Modified,
    Deleted,
}

#[derive(Clone)]
struct Entry {
    /// Relative to the project folder (`git diff --relative`).
    path: String,
    state: State,
}

impl Entry {
    fn to_json(&self, skipped: bool) -> Value {
        let state = match self.state {
            State::Added => "added",
            State::Modified => "modified",
            State::Deleted => "deleted",
        };
        let mut value = json!({ "path": self.path, "state": state });
        if skipped {
            value["reason"] = "changed-after-checkpoint".into();
        }
        value
    }
}

#[derive(Default)]
struct Plan {
    target: String,
    latest: Option<String>,
    entries: Vec<Entry>,
    skipped: Vec<Entry>,
    blockers: Vec<(&'static str, Option<String>)>,
}

impl Plan {
    fn refused(code: &'static str, target: &str) -> Plan {
        Plan { target: target.to_owned(), blockers: vec![(code, None)], ..Plan::default() }
    }

    fn safe(&self) -> bool {
        self.blockers.is_empty()
    }

    fn skipped_json(&self) -> Vec<Value> {
        self.skipped.iter().map(|e| e.to_json(true)).collect()
    }

    fn to_json(&self) -> Value {
        let blockers: Vec<Value> = self
            .blockers
            .iter()
            .map(|(code, detail)| match detail {
                Some(detail) => json!({ "code": code, "detail": detail }),
                None => json!({ "code": code }),
            })
            .collect();
        json!({
            "targetCommit": self.target,
            "latestCommit": self.latest,
            "entries": self.entries.iter().map(|e| e.to_json(false)).collect::<Vec<_>>(),
            "skipped": self.skipped_json(),
            "blockers": blockers,
            "safe": self.safe(),
        })
    }

    /// `verdictFor`. A manual rollback keeps its conversation half under a
    /// files-only blocker; a turn restore has no other half.
    fn verdict(&self, manual: bool) -> (bool, Vec<(&'static str, Value)>) {
        let stop = self.blockers.iter().map(|b| b.0).find(|c| matches!(*c, "turn-in-progress" | "other-session-active" | "no-checkpoint"));
        let can = if manual { stop.is_none() } else { self.safe() };
        let mut fields = vec![("canProceed", Value::from(can))];
        if let Some(code) = stop.or_else(|| self.blockers.first().map(|b| b.0)) {
            fields.push(("blockedBy", code.into()));
        }
        fields.push(("filesRestorable", self.safe().into()));
        (can, fields)
    }
}

/// `{ <head>, plan, ...verdict }`.
fn answer(head: &[(&str, Value)], plan: &Plan, verdict: Vec<(&'static str, Value)>) -> Map<String, Value> {
    let mut body = Map::new();
    body.extend(head.iter().map(|(k, v)| (k.to_string(), v.clone())));
    body.insert("plan".into(), plan.to_json());
    body.extend(verdict.into_iter().map(|(k, v)| (k.to_owned(), v)));
    body
}

fn nul_list(out: &str) -> impl Iterator<Item = &str> {
    out.split('\0')
}

/// `manifestBetween`.
fn manifest(project: &str, from: &str, to: &str) -> Result<Vec<Entry>, String> {
    let out = git(project, &["diff", "--name-status", "-z", "--no-renames", "--relative", from, to]);
    if !out.ok {
        return Err(out.stderr);
    }
    let mut fields = nul_list(&out.stdout);
    let mut entries = Vec::new();
    while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
        let state = match status.chars().next() {
            Some('A') => State::Added,
            Some('D') => State::Deleted,
            Some('M' | 'T') => State::Modified,
            _ => continue,
        };
        if !path.is_empty() {
            entries.push(Entry { path: path.to_owned(), state });
        }
    }
    Ok(entries)
}

/// Another session that took a checkpoint in this repository after ours.
fn other_session_after(project: &str, session: &str, latest: &TurnCheckpoint) -> Option<String> {
    let out = git(project, &["for-each-ref", "--format=%(refname)%09%(creatordate:unix)", REF_ROOT]);
    if !out.ok {
        return None;
    }
    let lines: Vec<(&str, i64)> = out.stdout.split('\n').filter_map(|l| l.split_once('\t')).filter_map(|(r, at)| Some((r, at.parse().ok()?))).collect();
    let ours_at = lines.iter().find(|(r, _)| *r == latest.reference)?.1;
    let ours = slug(session);
    let mut newest: Option<(&str, i64)> = None;
    for (reference, at) in &lines {
        let Some(other) = reference.strip_prefix(REF_ROOT).and_then(|r| r.strip_prefix('/')).and_then(|r| r.split('/').next()) else { continue };
        if other != ours && *at > ours_at && newest.is_none_or(|n| *at > n.1) {
            newest = Some((other, *at));
        }
    }
    newest.map(|(other, at)| format!("{other} at {}", js::iso(at, 0)))
}

/// A path inside the project, with nothing that could lead out of it.
fn inside(path: &str) -> bool {
    !path.contains('\u{FFFD}') && Path::new(path).components().all(|c| matches!(c, Component::Normal(n) if !n.eq_ignore_ascii_case(".git")))
}

/// Every file and link under `dir` is one the plan removes.
fn only_removed(top: &Path, dir: &Path, removed: &HashSet<String>) -> bool {
    let Ok(children) = std::fs::read_dir(dir) else { return false };
    children.into_iter().all(|child| {
        let Ok(child) = child else { return false };
        match child.file_type() {
            Ok(kind) if kind.is_dir() => only_removed(top, &child.path(), removed),
            // `removed` holds git's paths: forward slashes on Windows too.
            Ok(_) => child.path().strip_prefix(top).ok().and_then(Path::to_str).is_some_and(|p| removed.contains(&p.replace(std::path::MAIN_SEPARATOR, "/"))),
            Err(_) => false,
        }
    })
}

/// Whether applying `entry` would destroy something no snapshot holds. The
/// snapshots do not see ignored files, and a path by path comparison does not see
/// a folder standing where a file goes, or the reverse. `removed` are the files
/// the plan deletes, which may make way.
fn unrecorded(top: &Path, entry: &Entry, removed: &HashSet<String>) -> bool {
    if !inside(&entry.path) {
        return true;
    }
    // A parent that is a file or a link: writing under it would replace or follow it.
    let mut parent = String::new();
    let mut parts = entry.path.split('/').peekable();
    while let Some(part) = parts.next() {
        if parts.peek().is_none() {
            break;
        }
        if !parent.is_empty() {
            parent.push('/');
        }
        parent.push_str(part);
        match std::fs::symlink_metadata(top.join(&parent)) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return !removed.contains(&parent),
            Err(e) => return e.kind() != std::io::ErrorKind::NotFound,
        }
    }
    let path = top.join(&entry.path);
    match std::fs::symlink_metadata(&path) {
        Err(e) => e.kind() != std::io::ErrorKind::NotFound,
        // A folder is never deleted; it is replaced only when nothing of its own stays in it.
        Ok(meta) if meta.is_dir() => entry.state != State::Added && !only_removed(top, &path, removed),
        // The newest snapshot lacks a `deleted` path: a file there was never recorded.
        Ok(_) => entry.state == State::Deleted,
    }
}

/// `buildRestorePlan`.
fn build_plan(env: &Env, project: &str, session: &str, target: &str, turn_active: bool) -> Result<Plan, String> {
    if !is_repo(project) {
        return Ok(Plan::refused("not-a-repo", target));
    }
    let all = list_points(project, session);
    let (Some(latest), Some(point)) = (all.first(), all.iter().find(|p| p.commit == target)) else {
        let mut plan = Plan::refused("no-checkpoint", target);
        plan.blockers[0].1 = Some(format!("{} checkpoints in session", all.len()));
        return Ok(plan);
    };
    let mut plan = Plan { target: target.to_owned(), latest: Some(latest.commit.clone()), ..Plan::default() };
    if turn_active {
        plan.blockers.push(("turn-in-progress", None));
    }
    if let Some(detail) = other_session_after(project, session, latest) {
        plan.blockers.push(("other-session-active", Some(detail)));
    }
    let manifest = manifest(project, &point.commit, &latest.commit)?;
    let changed: HashSet<String> = with_worktree_index(env, project, |index| {
        let out = git_env(project, &["diff", "--cached", "--name-only", "-z", "--relative", &latest.commit], index);
        if !out.ok {
            return Err(out.stderr);
        }
        Ok(nul_list(&out.stdout).filter(|p| !p.is_empty()).map(str::to_owned).collect())
    })?;
    // A `before` as the newest snapshot with a moved worktree: the end of that
    // turn was never recorded, and nobody can tell whose those changes are.
    if latest.kind == "before" && !changed.is_empty() && !turn_active {
        plan.blockers.push(("no-turn-mark", Some(format!("{} paths", changed.len()))));
    }
    let top = Path::new(project);
    let (skipped, owned): (Vec<Entry>, Vec<Entry>) = manifest.into_iter().partition(|e| changed.contains(&e.path));
    plan.skipped = skipped;
    // Removals first: they are what may make way for the writes.
    let mut removed = HashSet::new();
    for entry in owned.iter().filter(|e| e.state == State::Added) {
        if !unrecorded(top, entry, &removed) {
            removed.insert(entry.path.clone());
        }
    }
    for entry in owned {
        let keep = match entry.state {
            State::Added => removed.contains(&entry.path),
            _ => !unrecorded(top, &entry, &removed),
        };
        if keep { plan.entries.push(entry) } else { plan.skipped.push(entry) }
    }
    Ok(plan)
}

/// `applyRestorePlan`: `{ restored, removed, branch, conversationRewound, skipped }`.
/// An unsafe plan is refused, and nothing outside its entries is touched.
fn apply(project: &str, plan: &Plan) -> Result<Vec<(&'static str, Value)>, String> {
    if !plan.safe() {
        let codes: Vec<&str> = plan.blockers.iter().map(|b| b.0).collect();
        return Err(format!("restore refused: {}", codes.join(", ")));
    }
    let top = Path::new(project);
    let mut removed = 0;
    for entry in plan.entries.iter().filter(|e| e.state == State::Added && inside(&e.path)) {
        let path = top.join(&entry.path);
        // What cannot be deleted is left out of the count; the rest still goes on.
        if path.exists() && std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    let write: Vec<&str> = plan.entries.iter().filter(|e| e.state != State::Added).map(|e| e.path.as_str()).collect();
    let literal = [("GIT_LITERAL_PATHSPECS", "1".to_owned())];
    for batch in write.chunks(RESTORE_BATCH) {
        // `restore --worktree` moves neither HEAD nor the index.
        let mut args = vec!["restore", "--source", &plan.target, "--worktree", "--"];
        args.extend_from_slice(batch);
        let out = git_env(project, &args, &literal);
        if !out.ok {
            return Err(out.stderr);
        }
    }
    let head = git(project, &["symbolic-ref", "--short", "HEAD"]);
    Ok(vec![
        ("restored", write.len().into()),
        ("removed", removed.into()),
        ("branch", if head.ok { head.stdout.into() } else { Value::Null }),
        ("conversationRewound", false.into()),
        ("skipped", plan.skipped_json().into()),
    ])
}

/// Whether the host has a stream open for a session.
type Streaming<'a> = &'a dyn Fn(&str) -> bool;

fn turn_active(db: &Connection, session: &str, streaming: Streaming) -> rusqlite::Result<bool> {
    if streaming(session) {
        return Ok(true);
    }
    let row = db.query_row("SELECT 1 FROM messages WHERE session_key = ? AND partial = 1 LIMIT 1", [session], |_| Ok(())).optional()?;
    Ok(row.is_some())
}

fn folder(topic: &Topic) -> Option<&str> {
    topic.project.as_deref().filter(|p| Path::new(p).exists())
}

/// What a route answers when the database or git fail: Bun's uncaught error.
fn broken(context: &str, error: impl std::fmt::Display) -> Reply {
    eprintln!("[checkpoints] {context}: {error}");
    Reply::error(500, "Internal Server Error")
}

fn not_found(message: &str) -> Reply {
    Reply::json(404, json!({ "error": message }))
}

/// The `:idx` of a checkpoint: digits and nothing else. `0junk` is no index, and reading it as the
/// first checkpoint would roll the chat back to it.
fn index(segment: &str) -> Option<usize> {
    segment.bytes().all(|b| b.is_ascii_digit()).then(|| segment.parse().ok())?
}

/// `planForManual`.
fn manual_plan(env: &Env, db: &impl Reads, streaming: Streaming, topic: &Topic, checkpoint: &Value) -> Result<Plan, String> {
    let Some(project) = folder(topic) else { return Ok(Plan::refused("not-a-repo", "")) };
    let tree = checkpoint.get("treeCommit").filter(|v| js::truthy(v));
    let Some(tree) = tree else { return Ok(Plan::refused("legacy-checkpoint", "")) };
    let active = db.read(|c| turn_active(c, &topic.session, streaming)).map_err(|e| e.to_string())?;
    // A value that is not one of this session's commits finds no checkpoint.
    build_plan(env, project, &topic.session, tree.as_str().unwrap_or_default(), active)
}

/// `truncateSessionAfter`: everything hanging below `kept`, on every branch; all
/// of the session when nothing is kept. The messages deleted.
fn truncate_after(db: &Connection, session: &str, kept: Option<&str>) -> rusqlite::Result<usize> {
    let tx = db.unchecked_transaction()?;
    let rows: Vec<(String, Option<String>)> = tx
        .prepare("SELECT id, parent_id FROM messages WHERE session_key = ?")?
        .query_map([session], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut children: std::collections::HashMap<&str, Vec<&str>> = Default::default();
    for (id, parent) in &rows {
        if let Some(parent) = parent {
            children.entry(parent).or_default().push(id);
        }
    }
    let mut doomed: Vec<&str> = rows.iter().filter(|(_, parent)| parent.as_deref() == kept).map(|(id, _)| id.as_str()).collect();
    let mut seen: HashSet<&str> = doomed.iter().copied().collect();
    let mut next = 0;
    while next < doomed.len() {
        for child in children.get(doomed[next]).into_iter().flatten() {
            if seen.insert(child) {
                doomed.push(child);
            }
        }
        next += 1;
    }
    let mut deleted = 0;
    if !doomed.is_empty() {
        // Leaves first: `parent_id` is a foreign key.
        for id in doomed.iter().rev() {
            deleted += tx.execute("DELETE FROM messages WHERE id = ? AND session_key = ?", [id, &session])?;
        }
        let branch = "DELETE FROM active_branches WHERE session_key = ? AND parent_id = ?";
        for id in doomed.iter().copied().chain(kept) {
            tx.execute(branch, [session, id])?;
        }
        let roots_left = rows.iter().any(|(id, parent)| parent.is_none() && !seen.contains(id.as_str()));
        if !roots_left {
            tx.execute(branch, [session, "__root__"])?;
        }
        for id in &doomed {
            tx.execute("DELETE FROM compaction_markers WHERE session_key = ? AND after_message_id = ?", [session, id])?;
        }
        if !roots_left {
            tx.execute("DELETE FROM compaction_markers WHERE session_key = ?", [session])?;
        }
    }
    tx.commit()?;
    Ok(deleted)
}

/// `POST .../checkpoints/:idx/plan` and, with the writer, `/rollback`.
fn manual(env: &Env, db: &impl Reads, rollback: Option<&Connection>, streaming: Streaming, id: &str, idx: &str) -> Reply {
    let topic = match db.read(|c| topic(c, id)) {
        Ok(Some(topic)) => topic,
        Ok(None) => return not_found("Topic not found"),
        Err(e) => return broken("topic", e),
    };
    // A topic id that is not a file name has no checkpoint file.
    let path = file(env, id);
    let all = path.as_deref().map_or_else(|| json!([]), load);
    let found = index(idx).and_then(|i| Some((i, all.as_array()?.get(i)?.clone())));
    let (Some((idx, checkpoint)), Some(path)) = (found, path) else { return not_found("Checkpoint not found") };
    if checkpoint.is_null() {
        return not_found("Checkpoint not found");
    }
    let plan = match manual_plan(env, db, streaming, &topic, &checkpoint) {
        Ok(plan) => plan,
        Err(e) => return broken("restore plan", e),
    };
    let (can, verdict) = plan.verdict(true);
    let Some(writer) = rollback else {
        return Reply::ok(answer(&[("checkpoint", checkpoint)], &plan, verdict).into());
    };
    if !can {
        return Reply::json(409, answer(&[("error", "Restore refused".into())], &plan, verdict).into());
    }
    // How much conversation stays is read before the files move. Bun would empty
    // the whole chat for a checkpoint without a count: refused here.
    let Some(count) = checkpoint.get("messageCount").and_then(Value::as_i64) else {
        return broken("rollback", "the checkpoint has no messageCount");
    };
    // Files first: a git failure leaves the conversation whole.
    let mut files = Value::Null;
    if let (true, Some(project)) = (plan.safe(), folder(&topic)) {
        match apply(project, &plan) {
            Ok(outcome) => files = Value::Object(outcome.into_iter().map(|(k, v)| (k.to_owned(), v)).collect()),
            Err(e) => return Reply::json(500, answer(&[("error", e.into())], &plan, verdict).into()),
        }
    }
    let cut = active_thread(writer, &topic.session).and_then(|thread| {
        let keep = usize::try_from(count).unwrap_or(0).min(thread.len());
        let last = keep.checked_sub(1).map(|i| thread[i].as_str());
        Ok((keep, truncate_after(writer, &topic.session, last)?))
    });
    let (keep, deleted) = match cut {
        Ok(cut) => cut,
        Err(e) => return broken("truncate", e),
    };
    let remaining: Vec<Value> = all.as_array().map(|a| a.iter().take(idx + 1).cloned().collect()).unwrap_or_default();
    if let Err(e) = std::fs::write(&path, serde_json::to_string_pretty(&remaining).unwrap_or_default()) {
        return broken("save", e);
    }
    let mut body = Map::new();
    body.insert("ok".into(), true.into());
    body.insert("messageCount".into(), keep.into());
    body.insert("removed".into(), deleted.into());
    body.extend(answer(&[], &plan, verdict));
    body.insert("files".into(), files);
    Reply::ok(body.into())
}

/// The commit a body names; `None` for the newest. `Err` is a 400.
fn requested(body: &[u8]) -> Result<Option<String>, &'static str> {
    let text = String::from_utf8_lossy(body);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if text.trim().is_empty() {
        return Ok(None);
    }
    let parsed: Value = serde_json::from_str(text).map_err(|_| "invalid JSON body")?;
    let object = parsed.as_object().ok_or("body must be a JSON object")?;
    match object.get("commit") {
        None => Ok(None),
        Some(Value::String(commit)) if !commit.is_empty() => Ok(Some(commit.clone())),
        Some(_) => Err("commit must be a non-empty string"),
    }
}

/// `targetTurnPoint`: the restore point a body names, and its plan.
fn turn_target(env: &Env, db: &impl Reads, streaming: Streaming, topic: &Topic, body: &[u8]) -> Result<(Option<TurnCheckpoint>, Plan), Reply> {
    let Some(project) = folder(topic) else { return Ok((None, Plan::refused("not-a-repo", ""))) };
    let commit = requested(body).map_err(|message| Reply::json(400, json!({ "error": message })))?;
    let list = restore_points(project, &topic.session);
    let target = match &commit {
        Some(commit) => list.into_iter().find(|p| &p.commit == commit),
        None => list.into_iter().next(),
    };
    let Some(target) = target else { return Ok((None, Plan::refused("no-checkpoint", commit.as_deref().unwrap_or_default()))) };
    let active = db.read(|c| turn_active(c, &topic.session, streaming)).map_err(|e| broken("turn state", e))?;
    let plan = build_plan(env, project, &topic.session, &target.commit, active).map_err(|e| broken("restore plan", e))?;
    Ok((Some(target), plan))
}

/// `POST .../turn-checkpoints/plan` and `/restore` (what `/rewind` calls).
fn turn(env: &Env, db: &impl Reads, streaming: Streaming, id: &str, body: &[u8], restore: bool) -> Reply {
    let topic = match db.read(|c| topic(c, id)) {
        Ok(Some(topic)) => topic,
        Ok(None) => return not_found("Topic not found"),
        Err(e) => return broken("topic", e),
    };
    if restore && folder(&topic).is_none() {
        return Reply::json(400, json!({ "error": "This chat is not bound to a project folder", "code": "no_project" }));
    }
    let (checkpoint, plan) = match turn_target(env, db, streaming, &topic, body) {
        Ok(target) => target,
        Err(reply) => return reply,
    };
    let checkpoint_json = checkpoint.as_ref().map_or(Value::Null, TurnCheckpoint::to_json);
    let (can, verdict) = plan.verdict(false);
    if !restore {
        return Reply::ok(answer(&[("checkpoint", checkpoint_json)], &plan, verdict).into());
    }
    let (Some(_), true, Some(project)) = (checkpoint, can, folder(&topic)) else {
        return Reply::json(409, answer(&[("error", "Restore refused".into())], &plan, verdict).into());
    };
    match apply(project, &plan) {
        Ok(outcome) => {
            let mut body = answer(&[("ok", true.into()), ("checkpoint", checkpoint_json)], &plan, verdict);
            body.extend(outcome.into_iter().map(|(k, v)| (k.to_owned(), v)));
            Reply::ok(body.into())
        }
        Err(e) => Reply::json(500, answer(&[("error", e.into())], &plan, verdict).into()),
    }
}

/// Whether the address asks what a rollback or a restore would do.
pub(crate) fn is_plan(method: &str, path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    method == "POST" && matches!(parts.as_slice(), ["", "api", "topics", _, "checkpoints", _, "plan"] | ["", "api", "topics", _, "turn-checkpoints", "plan"])
}

/// `writer`: the connection that writes, held by the caller. Without it only the plans
/// are answered.
pub(crate) fn handle(env: &Env, db: &impl Reads, writer: Option<&Connection>, request: &Request, streaming: Streaming) -> Option<Outcome> {
    let parts: Vec<&str> = request.path.split('/').collect();
    let ["", "api", "topics", id, kind @ ("checkpoints" | "turn-checkpoints"), rest @ ..] = parts.as_slice() else { return None };
    let dotted = |s: &&str| matches!(s.to_ascii_lowercase().as_str(), "." | ".." | "%2e" | ".%2e" | "%2e." | "%2e%2e");
    if id.is_empty() || parts.iter().any(dotted) || request.path.contains('\\') {
        return None;
    }
    let invalid = || Some(Reply::json(400, json!({ "error": "invalid topic id" })).into());
    let Some(id) = crate::decode(id) else { return invalid() };
    // Before any route reads topic state, files or refs, whatever the method.
    match db.read(|c| Ok(refused(c, &id))) {
        Ok(None) => {}
        Ok(Some(reply)) => return Some(reply.into()),
        Err(e) => return Some(broken("coordinator", e).into()),
    }
    let reply = match (request.method, *kind, rest) {
        ("POST", "checkpoints", [idx, "plan"]) => manual(env, db, None, streaming, &id, &crate::decode(idx)?),
        ("POST", "checkpoints", [idx, "rollback"]) => manual(env, db, Some(writer?), streaming, &id, &crate::decode(idx)?),
        ("POST", "turn-checkpoints", ["plan"]) => turn(env, db, streaming, &id, request.body, false),
        ("POST", "turn-checkpoints", ["restore"]) if writer.is_some() => turn(env, db, streaming, &id, request.body, true),
        // SECURITY: Bun joins any decoded id into `checkpoints/<id>.json`, so
        // `..%2F` reads other JSON files of the machine. Refused on purpose: a
        // chat id is never a path.
        ("GET", "checkpoints", []) if file(env, &id).is_none() => return invalid(),
        _ => return None,
    };
    Some(reply.into())
}

#[cfg(test)]
pub(crate) mod tests;
