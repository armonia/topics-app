//! `server/lib/tab-resolver.ts`: from a tab permalink to what an agent can use:
//! what the tab is, whether it is open, on which surface, and what to call next.
//! Read only: it never writes `ui_state`.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde_json::{json, Map, Value};
use topics_server_core::rusqlite::{Connection, Params};

use crate::ports::{js_text, BoardIds, TaskIdRef, TaskIds, TaskSlug};
use crate::services::project_store::rows;
use crate::shared::project_keys::{project_panes_key, PROJECT_PANES_PREFIX};
use crate::shared::tab_link::{describe_tab_target, parse_tab_ref, TabTarget};

type Row = Map<String, Value>;

/// A lookup the host answers.
pub type Lookup<'a, T> = &'a dyn Fn(&str) -> Option<T>;

/// The headless browser contexts.
#[derive(Clone, Debug, serde::Deserialize)]
pub struct BrowserContext {
    pub id: String,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

pub struct TabResolverDeps<'a> {
    pub db: &'a Connection,
    pub board_ids: &'a dyn BoardIds,
    pub slugs: &'a dyn TaskSlug,
    pub task_ids: &'a dyn TaskIds,
    /// Absent: no information, not "no live browser".
    pub list_browser_contexts: Option<&'a dyn Fn() -> Vec<BrowserContext>>,
    /// The registered native panes.
    pub list_delegated_context_ids: Option<&'a dyn Fn() -> Vec<String>>,
    /// `resolveTopicCwd`.
    pub resolve_cwd_for_topic: Option<Lookup<'a, String>>,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct TabNextStep {
    pub tool: String,
    pub args: Value,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct ResolvedTab {
    pub kind: String,
    pub key: String,
    pub title: Value,
    /// "open", "closed", "archived" or "unknown".
    pub state: &'static str,
    /// "app", "project:…" or "task:…".
    pub surface: String,
    /// Only what is known.
    pub pointers: Map<String, Value>,
    pub next: TabNextStep,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflict: Option<Value>,
}

fn step(tool: &str, args: Value) -> TabNextStep {
    TabNextStep { tool: tool.into(), args }
}

// ── Defensive reads: a missing table is "I do not know" ──────────────────────

fn safe_all(db: &Connection, sql: &str, params: impl Params) -> Vec<Row> {
    rows(db, sql, params).unwrap_or_default()
}

fn safe_get(db: &Connection, sql: &str, params: impl Params) -> Option<Row> {
    safe_all(db, sql, params).into_iter().next()
}

/// A column that is a non-empty string.
fn filled<'a>(row: &'a Row, key: &str) -> Option<&'a str> {
    row.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn cell(row: &Row, key: &str) -> Value {
    row.get(key).cloned().unwrap_or(Value::Null)
}

fn archived(row: &Row) -> bool {
    row.get("archived").and_then(Value::as_f64) == Some(1.0)
}

fn parse_object(value: Option<&Value>) -> Option<Value> {
    value.and_then(Value::as_str).and_then(js_text::parse_json).filter(Value::is_object)
}

fn read_ui_state(db: &Connection, key: &str) -> Option<Value> {
    parse_object(safe_get(db, "SELECT value FROM ui_state WHERE key = ?", [key])?.get("value"))
}

fn read_ui_state_like(db: &Connection, pattern: &str) -> Vec<(String, Value)> {
    safe_all(db, "SELECT key, value FROM ui_state WHERE key LIKE ?", [pattern])
        .into_iter()
        .filter_map(|r| Some((js_text::string(&cell(&r, "key")), parse_object(r.get("value"))?)))
        .collect()
}

const APP_PANE_KEY: &str = "pane-store-v2";
pub const TASK_TABS_PREFIX: &str = "task-browser-tabs:";
pub const TASK_LAYOUT_PREFIX: &str = "task-browser-layout:";

