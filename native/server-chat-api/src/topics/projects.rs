//! `server/routes/topics-projects.ts`: binding a chat to a project folder.

use topics_server_chat::checks::permission_policy::{legacy_autonomy_for_policy, policy_looseness};
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde_json::{json, Value};
use topics_server_core::js::iso_time;

use super::js;
use crate::ports::{NewWorktree, TopicsPorts};

const SKIP_DIRS: [&str; 4] = ["node_modules", "memory", "backups", "test-results"];
const PROJECT_MARKERS: [&str; 14] = [
    ".git", "package.json", "CLAUDE.md", "Cargo.toml", "go.mod", "pyproject.toml", "Makefile", "README.md",
    "tsconfig.json", "requirements.txt", "Dockerfile", "index.html", "server.ts", "server.py",
];
const LAST_MARKER: &str = "server.js";

pub fn is_existing_dir(path: &str) -> bool {
    Path::new(path).is_dir()
}

pub fn looks_like_project(dir: &str) -> bool {
    PROJECT_MARKERS.iter().chain([&LAST_MARKER]).any(|m| Path::new(dir).join(m).exists())
}

/// `<app data>/workspace`.
pub fn workspace_dir(ports: &dyn TopicsPorts) -> PathBuf {
    ports.app_data_dir().join("workspace")
}

/// The folders directly under the workspace that look like projects.
pub fn workspace_projects(workspace: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(workspace) else { return Vec::new() };
    entries
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let is_dir = e.file_type().is_ok_and(|t| t.is_dir());
            if !is_dir || name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) {
                return None;
            }
            let path = workspace.join(&name).to_string_lossy().into_owned();
            looks_like_project(&path).then_some(path)
        })
        .collect()
}

/// The model of the last real assistant turn, as the CLI stamped it.
pub fn last_transcript_model(text: &str) -> Option<String> {
    for line in text.rsplit('\n').take(400) {
        if !line.contains("\"assistant\"") || !line.contains("\"model\"") {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(line) else { continue };
        if let Some(model) = parsed["message"]["model"].as_str() {
            if !model.is_empty() && !model.starts_with('<') {
                return Some(model.to_string());
            }
        }
    }
    None
}

/// The `project_path` of every topic that has one; with `by_liveness`, live
/// before archived and most recently updated first.
pub fn topic_project_paths(db: &Connection, by_liveness: bool) -> rusqlite::Result<Vec<String>> {
    let order = if by_liveness { " ORDER BY archived ASC, updated_at DESC" } else { "" };
    let mut statement = db.prepare(&format!(
        "SELECT project_path FROM topics WHERE project_path IS NOT NULL AND project_path != ''{order}"
    ))?;
    let rows = statement.query_map([], |r| r.get::<_, String>(0))?;
    Ok(rows.filter_map(Result::ok).collect())
}

pub fn known_project_paths(ports: &dyn TopicsPorts, db: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut out: Vec<String> = ports.projects().into_iter().map(|p| p.path).collect();
    out.extend(topic_project_paths(db, false)?);
    out.extend(workspace_projects(&workspace_dir(ports)));
    Ok(out)
}

pub fn is_known_project(ports: &dyn TopicsPorts, db: &Connection, dir: &str) -> rusqlite::Result<bool> {
    if ports.project_by_path(dir).is_some() || workspace_projects(&workspace_dir(ports)).iter().any(|p| p == dir) {
        return Ok(true);
    }
    db.prepare("SELECT 1 FROM topics WHERE project_path = ? LIMIT 1")?.exists([dir])
}

/// A project name or slug, a `~/` or absolute path, or a workspace folder name,
/// to a directory on disk. A raw path is taken as given only for explicit local
/// actions (`trust_raw_paths`): otherwise it must already be a known project.
pub fn resolve_project_ref(ports: &dyn TopicsPorts, db: &Connection, reference: &str, trust_raw_paths: bool) -> rusqlite::Result<Option<String>> {
    let raw = js::trim(reference);
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.starts_with('/') || raw.starts_with("~/") {
        let absolute = ports.canonical_project_path(raw);
        if !is_existing_dir(&absolute) {
            return Ok(None);
        }
        let allowed = trust_raw_paths || is_known_project(ports, db, &absolute)?;
        return Ok(allowed.then_some(absolute));
    }
    // Known projects, strongest signal first.
    let mut candidates: Vec<(String, Option<String>, Option<String>)> =
        ports.projects().into_iter().filter(|p| !p.archived).map(|p| (p.path, Some(p.name), Some(p.slug))).collect();
    candidates.extend(topic_project_paths(db, true)?.into_iter().map(|p| (p, None, None)));
    let workspace = workspace_dir(ports);
    candidates.extend(workspace_projects(&workspace).into_iter().map(|p| (p, None, None)));
    let matches: Vec<String> = ports.match_project_ref_all(raw, &candidates).into_iter().filter(|p| is_existing_dir(p)).collect();
    if !matches.is_empty() {
        return Ok(matches.iter().find(|p| looks_like_project(p)).or_else(|| matches.first()).cloned());
    }
    // Last resort. The slug is checked before the join: an empty one would
    // hand back the workspace root.
    let slug: String = raw.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')).collect();
    if slug.is_empty() {
        return Ok(None);
    }
    let dir = workspace.join(slug).to_string_lossy().into_owned();
    Ok(is_existing_dir(&dir).then_some(dir))
}

/// The worktree name Bun derives from the admin folder or the path.
pub fn worktree_stem(admin_name: Option<&str>, abs_path: &str) -> String {
    let base = admin_name.filter(|n| !n.is_empty()).map(str::to_string).unwrap_or_else(|| {
        Path::new(abs_path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    });
    let mut out = String::new();
    let mut dash_run = false;
    for c in base.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' {
            out.push(c);
            dash_run = false;
        } else if !dash_run {
            out.push('-');
            dash_run = true;
        }
    }
    let stem: String = out.trim_start_matches(|c: char| !c.is_ascii_lowercase()).chars().take(56).collect();
    if stem.is_empty() {
        "adopted".into()
    } else {
        stem
    }
}

