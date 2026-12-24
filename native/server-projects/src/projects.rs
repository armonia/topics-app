//! The reads of `server/routes/projects.ts`, with `resolve-open`
//! (`lib/os-open-path.ts`, `shared/os-open-path.ts`) and the session defaults
//! (`lib/session-defaults.ts`).

use std::path::Path;

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use crate::{js, rows, visibility, Answer, Reply, Request};

const NOT_FOUND: &str = "Project not found";

fn by(db: &Connection, column: &str, value: &str) -> rusqlite::Result<Option<Value>> {
    db.query_row(&format!("SELECT * FROM projects WHERE {column} = ?"), [value], rows::project).optional()
}

pub fn list(db: &Connection, request: &Request) -> Answer {
    let viewer = visibility::viewer(db, request.device_id)?;
    if let Some(path) = request.param("path") {
        // A miss and a project that is not the caller's answer the same: `null`.
        let project = by(db, "path", &path)?.filter(|p| viewer.sees(p));
        return Ok(Some(Reply::ok(project.unwrap_or(Value::Null))));
    }
    let archived = i64::from(request.param("archived").as_deref() == Some("true"));
    let mut projects = rows::query(db, "SELECT * FROM projects WHERE archived = ? ORDER BY updated_at DESC", &[&archived], rows::project)?;
    projects.retain(|p| viewer.sees(p));
    Ok(Some(Reply::ok(json!({ "projects": projects }))))
}

pub fn one(db: &Connection, request: &Request, id: &str) -> Answer {
    let viewer = visibility::viewer(db, request.device_id)?;
    Ok(Some(match by(db, "id", id)?.filter(|p| viewer.sees(p)) {
        Some(project) => Reply::ok(project),
        None => Reply::error(404, NOT_FOUND),
    }))
}

const DEFAULT_KEYS: [&str; 5] = ["provider", "model", "effort", "fast", "subagentModel"];
const SUBAGENT_MODELS: [&str; 5] = ["inherit", "sonnet", "opus", "fable", "haiku"];

/// The five columns of one layer, `fast` as a boolean.
fn layer(row: &rusqlite::Row<'_>) -> rusqlite::Result<[Value; 5]> {
    let mut out: [Value; 5] = Default::default();
    for (i, slot) in out.iter_mut().enumerate() {
        *slot = js::value(row.get_ref(i)?);
    }
    if !out[3].is_null() {
        out[3] = Value::Bool(out[3] == json!(1));
    }
    Ok(out)
}

fn object(layer: &[Value; 5]) -> Value {
    Value::Object(DEFAULT_KEYS.iter().zip(layer).map(|(k, v)| (k.to_string(), v.clone())).collect::<Map<_, _>>())
}

pub fn session_defaults(db: &Connection, request: &Request, id: &str) -> Answer {
    let viewer = visibility::viewer(db, request.device_id)?;
    if by(db, "id", id)?.filter(|p| viewer.sees(p)).is_none() {
        return Ok(Some(Reply::error(404, NOT_FOUND)));
    }
    let project = db
        .query_row(
            "SELECT session_default_provider, session_default_model, session_default_effort, session_default_fast, \
             session_default_subagent_model FROM projects WHERE id = ?",
            [id],
            layer,
        )
        .ok();
    // A settings row or a column that cannot be read is the empty layer, as in Bun.
    let mut app = db
        .query_row(
            "SELECT session_default_provider, session_default_model, session_default_effort, session_default_fast, \
             task_subagent_model FROM app_settings WHERE id = 1",
            [],
            layer,
        )
        .unwrap_or_default();
    let subagent = app[4].as_str().map(|s| s.trim().to_lowercase()).filter(|s| SUBAGENT_MODELS.contains(&s.as_str()));
    app[4] = subagent.map(Value::from).unwrap_or(Value::Null);
    let mut defaults = app.clone();
    for (i, slot) in defaults.iter_mut().enumerate() {
        if let Some(own) = project.as_ref().map(|p| &p[i]).filter(|v| !v.is_null()) {
            *slot = own.clone();
        }
    }
    let project = project.as_ref().map(object).unwrap_or(Value::Null);
    Ok(Some(Reply::ok(json!({ "app": object(&app), "project": project, "defaults": object(&defaults) }))))
}

const VCS_MARKERS: [&str; 3] = [".git", ".hg", ".svn"];
const MANIFEST_MARKERS: [&str; 12] = [
    "package.json", "Cargo.toml", "go.mod", "pyproject.toml", "deno.json", "deno.jsonc",
    "requirements.txt", "Gemfile", "composer.json", "pom.xml", "build.gradle", "CMakeLists.txt",
];
const MAX_ANCESTORS: usize = 12;