/// Every path the server really knows: the domain project hashes invert on.
pub fn known_project_paths(db: &Connection) -> Vec<String> {
    let queries = [
        "SELECT path AS p FROM projects",
        "SELECT abs_path AS p FROM worktrees",
        "SELECT DISTINCT project_path AS p FROM topics WHERE project_path IS NOT NULL AND project_path <> ''",
    ];
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for sql in queries {
        for r in safe_all(db, sql, []) {
            if let Some(p) = filled(&r, "p") {
                if seen.insert(p.to_string()) {
                    out.push(p.to_string());
                }
            }
        }
    }
    out
}

/// djb2 collides, so a key may invert to several paths.
type KeyIndex = HashMap<String, Vec<String>>;

fn build_project_key_index(db: &Connection) -> KeyIndex {
    let mut index = KeyIndex::new();
    for p in known_project_paths(db) {
        index.entry(project_panes_key(&p)).or_default().push(p);
    }
    index
}

/// The surface of a project row: the hinted path, the only one, or `#<hash>`.
fn project_surface(key: &str, index: &KeyIndex, hint: Option<&str>) -> (String, Option<String>) {
    let candidates = index.get(key).map(Vec::as_slice).unwrap_or_default();
    let chosen = hint
        .filter(|h| !h.is_empty() && candidates.iter().any(|c| c == h))
        .or_else(|| (candidates.len() == 1).then(|| candidates[0].as_str()));
    match chosen {
        Some(path) => (format!("project:{path}"), Some(path.to_string())),
        None => (format!("project:#{}", key.get(PROJECT_PANES_PREFIX.len()..).unwrap_or("")), None),
    }
}

// ── Presence ─────────────────────────────────────────────────────────────────

struct Presence {
    open: bool,
    surface: String,
    pane: Option<Value>,
    project_path: Option<String>,
    task_id: Option<String>,
}

fn open(surface: String) -> Presence {
    Presence { open: true, surface, pane: None, project_path: None, task_id: None }
}

impl Presence {
    fn state(&self) -> &'static str {
        if self.open { "open" } else { "closed" }
    }
}

fn records(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten().filter(|v| v.is_object())
}

#[derive(Default)]
struct Search<'a> {
    /// A chat in a project window is an id in `openChatTopicIds`, not a pane.
    project_chat_topic_id: Option<&'a str>,
    task_browser_context_id: Option<&'a str>,
    task_layout_pane_ids: &'a [&'a str],
    /// The project path the link carries.
    project_hint: Option<&'a str>,
}

/// Live panes first (app, project, task), closed ones last.
fn find_presence(db: &Connection, index: &KeyIndex, matches: impl Fn(&Value) -> bool, search: Search) -> Option<Presence> {
    let app = read_ui_state(db, APP_PANE_KEY);
    if let Some(panes) = app.as_ref().map(|a| &a["panes"]).filter(|p| p.is_object()) {
        if let Some((_, pane)) = js_text::entries(panes).into_iter().find(|(_, p)| p.is_object() && matches(p)) {
            return Some(Presence { pane: Some(pane.clone()), ..open("app".into()) });
        }
    }

    for (key, blob) in read_ui_state_like(db, &format!("{PROJECT_PANES_PREFIX}%")) {
        let in_project = |pane: Option<Value>| {
            let (surface, project_path) = project_surface(&key, index, search.project_hint);
            Some(Presence { pane, project_path, ..open(surface) })
        };
        if let Some(pane) = records(&blob["nonChatPanes"]).find(|p| matches(p)) {
            return in_project(Some(pane.clone()));
        }
        if let Some(topic) = search.project_chat_topic_id {
            if blob["openChatTopicIds"].as_array().is_some_and(|ids| ids.iter().any(|id| id.as_str() == Some(topic))) {
                return in_project(None);
            }
        }
    }

    let owned = |key: &str, prefix: &str, pane: Option<Value>| {
        let task_id = key.get(prefix.len()..).unwrap_or("").to_string();
        Presence { pane, task_id: Some(task_id.clone()), ..open(format!("task:{task_id}")) }
    };
    if let Some(context) = search.task_browser_context_id {
        for (key, blob) in read_ui_state_like(db, &format!("{TASK_TABS_PREFIX}%")) {
            if let Some(tab) = records(&blob["tabs"]).find(|t| t["contextId"].as_str() == Some(context)) {
                return Some(owned(&key, TASK_TABS_PREFIX, Some(tab.clone())));
            }
        }
    }
    if !search.task_layout_pane_ids.is_empty() {
        let wanted = |id: &Value| id.as_str().is_some_and(|id| search.task_layout_pane_ids.contains(&id));
        for (key, blob) in read_ui_state_like(db, &format!("{TASK_LAYOUT_PREFIX}%")) {
            if records(&blob["groups"]).any(|g| g["paneIds"].as_array().is_some_and(|ids| ids.iter().any(wanted))) {
                return Some(owned(&key, TASK_LAYOUT_PREFIX, None));
            }
        }
    }

    // Closed: `closedStack` carries url and title and looks alive.
    let app = app?;
    let closed = |surface: String| Presence { open: false, ..open(surface) };
    for record in records(&app["closedStack"]) {
        let pane = &record["pane"];
        if !pane.is_object() || !matches(pane) {
            continue;
        }
        let project = record["projectPath"].as_str();
        let surface = project.filter(|p| !p.is_empty()).map_or_else(|| "app".into(), |p| format!("project:{p}"));
        return Some(Presence { pane: Some(pane.clone()), project_path: project.map(String::from), ..closed(surface) });
    }
    let tombstones = &app["tombstones"];
    let dead = tombstones.is_object() && js_text::entries(tombstones).into_iter().any(|(id, _)| matches(&json!({ "id": id })));
    dead.then(|| closed("app".into()))
}

