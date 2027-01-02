//! The lists and the manual checkpoint of `server/routes/checkpoints.ts`. The
//! rollback, the plans and the turn restore are in [`crate::restore`].

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Map, Value};
use topics_server_core::{Db, DbError};

use crate::turns::{capture_turn_checkpoint, git, restore_points, TurnCheckpoint};
use crate::{js, Answer, Env, Reply, Request};

/// Where the routes that run git read the database: each read ends before git starts, so a
/// slow repository keeps no connection from the others.
pub trait Reads {
    fn read<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, DbError>;
}

impl Reads for Db {
    fn read<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, DbError> {
        self.read_blocking(query)
    }
}

/// For who has one connection of its own.
impl Reads for Connection {
    fn read<T>(&self, query: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, DbError> {
        Ok(query(self)?)
    }
}

pub(crate) struct Topic {
    pub session: String,
    pub project: Option<String>,
}

pub(crate) fn topic(db: &Connection, id: &str) -> rusqlite::Result<Option<Topic>> {
    db.query_row("SELECT session_key, project_path FROM topics WHERE id = ?", [id], |r| {
        Ok(Topic { session: r.get(0)?, project: r.get::<_, Option<String>>(1)?.filter(|p| !p.is_empty()) })
    })
    .optional()
}

/// The global coordinator reads and mutates no project: asked before any route.
pub(crate) fn refused(db: &Connection, id: &str) -> Option<Reply> {
    let coordinator = db
        .query_row("SELECT 1 FROM global_orchestrator_sessions WHERE scope = 'global' AND topic_id = ? LIMIT 1", [id], |_| Ok(()))
        .optional()
        // A database without the table never grants the role.
        .is_ok_and(|row| row.is_some());
    coordinator.then(|| {
        Reply::json(403, json!({ "error": "the global coordinator cannot access project checkpoints", "code": "orchestrator_topic_invariant" }))
    })
}

/// The file of one topic; `None` for an id that is not a plain file name.
pub(crate) fn file(env: &Env, id: &str) -> Option<PathBuf> {
    let plain = !id.is_empty() && !id.contains(['/', '\\', '\0', ':']);
    plain.then(|| env.state_dir.join("checkpoints").join(format!("{id}.json")))
}

pub(crate) fn load(path: &Path) -> Value {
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

/// The ids of the active thread of a session, root first (`loadActiveThread`).
pub(crate) fn active_thread(db: &Connection, session: &str) -> rusqlite::Result<Vec<String>> {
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
    let mut thread = Vec::new();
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
                thread.push((*id).to_owned());
                pending.push(Some(id));
            }
        }
    }
    Ok(thread)
}

pub fn create(env: &Env, db: &impl Reads, request: &Request, id: &str) -> Result<Option<Reply>, DbError> {
    if let Some(reply) = db.read(|c| Ok(refused(c, id)))? {
        return Ok(Some(reply));
    }
    let Some(topic) = db.read(|c| topic(c, id))? else {
        return Ok(Some(Reply::json(404, json!({ "error": "Topic not found" }))));
    };
    // SECURITY: the id names the file that is written.
    let Some(path) = file(env, id) else { return Ok(Some(Reply::json(400, json!({ "error": "invalid topic id" })))) };
    // The description is optional; an invalid body keeps the default.
    let body: Value = serde_json::from_slice(request.body).unwrap_or_else(|_| json!({}));
    // `null.description` throws in Bun. A non-string description is stored as it is.
    if body.is_null() {
        return Ok(Some(Reply::error(500, "Internal Server Error")));
    }
    let described = body.get("description").filter(|v| js::truthy(v)).cloned();
    let count = db.read(|c| active_thread(c, &topic.session))?.len();
    let mut checkpoints = load(&path);
    // A file that is not a list: Bun's `push` throws, and the file is left as it is.
    let Some(all) = checkpoints.as_array_mut() else { return Ok(Some(Reply::error(500, "Internal Server Error"))) };
    let description = described.unwrap_or_else(|| format!("Checkpoint at {count} messages").into());
    let label = description.as_str().map_or_else(|| description.to_string(), str::to_owned);

    let mut checkpoint = Map::new();
    checkpoint.insert("idx".into(), all.len().into());
    checkpoint.insert("messageCount".into(), count.into());
    checkpoint.insert("timestamp".into(), js::now_iso().into());
    checkpoint.insert("description".into(), description);
    if let Some(project) = topic.project.as_deref().filter(|p| Path::new(p).exists()) {
        let hash = git(project, &["rev-parse", "HEAD"]);
        let branch = git(project, &["rev-parse", "--abbrev-ref", "HEAD"]);
        if hash.ok && branch.ok {
            checkpoint.insert("gitHash".into(), hash.stdout.into());
            checkpoint.insert("gitBranch".into(), branch.stdout.into());
        }
        // Never fatal: a checkpoint without a tree still rolls the conversation back.
        // Nothing new to record means the newest restore point holds these bytes.
        let commit = capture_turn_checkpoint(env, project, &topic.session, &label, "manual").map(|made| {
            made.or_else(|| restore_points(project, &topic.session).into_iter().next()).map(|p| p.commit)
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

pub fn turn_list(db: &impl Reads, id: &str) -> Result<Option<Reply>, DbError> {
    if let Some(reply) = db.read(|c| Ok(refused(c, id)))? {
        return Ok(Some(reply));
    }
    let Some(topic) = db.read(|c| topic(c, id))? else {
        return Ok(Some(Reply::json(404, json!({ "error": "Topic not found" }))));
    };
    let points = match topic.project.as_deref().filter(|p| Path::new(p).exists()) {
        Some(project) => restore_points(project, &topic.session),
        None => Vec::new(),
    };
    let points: Vec<Value> = points.iter().map(TurnCheckpoint::to_json).collect();
    Ok(Some(Reply::ok(json!({ "checkpoints": points }))))
}