fn has_drive(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

fn strip_trailing_separator(mut p: &str) -> &str {
    while p.len() > 1 && (p.ends_with('/') || p.ends_with('\\')) {
        let head = &p[..p.len() - 1];
        if head.len() == 2 && has_drive(head) {
            break;
        }
        p = head;
    }
    p
}

/// `normalizeOsOpenPath`: the clean absolute path the system handed over, or `None`.
fn normalize(raw: &str) -> Option<String> {
    let mut p = raw.trim().to_owned();
    if p.len() >= 2 && ((p.starts_with('"') && p.ends_with('"')) || (p.starts_with('\'') && p.ends_with('\''))) {
        p = p[1..p.len() - 1].to_owned();
    }
    if p.get(..7).is_some_and(|s| s.eq_ignore_ascii_case("file://")) {
        let mut rest = p[7..].to_owned();
        match rest.find('/') {
            // A host in the authority is not a local path.
            Some(slash) if slash > 0 => return None,
            Some(_) => rest.remove(0),
            None => ' ',
        };
        if let Some(decoded) = crate::decode(&rest) {
            rest = decoded;
        }
        p = if has_drive(&rest) { rest } else { format!("/{rest}") };
    }
    let windows = has_drive(&p) && matches!(p.as_bytes().get(2), Some(b'/' | b'\\'));
    if !(p.starts_with('/') || windows || p.starts_with("\\\\")) {
        return None;
    }
    Some(strip_trailing_separator(&p).to_owned())
}

fn parent_dir(p: &str) -> Option<String> {
    let cut = p.rfind(['/', '\\'])?;
    if cut == 0 {
        return (p.len() > 1).then(|| "/".to_owned());
    }
    let head = &p[..cut];
    if head.len() == 2 && has_drive(head) {
        return Some(format!("{head}/"));
    }
    (!head.is_empty()).then(|| head.to_owned())
}

fn contains(root: &str, child: &str) -> bool {
    let r = strip_trailing_separator(root);
    if child == r {
        return true;
    }
    let sep = if r.ends_with('/') || r.ends_with('\\') { "" } else { "/" };
    child.starts_with(&format!("{r}{sep}")) || child.starts_with(&format!("{r}\\"))
}

fn deepest_containing(candidates: &[String], file: &str) -> Option<String> {
    let depth = |p: &str| p.split(['/', '\\']).filter(|s| !s.is_empty()).count();
    let mut best: Option<String> = None;
    for candidate in candidates.iter().filter_map(|c| normalize(c)) {
        if contains(&candidate, file) && best.as_deref().is_none_or(|b| depth(&candidate) > depth(b)) {
            best = Some(candidate);
        }
    }
    best
}

pub fn resolve_open(db: &Connection, request: &Request) -> Answer {
    let Some(raw) = request.param("path").filter(|p| !p.is_empty()) else {
        return Ok(Some(Reply::error(400, "path required")));
    };
    let viewer = visibility::viewer(db, request.device_id)?;
    let target = |value: Value| Ok(Some(Reply::ok(json!({ "target": value }))));
    let Some(path) = normalize(&raw) else { return target(Value::Null) };
    let Ok(meta) = std::fs::metadata(&path) else { return target(Value::Null) };
    if meta.is_dir() {
        return target(json!({ "kind": "project", "key": path }));
    }
    let mut ancestors = Vec::new();
    let mut current = parent_dir(&path);
    while let Some(dir) = current {
        current = parent_dir(&dir).filter(|next| *next != dir);
        ancestors.push(dir);
    }
    ancestors.truncate(MAX_ANCESTORS);
    let marked = |markers: &[&str]| -> Vec<String> {
        ancestors.iter().filter(|dir| markers.iter().any(|m| Path::new(dir).join(m).exists())).cloned().collect()
    };
    let mut known = rows::query(db, "SELECT * FROM projects WHERE archived = 0 ORDER BY updated_at DESC", &[], rows::project)?;
    known.retain(|p| viewer.sees(p));
    let known: Vec<String> = known.iter().filter_map(|p| p["path"].as_str().map(str::to_owned)).collect();
    let root = deepest_containing(&known, &path)
        .or_else(|| deepest_containing(&marked(&VCS_MARKERS), &path))
        .or_else(|| deepest_containing(&marked(&MANIFEST_MARKERS), &path))
        .or_else(|| parent_dir(&path))
        .unwrap_or_else(|| path.clone());
    target(json!({ "kind": "file", "key": path, "projectPath": root }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_what_the_system_hands_over() {
        assert_eq!(normalize(" \"/a/b/\" ").as_deref(), Some("/a/b"));
        assert_eq!(normalize("file:///a/with%20space").as_deref(), Some("/a/with space"));
        assert_eq!(normalize("file:///C:/x").as_deref(), Some("C:/x"));
        assert_eq!(normalize("file://server/share"), None);
        assert_eq!(normalize("relative/x"), None);
        assert_eq!(normalize("C:/").as_deref(), Some("C:/"));
        assert_eq!(parent_dir("/a").as_deref(), Some("/"));
        assert_eq!(parent_dir("/"), None);
    }
}