// ── Content: the sources with authority ──────────────────────────────────────

fn load_topic(db: &Connection, topic_id: &str) -> Option<Row> {
    safe_get(db, "SELECT id, name, archived, session_key, project_path, worktree_id FROM topics WHERE id = ?", [topic_id])
}

fn topic_cwd(deps: &TabResolverDeps, topic: &Row) -> Option<String> {
    if let Some(resolve) = deps.resolve_cwd_for_topic {
        let id = js_text::string(&cell(topic, "id"));
        if let Some(cwd) = resolve(&id).filter(|c| !c.is_empty()) {
            return Some(cwd);
        }
    }
    if let Some(worktree) = filled(topic, "worktree_id") {
        let found = safe_get(deps.db, "SELECT abs_path, status FROM worktrees WHERE id = ?", [worktree]);
        if let Some(path) = found.filter(|w| filled(w, "status") == Some("ready")).and_then(|w| filled(&w, "abs_path").map(String::from)) {
            return Some(path);
        }
    }
    filled(topic, "project_path").map(String::from)
}

/// The folder of a task: `tasks.project_id` is the board id, a hash of a path.
fn task_project_path(deps: &TabResolverDeps, project_id: Option<&str>) -> Option<String> {
    let project_id = project_id?;
    if project_id.starts_with('/') {
        return Some(project_id.to_string());
    }
    let mut matching = known_project_paths(deps.db).into_iter().filter(|p| deps.board_ids.project_id_for_path(p) == project_id);
    match (matching.next(), matching.next()) {
        (Some(only), None) => Some(only),
        // Legacy rows carry `projects.id`.
        _ => safe_get(deps.db, "SELECT path FROM projects WHERE id = ?", [project_id]).and_then(|r| filled(&r, "path").map(String::from)),
    }
}

fn base_name(path: &str) -> &str {
    path.split('/').rfind(|p| !p.is_empty()).unwrap_or(path)
}

fn project_of(target: &TabTarget) -> Option<&str> {
    target.project_path.as_deref().filter(|p| !p.is_empty())
}

fn absolute_file_path(target: &TabTarget) -> String {
    if target.key.starts_with('/') {
        return target.key.clone();
    }
    let base = target.project_path.as_deref().unwrap_or("").trim_end_matches('/');
    if base.is_empty() { target.key.clone() } else { format!("{base}/{}", target.key) }
}

// ── The disk as proof of existence (project, file, diff) ─────────────────────