/// The worktree row an adopted session works in, made when nobody registered
/// the folder. Idempotent on the path. `Ok` is the row's id.
pub fn register_adopted_worktree(
    ports: &dyn TopicsPorts,
    project_dir: &str,
    abs_path: &str,
    admin_name: Option<&str>,
    branch: Option<&str>,
) -> Result<String, String> {
    let project = ports
        .project_by_path(project_dir)
        .or_else(|| ports.projects().into_iter().find(|p| ports.canonical_project_path(&p.path) == project_dir));
    let Some(project) = project else { return Err(format!("no Topics project at {project_dir}")) };
    let existing = ports.worktree_by_abs_path(abs_path);
    let marker = if existing.is_none() { ports.owner_marker(abs_path) } else { None };
    if existing.is_none() && marker.is_none() && ports.is_inside_worktree_root(abs_path) {
        return Err(format!("worktree {abs_path} is inside Topics' worktree root and nobody registered or marked it"));
    }
    if let Some(existing) = existing {
        if existing["projectId"].as_str() != Some(project.id.as_str()) {
            return Err(format!("worktree {abs_path} already belongs to another project"));
        }
        let id = js::to_string(&existing["id"]);
        if existing["status"] != "ready" {
            ports.set_worktree_ready(&id);
        }
        return Ok(id);
    }
    let taken = ports.worktree_names(&project.id);
    let stem = worktree_stem(admin_name, abs_path);
    let mut name = stem.clone();
    let mut i = 2;
    while taken.contains(&name) {
        name = format!("{stem}-{i}");
        i += 1;
    }
    let (source, session_ref) = match marker {
        Some(m) if !m.creator.is_empty() && m.creator != "topics" => (m.creator, Some(m.session_ref)),
        _ => ("adopted".to_string(), None),
    };
    let id = ports.create_worktree(NewWorktree {
        project_id: project.id,
        name,
        branch: branch.map(str::to_string),
        abs_path: abs_path.to_string(),
        source,
        session_ref,
    });
    ports.set_worktree_ready(&id);
    Ok(id)
}

/// The one gateway that binds a topic to a project folder.
pub fn bind_topic_to_project(
    ports: &dyn TopicsPorts,
    topic_id: &str,
    target_dir: &str,
    focus: bool,
    gesture: bool,
) -> bool {
    let Some(mut topic) = ports.topic_by_id(topic_id) else { return false };
    let id = js::to_string(&topic["id"]);
    if ports.is_global_orchestrator_topic(&id) {
        return false;
    }
    // A project is a folder. A missing path passes, a file does not.
    let target = Path::new(target_dir);
    if target.exists() && !target.is_dir() {
        return false;
    }
    let moved = topic["projectPath"].as_str() != Some(target_dir);
    // Nobody signed this bind (an agent or a heuristic asks for it): the chat keeps the
    // policy it had when the new project would hand it a looser one.
    let before = moved.then(|| ports.effective_policy(&topic)).flatten();
    js::set(&mut topic, "projectPath", Some(json!(target_dir)));
    if let Some(kept) = before {
        if ports.effective_policy(&topic).is_some_and(|after| policy_looseness(after) > policy_looseness(kept)) {
            js::set(&mut topic, "permissionPolicy", Some(json!(kept)));
            js::set(&mut topic, "autonomyLevel", Some(json!(legacy_autonomy_for_policy(kept))));
        }
    }
    if ports.list_topic_in_project(&mut topic, gesture) || moved {
        js::set(&mut topic, "updatedAt", Some(json!(iso_time(ports.now_ms()))));
        ports.save_topic(&topic);
        ports.broadcast(json!({ "type": "topic:updated", "topic": topic }));
    }
    if focus {
        let context = match &topic["browserState"]["contextId"] {
            Value::Null => id.clone(),
            v => js::to_string(v),
        };
        ports.move_topic_pane_to_project(&id, &context, target_dir);
        ports.broadcast(json!({ "type": "pane:focus-suggest", "topicId": id, "projectPath": target_dir }));
    }
    true
}

/// After the first answer: bind the project the messages mention.
pub fn auto_bind_project(ports: &dyn TopicsPorts, db: &Connection, topic: &Value) -> rusqlite::Result<()> {
    let id = js::to_string(&topic["id"]);
    if ports.is_global_orchestrator_topic(&id) || js::truthy(&topic["projectPath"]) {
        return Ok(());
    }
    let messages = ports.local_messages(js::text(topic, "sessionKey").unwrap_or_default());
    if messages.len() < 2 {
        return Ok(());
    }
    let Some(mentioned) = ports.detect_project_path(&messages).filter(|m| !m.is_empty()) else { return Ok(()) };
    let detected = ports.canonical_project_of(&mentioned).map(|p| p.path).unwrap_or(mentioned);
    if ports.topic_by_id(&id).is_some_and(|t| !js::truthy(&t["projectPath"])) {
        let focus = is_known_project(ports, db, &detected)?;
        bind_topic_to_project(ports, &id, &detected, focus, false);
    }
    Ok(())
}

/// The board project id of a topic's folder.
pub fn project_id_for_topic(ports: &dyn TopicsPorts, topic_id: &str) -> Option<String> {
    let topic = ports.topic_by_id(topic_id)?;
    let path = topic["projectPath"].as_str().filter(|p| !p.is_empty())?;
    Some(ports.project_id_for_path(path))
}
