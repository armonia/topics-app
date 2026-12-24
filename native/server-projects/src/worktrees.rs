//! The two reads of `server/routes/worktrees.ts`, with the port each checkout
//! is given (`services/worktree-ready.ts`).

use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use topics_server_files::paths;

use crate::{rows, Answer, Reply, Request};

const PORT_START: u32 = 20_000;
const PORT_SPAN: u32 = 20_000;

/// Ports of every known checkout, oldest first, so a newcomer never moves one.
struct Ports {
    by_path: HashMap<String, u32>,
    used: HashSet<u32>,
}

fn resolve(path: &str) -> String {
    paths::text(&paths::resolve(path))
}

impl Ports {
    fn new(db: &Connection) -> rusqlite::Result<Ports> {
        let mut statement = db.prepare("SELECT created_at, abs_path FROM worktrees")?;
        let mut known = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<(String, String)>>>()?;
        known.sort();
        let mut ports = Ports { by_path: HashMap::new(), used: HashSet::new() };
        for (_, path) in &known {
            ports.of(path);
        }
        Ok(ports)
    }

    fn of(&mut self, path: &str) -> u32 {
        let path = resolve(path);
        if let Some(port) = self.by_path.get(&path) {
            return *port;
        }
        let digest = Sha256::digest(path.as_bytes());
        let mut port = PORT_START + u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) % PORT_SPAN;
        for _ in 0..PORT_SPAN {
            if !self.used.contains(&port) {
                break;
            }
            port = PORT_START + (port - PORT_START + 1) % PORT_SPAN;
        }
        self.used.insert(port);
        self.by_path.insert(path, port);
        port
    }

    fn attach(&mut self, mut worktree: Value) -> Value {
        let port = self.of(worktree["absPath"].as_str().unwrap_or_default());
        if let Some(object) = worktree.as_object_mut() {
            object.insert("port".into(), port.into());
        }
        worktree
    }
}

/// `portForPath`: the port of one checkout, known or not.
pub fn port_for_path(db: &Connection, path: &str) -> rusqlite::Result<u32> {
    Ok(Ports::new(db)?.of(path))
}

const STATUSES: [&str; 3] = ["pending", "ready", "error"];

pub fn list(db: &Connection, request: &Request) -> Answer {
    let mut project = request.param("project_id");
    if project.is_none() {
        if let Some(path) = request.param("project_path") {
            let id = db.query_row("SELECT id FROM projects WHERE path = ?", [path], |r| r.get(0)).optional()?;
            project = Some(id.unwrap_or_else(|| "\0no-project".to_owned()));
        }
    }
    let status = request.param("status");
    if status.as_deref().is_some_and(|s| !STATUSES.contains(&s)) {
        return Ok(Some(Reply::error(400, "status must be one of: pending, ready, error")));
    }
    // As the store: an empty id is no filter.
    let project = project.filter(|p| !p.is_empty());
    let mut wheres = Vec::new();
    let mut params: Vec<&dyn rusqlite::ToSql> = Vec::new();
    if let Some(project) = &project {
        wheres.push("project_id = ?");
        params.push(project);
    }
    if let Some(status) = &status {
        wheres.push("status = ?");
        params.push(status);
    }
    let clause = if wheres.is_empty() { String::new() } else { format!(" WHERE {}", wheres.join(" AND ")) };
    let sql = format!("SELECT * FROM worktrees{clause} ORDER BY updated_at DESC");
    let found = rows::query(db, &sql, &params, rows::worktree)?;
    let mut ports = Ports::new(db)?;
    let found: Vec<Value> = found.into_iter().map(|w| ports.attach(w)).collect();
    Ok(Some(Reply::ok(json!({ "worktrees": found }))))
}

pub fn one(db: &Connection, id: &str) -> Answer {
    let found = db.query_row("SELECT * FROM worktrees WHERE id = ?", [id], rows::worktree).optional()?;
    Ok(Some(match found {
        Some(worktree) => Reply::ok(Ports::new(db)?.attach(worktree)),
        None => Reply::error(404, "Worktree not found"),
    }))
}