/// Only an absolute, already normalized path may become a `stat`.
pub fn is_addressable_project_path(candidate: &str) -> bool {
    let p = js_text::trim(candidate);
    if p.is_empty() || js_text::len(p) > 4096 || !p.starts_with('/') || p.contains('\0') {
        return false;
    }
    let bare = if p.len() > 1 { p.trim_end_matches('/') } else { p };
    bare == "/" || bare.strip_prefix('/').is_some_and(|rest| rest.split('/').all(|s| !matches!(s, "" | "." | "..")))
}

/// Is it an existing directory?
pub fn project_dir_on_disk(candidate: &str) -> bool {
    if !is_addressable_project_path(candidate) {
        return false;
    }
    let cut = candidate.trim_end_matches('/');
    Path::new(if cut.is_empty() { "/" } else { cut }).is_dir()
}

/// The database first, then the disk.
fn project_subject_exists(db: &Connection, project_path: &str) -> bool {
    let sql = "SELECT path AS p FROM projects WHERE path = ? UNION ALL SELECT abs_path AS p FROM worktrees WHERE abs_path = ? LIMIT 1";
    safe_get(db, sql, [project_path, project_path]).is_some() || project_dir_on_disk(project_path)
}

// ── The entry ────────────────────────────────────────────────────────────────

/// `None` when the reference is not a permalink.
pub fn resolve_tab_ref(reference: &str, deps: &TabResolverDeps) -> Option<ResolvedTab> {
    Some(resolve_tab_target(&parse_tab_ref(deps.slugs, reference)?, deps))
}

pub fn resolve_tab_target(target: &TabTarget, deps: &TabResolverDeps) -> ResolvedTab {
    let index = build_project_key_index(deps.db);
    let fallback = describe_tab_target(target);
    match target.kind.as_str() {
        "chat" => resolve_chat(target, deps, &index, fallback),
        "terminal" => resolve_terminal(target, deps, &index, fallback),
        "browser" => resolve_browser(target, deps, &index, fallback),
        "project" => resolve_project(target, deps, &index),
        "file" | "diff" => resolve_file(target, deps, &index, fallback),
        "panel" => resolve_panel(target, deps, &index),
        "task" => resolve_task(target, deps, fallback),
        _ => tab(target, fallback.into(), "unknown", "app".into(), Map::new(), step("GET /api/tabs/resolve", json!({}))),
    }
}

fn tab(target: &TabTarget, title: Value, state: &'static str, surface: String, pointers: Map<String, Value>, next: TabNextStep) -> ResolvedTab {
    ResolvedTab { kind: target.kind.clone(), key: target.key.clone(), title, state, surface, pointers, next, conflict: None }
}

/// Archived beats all, then presence, then whether the subject answers.
fn resolve_state(archived: bool, presence: Option<&Presence>, subject_found: bool) -> &'static str {
    match presence {
        _ if archived => "archived",
        Some(presence) => presence.state(),
        None if subject_found => "closed",
        None => "unknown",
    }
}

fn surface_of(presence: Option<&Presence>) -> String {
    presence.map_or_else(|| "app".into(), |p| p.surface.clone())
}

fn pane_is(pane: &Value, key: &str, expected: &str) -> bool {
    pane[key].as_str() == Some(expected)
}

fn resolve_chat(target: &TabTarget, deps: &TabResolverDeps, index: &KeyIndex, fallback: String) -> ResolvedTab {
    let topic_id = target.key.as_str();
    let topic = load_topic(deps.db, topic_id);
    let chat_pane = format!("chat:{topic_id}");
    let presence = find_presence(
        deps.db,
        index,
        |p| pane_is(p, "id", topic_id) || pane_is(p, "id", &chat_pane) || (pane_is(p, "type", "chat") && pane_is(p, "topicId", topic_id)),
        Search { project_chat_topic_id: Some(topic_id), ..Default::default() },
    );
    let mut pointers = Map::new();
    pointers.insert("topicId".into(), topic_id.into());
    if let Some(topic) = &topic {
        pointers.insert("sessionKey".into(), cell(topic, "session_key"));
        if let Some(path) = filled(topic, "project_path") {
            pointers.insert("projectPath".into(), path.into());
        }
        if let Some(cwd) = topic_cwd(deps, topic) {
            pointers.insert("cwd".into(), cwd.into());
        }
    } else if let Some(path) = presence.as_ref().and_then(|p| p.project_path.as_deref()) {
        pointers.insert("projectPath".into(), path.into());
    }
    // The pane still says "New Chat" long after a rename.
    let title = topic.as_ref().map_or_else(|| fallback.into(), |t| cell(t, "name"));
    let state = resolve_state(topic.as_ref().is_some_and(archived), presence.as_ref(), topic.is_some());
    tab(target, title, state, surface_of(presence.as_ref()), pointers, step("read_chat_messages", json!({ "topic_id": topic_id })))
}

fn resolve_terminal(target: &TabTarget, deps: &TabResolverDeps, index: &KeyIndex, fallback: String) -> ResolvedTab {
    let session_id = target.key.as_str();
    let pane_id = format!("terminal:{session_id}");
    let presence = find_presence(
        deps.db,
        index,
        |p| pane_is(p, "id", &pane_id) || (pane_is(p, "type", "terminal") && pane_is(p, "terminalSessionId", session_id)),
        Search::default(),
    );
    // An expected miss: it takes title and cwd away, it does not close the tab.
    let row = safe_get(deps.db, "SELECT id, name, cwd, topic_id FROM terminal_sessions WHERE id = ?", [session_id]);
    let mut pointers = Map::new();
    if let Some(row) = &row {
        if let Some(cwd) = filled(row, "cwd") {
            pointers.insert("cwd".into(), cwd.into());
        }
        if let Some(topic_id) = filled(row, "topic_id") {
            pointers.insert("topicId".into(), topic_id.into());
            if let Some(topic) = load_topic(deps.db, topic_id) {
                pointers.insert("sessionKey".into(), cell(&topic, "session_key"));
            }
        }
    }
    if let Some(path) = presence.as_ref().and_then(|p| p.project_path.as_deref()).filter(|p| !p.is_empty()) {
        pointers.insert("projectPath".into(), path.into());
    }
    let title = row.as_ref().map_or_else(|| fallback.into(), |r| cell(r, "name"));
    let state = resolve_state(false, presence.as_ref(), row.is_some());
    let next = step("GET /api/terminal/sessions/:id/buffer", json!({ "id": session_id }));
    tab(target, title, state, surface_of(presence.as_ref()), pointers, next)
}

fn resolve_browser(target: &TabTarget, deps: &TabResolverDeps, index: &KeyIndex, fallback: String) -> ResolvedTab {
    let context_id = target.key.as_str();
    let pane_id = format!("browser:{context_id}");
    let presence = find_presence(
        deps.db,
        index,
        |p| pane_is(p, "id", &pane_id),
        Search {
            task_browser_context_id: Some(context_id),
            task_layout_pane_ids: &[&pane_id],
            project_hint: target.project_path.as_deref(),
            ..Default::default()
        },
    );
    let contexts = deps.list_browser_contexts.map(|list| list()).unwrap_or_default();
    let live_row = contexts.into_iter().find(|c| c.id == context_id);
    let delegated = deps.list_delegated_context_ids.is_some_and(|list| list().iter().any(|id| id == context_id));
    let live = live_row.is_some() || delegated;

    // A task's browser tabs have their own inventory, kept by the drawer.
    let presence_task = presence.as_ref().and_then(|p| p.task_id.as_deref()).filter(|t| !t.is_empty());
    let task_tab = presence_task.and_then(|_| presence.as_ref()?.pane.as_ref());

    let mut pointers = Map::new();
    pointers.insert("contextId".into(), context_id.into());
    let project = project_of(target).or_else(|| presence.as_ref().and_then(|p| p.project_path.as_deref()).filter(|p| !p.is_empty()));
    if let Some(path) = project {
        pointers.insert("projectPath".into(), path.into());
    }
    let task_id = target.task_id.as_deref().or_else(|| presence.as_ref().and_then(|p| p.task_id.as_deref())).filter(|t| !t.is_empty());
    if let Some(id) = task_id {
        pointers.insert("taskId".into(), id.into());
    }

    let trimmed = |s: Option<&str>| s.map(js_text::trim).filter(|s| !s.is_empty()).map(String::from);
    let title = trimmed(live_row.as_ref().and_then(|r| r.title.as_deref()))
        .or_else(|| trimmed(task_tab.and_then(|t| t["title"].as_str())))
        .or_else(|| trimmed(live_row.as_ref().and_then(|r| r.url.as_deref())))
        .unwrap_or(fallback);

    let state = match &presence {
        Some(presence) => presence.state(),
        None if live => "open",
        None => "unknown",
    };
    let surface = match (&presence, task_id, project_of(target)) {
        (Some(presence), _, _) => presence.surface.clone(),
        (None, Some(id), _) => format!("task:{id}"),
        (None, None, Some(path)) => format!("project:{path}"),
        _ => "app".into(),
    };
    let tool = if live { "browser_read_screen" } else { "browser_status" };
    tab(target, title.into(), state, surface, pointers, step(tool, json!({ "contextId": context_id })))
}

/// `encodeURIComponent`.
fn encode_uri_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn resolve_project(target: &TabTarget, deps: &TabResolverDeps, index: &KeyIndex) -> ResolvedTab {
    let path = target.key.as_str();
    // An old pane may carry the path unencoded.
    let encoded = format!("project:{}", encode_uri_component(path));
    let plain = format!("project:{path}");
    let presence = find_presence(
        deps.db,
        index,
        |p| pane_is(p, "id", &encoded) || pane_is(p, "id", &plain) || (pane_is(p, "type", "project") && pane_is(p, "projectPath", path)),
        Search { project_hint: Some(path), ..Default::default() },
    );
    let project = safe_get(deps.db, "SELECT name, archived FROM projects WHERE path = ?", [path]);
    let worktree = match &project {
        Some(_) => None,
        None => safe_get(deps.db, "SELECT name FROM worktrees WHERE abs_path = ?", [path]),
    };
    let found = project.is_some() || worktree.is_some() || project_dir_on_disk(path);
    let name = project.as_ref().or(worktree.as_ref()).map(|r| cell(r, "name")).filter(|n| !n.is_null());
    let title = name.unwrap_or_else(|| base_name(path).into());
    let state = resolve_state(project.as_ref().is_some_and(archived), presence.as_ref(), found);
    let pointers: Map<String, Value> = [("projectPath".to_string(), path.into()), ("cwd".to_string(), path.into())].into_iter().collect();
    tab(target, title, state, surface_of(presence.as_ref()), pointers, step("Bash", json!({ "cwd": path })))
}

fn resolve_file(target: &TabTarget, deps: &TabResolverDeps, index: &KeyIndex, fallback: String) -> ResolvedTab {
    let want_diff = target.kind == "diff";
    let absolute = absolute_file_path(target);
    let relative = match project_of(target) {
        Some(project) if target.key.starts_with('/') => {
            let start = js_text::len(project.trim_end_matches('/')) + 1;
            js_text::slice(&target.key, start, js_text::len(&target.key))
        }
        _ => target.key.clone(),
    };
    let diff_pane = format!("diff:{relative}");
    let presence = find_presence(
        deps.db,
        index,
        |p| {
            if !pane_is(p, "type", "file") || (p["diff"] == Value::Bool(true)) != want_diff {
                return false;
            }
            if want_diff && pane_is(p, "id", &diff_pane) {
                return true;
            }
            p["filePath"].as_str().is_some_and(|s| !s.is_empty() && (s == absolute || s == target.key || s == relative))
        },
        Search { project_hint: target.project_path.as_deref(), ..Default::default() },
    );
    let mut pointers = Map::new();
    pointers.insert("filePath".into(), absolute.clone().into());
    if let Some(project) = project_of(target) {
        pointers.insert("projectPath".into(), project.into());
        pointers.insert("cwd".into(), project.into());
    }
    // The subject of a file is the project that hosts it.
    let host_missing = project_of(target).is_some_and(|p| !project_subject_exists(deps.db, p));
    let name = base_name(&target.key);
    let title = if name.is_empty() { fallback } else { name.to_string() };
    let state = match &presence {
        Some(presence) => presence.state(),
        None if host_missing => "unknown",
        None => "closed",
    };
    let surface = match (&presence, project_of(target)) {
        (Some(presence), _) => presence.surface.clone(),
        (None, Some(project)) => format!("project:{project}"),
        _ => "app".into(),
    };
    tab(target, title.into(), state, surface, pointers, step("Read", json!({ "file_path": absolute })))
}

fn resolve_panel(target: &TabTarget, deps: &TabResolverDeps, index: &KeyIndex) -> ResolvedTab {
    let panel = target.key.as_str();
    let pane_id = format!("__{panel}__");
    let presence = find_presence(deps.db, index, |p| pane_is(p, "id", &pane_id), Search::default());
    let (title, tool) = match panel {
        "board" => ("Board", "list_tasks"),
        "agents" => ("Agents", "list_agents"),
        "dashboard" => ("Statistics", "GET /api/dashboard/kpis"),
        "activity" => ("Activity", "GET /api/activity/recent"),
        "cron" => ("Cron", "GET /api/cron/jobs"),
        other => (other, "list_tasks"),
    };
    // A singleton of the app: open or not.
    let state = presence.as_ref().map_or("closed", Presence::state);
    tab(target, title.into(), state, surface_of(presence.as_ref()), Map::new(), step(tool, json!({})))
}

fn resolve_task(target: &TabTarget, deps: &TabResolverDeps, fallback: String) -> ResolvedTab {
    let read = |id: &str| safe_get(deps.db, "SELECT id, text, archived, project_id, assigned_topic_id FROM tasks WHERE id = ?", [id]);
    let mut task_id = target.key.clone();
    let mut task = read(&task_id);
    if task.is_none() {
        // Missing tables resolve as unknown.
        match deps.task_ids.resolve_task_id_ref(deps.db, &task_id) {
            Ok(TaskIdRef::Conflict(conflict)) => {
                let next = step("get_task", json!({ "task_id": target.key }));
                let mut out = tab(target, fallback.into(), "unknown", "app".into(), Map::new(), next);
                out.conflict = Some(conflict);
                return out;
            }
            Ok(TaskIdRef::Id(found)) if found != task_id => {
                task_id = found;
                task = read(&task_id);
            }
            _ => {}
        }
    }
    // A task opens in the board's drawer: its presence is its workspace.
    let workspace = format!("{TASK_LAYOUT_PREFIX}{task_id}");
    let has_workspace = safe_get(deps.db, "SELECT key FROM ui_state WHERE key = ?", [&workspace]).is_some();

    let mut pointers = Map::new();
    pointers.insert("taskId".into(), task_id.clone().into());
    if let Some(path) = task_project_path(deps, task.as_ref().and_then(|t| filled(t, "project_id"))) {
        pointers.insert("projectPath".into(), path.clone().into());
        pointers.insert("cwd".into(), path.into());
    }
    // A dispatched task works in its topic's worktree.
    if let Some(topic) = task.as_ref().and_then(|t| filled(t, "assigned_topic_id")).and_then(|id| load_topic(deps.db, id)) {
        pointers.insert("topicId".into(), cell(&topic, "id"));
        pointers.insert("sessionKey".into(), cell(&topic, "session_key"));
        if let Some(cwd) = topic_cwd(deps, &topic) {
            pointers.insert("cwd".into(), cwd.into());
        }
    }
    let state = match &task {
        None => "unknown",
        Some(task) if archived(task) => "archived",
        Some(_) if has_workspace => "open",
        Some(_) => "closed",
    };
    let title = task.as_ref().map_or_else(|| fallback.into(), |t| cell(t, "text"));
    let next = step("get_task", json!({ "task_id": task_id }));
    let mut out = tab(target, title, state, format!("task:{task_id}"), pointers, next);
    out.key = task_id;
    out
}
