//! Project names (`services/project-display-name.ts`), the family backfill
//! (`services/project-family-backfill.ts`) and the known project directories
//! (`services/known-project-dirs.ts`).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use icu_collator::{options::CollatorOptions, Collator, CollatorBorrowed};
use regex::Regex;
use serde_json::{json, Value};
use topics_server_core::{paths, rusqlite::Connection};

use super::js;
use super::plan::{rows, Row};
use super::ports::{ProjectDirSources, ProjectFamily, ProjectIds};

/// `String.localeCompare` with the default locale: the root collation of ICU.
pub fn locale_compare(a: &str, b: &str) -> std::cmp::Ordering {
    static COLLATOR: LazyLock<Option<CollatorBorrowed<'static>>> =
        LazyLock::new(|| Collator::try_new(Default::default(), CollatorOptions::default()).ok());
    match COLLATOR.as_ref() {
        Some(c) => c.compare(a, b),
        None => a.cmp(b),
    }
}

fn trim_path(p: &str) -> &str {
    p.trim_end_matches('/')
}

/// `path.basename` of a POSIX path without trailing slashes.
fn basename(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

/// The registered name if non-blank, else the folder name.
pub fn project_display_name(path: Option<&str>, registered: Option<&str>) -> Option<String> {
    let registered = registered.map(js::trim).unwrap_or("");
    if !registered.is_empty() {
        return Some(registered.to_string());
    }
    let path = path.filter(|p| !p.is_empty())?;
    Some(basename(trim_path(path)).to_string()).filter(|b| !b.is_empty())
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProjectNameEntry {
    pub project_id: String,
    pub name: String,
    pub path: Option<String>,
}

impl ProjectNameEntry {
    pub fn json(&self) -> Value {
        json!({ "projectId": self.project_id, "name": self.name, "path": self.path })
    }
}

/// Keyed by board id and by registered row id; `order` is the order of insertion.
#[derive(Default)]
pub struct ProjectNames {
    pub order: Vec<String>,
    map: HashMap<String, ProjectNameEntry>,
}

impl ProjectNames {
    pub fn get(&self, id: &str) -> Option<&ProjectNameEntry> {
        self.map.get(id)
    }
    fn insert(&mut self, key: String, entry: ProjectNameEntry) {
        if self.map.insert(key.clone(), entry).is_none() {
            self.order.push(key);
        }
    }
}

/// Every registered project; an absent table is an empty list.
pub fn load_registered_projects(db: &Connection) -> Vec<Row> {
    rows(db, "SELECT id, name, path, archived FROM projects", [])
        .or_else(|_| rows(db, "SELECT id, name, path FROM projects", []))
        .unwrap_or_default()
}

pub fn build_project_names(registered: &[Row], known_dirs: &[Value], ids: &dyn ProjectIds) -> ProjectNames {
    struct Entry {
        board: String,
        row: Option<String>,
        base: String,
        path: Option<String>,
        archived: bool,
    }
    let mut entries: Vec<Entry> = Vec::new();
    let mut taken = HashSet::new();
    for row in registered {
        let id = row.get("id").map(js::string).unwrap_or_default();
        let path = row.get("path").and_then(Value::as_str).filter(|p| !p.is_empty()).map(|p| trim_path(p).to_string());
        let board = match path.as_deref().filter(|p| !p.is_empty()) {
            Some(p) => ids.project_id_for_path(p),
            None => id.clone(),
        };
        let base = project_display_name(path.as_deref(), row.get("name").and_then(Value::as_str)).unwrap_or_else(|| board.clone());
        if taken.insert(board.clone()) {
            let archived = row.get("archived").is_some_and(js::truthy);
            entries.push(Entry { board, row: Some(id), base, path, archived });
        }
    }
    for raw in known_dirs.iter().filter_map(Value::as_str).filter(|d| d.starts_with('/')) {
        let path = trim_path(raw);
        let board = if path.is_empty() { String::new() } else { ids.project_id_for_path(path) };
        if board.is_empty() || !taken.insert(board.clone()) {
            continue;
        }
        let base = project_display_name(Some(path), None).unwrap_or_else(|| board.clone());
        entries.push(Entry { board, row: None, base, path: Some(path.to_string()), archived: false });
    }
    let mut shared: HashMap<&str, u32> = HashMap::new();
    for e in entries.iter().filter(|e| !e.archived) {
        *shared.entry(&e.base).or_default() += 1;
    }
    let mut out = ProjectNames::default();
    for e in &entries {
        let name = if shared.get(e.base.as_str()).copied().unwrap_or(0) > 1 {
            format!("{} ({})", e.base, e.board)
        } else {
            e.base.clone()
        };
        let entry = ProjectNameEntry { project_id: e.board.clone(), name, path: e.path.clone() };
        out.insert(e.board.clone(), entry.clone());
        if let Some(row) = e.row.as_ref().filter(|r| !r.is_empty()) {
            out.insert(row.clone(), entry);
        }
    }
    out
}

/// The picker's projects sorted by name, and the registered ones it does not offer.
pub fn list_picker_projects(registered: &[Row], dirs: &[Value], ids: &dyn ProjectIds) -> Value {
    let paths_in: Vec<Value> = dirs.iter().filter(|d| d.is_string()).cloned().collect();
    let names = build_project_names(registered, &paths_in, ids);
    let mut seen = HashSet::new();
    let mut projects: Vec<(String, String, String)> = Vec::new();
    for raw in paths_in.iter().filter_map(Value::as_str).filter(|d| d.starts_with('/')) {
        let path = trim_path(raw);
        if path.is_empty() || !seen.insert(path) {
            continue;
        }
        let id = ids.project_id_for_path(path);
        let name = names.get(&id).map(|e| e.name.clone()).unwrap_or_else(|| basename(path).to_string());
        projects.push((id, name, path.to_string()));
    }
    projects.sort_by(|a, b| locale_compare(&a.1, &b.1));
    let mut listed: HashSet<String> = projects.iter().map(|p| p.0.clone()).collect();
    let mut label_only = Vec::new();
    for entry in names.order.iter().filter_map(|k| names.get(k)) {
        if listed.insert(entry.project_id.clone()) {
            label_only.push(json!({ "projectId": entry.project_id, "name": entry.name, "path": entry.path.clone().unwrap_or_default() }));
        }
    }
    let projects: Vec<Value> = projects.into_iter().map(|(id, name, path)| json!({ "projectId": id, "name": name, "path": path })).collect();
    json!({ "projects": projects, "labelOnly": label_only })
}

// ---- services/project-family-backfill.ts ----

/// Gives a parent to the projects that are really worktrees. The `projects`
/// table keeps its one writer: the change goes through `ProjectFamily`.
pub fn backfill_project_parents(store: &mut impl ProjectFamily, apply: bool, now_ms: i64) -> Value {
    let mut assigned = Vec::new();
    let mut unresolved = Vec::new();
    let mut family = store.family_rows();
    // No family columns yet: nothing to write.
    if let Some(slugs) = store.slugs_if_family_columns() {
        let s = |r: &Value, k: &str| r.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
        // A top-level row marked 'separa' was taken out of its family by a person.
        let decided: HashSet<String> = family.iter().filter(|r| r["parentId"].is_null() && r["mergeMode"] == "separa").map(|r| s(r, "id")).collect();
        let rows: Vec<Value> = family
            .iter()
            .filter(|r| !r.get("archived").is_some_and(js::truthy))
            .map(|r| {
                let id = s(r, "id");
                let slug = slugs.get(&id).cloned().unwrap_or_else(|| id.clone());
                json!({ "id": r["id"], "path": r["path"], "slug": slug, "parentId": r["parentId"] })
            })
            .collect();
        for orphan in store.projects_inside_worktrees(&rows) {
            let (id, slug, path) = (s(&orphan, "id"), s(&orphan, "slug"), s(&orphan, "path"));
            if decided.contains(&id) {
                continue;
            }
            let others: Vec<Value> = rows.iter().filter(|r| s(r, "id") != id).cloned().collect();
            let parent = store
                .canonical_project_for(&path, &others)
                .map(|p| (s(&p, "id"), s(&p, "slug")))
                .filter(|(p, _)| !store.refuses_parent(&family, &id, p));
            let Some((parent_id, parent_slug)) = parent else {
                unresolved.push(json!({ "id": id, "slug": slug, "path": path }));
                continue;
            };
            if apply {
                store.set_parent(&id, &parent_id, &topics_server_core::js::iso_time(now_ms));
            }
            // Later rows see this assignment.
            if let Some(row) = family.iter_mut().find(|r| s(r, "id") == id) {
                row["parentId"] = parent_id.clone().into();
            }
            assigned.push(json!({ "id": id, "slug": slug, "path": path, "parentId": parent_id, "parentSlug": parent_slug }));
        }
    }
    json!({ "assigned": assigned, "unresolved": unresolved })
}

// ---- services/known-project-dirs.ts ----

static PROJECT_TOKEN: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"project:((?:%2[Ff]|/|[A-Za-z](?::|%3[Aa])(?:\\\\|[\\/]|%5[Cc]))(?:\\\\|[^"\\])*)"#).ok()
});

/// Every project path a `ui_state` value carries, in both encodings.
pub fn project_path_tokens_in(value: &Value) -> Vec<String> {
    let Some(text) = value.as_str().filter(|v| v.contains("project:")) else { return Vec::new() };
    let Some(re) = PROJECT_TOKEN.as_ref() else { return Vec::new() };
    re.captures_iter(text)
        .filter_map(|c| c.get(1))
        .map(|m| {
            let p = m.as_str().replace("\\\\", "\\");
            js::decode_uri_component(&p).unwrap_or(p)
        })
        .collect()
}

/// The known directories, realpath'd, in the order found. `inputs` receives
/// every path as the sources gave it.
pub fn known_project_dirs(sources: &dyn ProjectDirSources, inputs: &mut Vec<String>) -> Vec<PathBuf> {
    let home = sources.home_dir();
    let home = if home.is_empty() {
        home
    } else {
        paths::real(Path::new(&home)).map(|p| paths::text(&p).to_string()).unwrap_or(home)
    };
    let mut out: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut kept: HashSet<PathBuf> = HashSet::new();
    let mut add = |path: &str| {
        if path.is_empty() || !seen.insert(path.to_string()) {
            return;
        }
        inputs.push(path.to_string());
        // Judged when it was written, `..` leads elsewhere once a folder or a link appears before it.
        if Path::new(path).components().any(|part| part == std::path::Component::ParentDir) {
            return;
        }
        let Ok(real) = paths::real(Path::new(path)) else { return };
        // A root at HOME or above it is not a project boundary.
        if sources.is_broad_cwd(&paths::text(&real), &home) {
            return;
        }
        if kept.insert(real.clone()) {
            out.push(real);
        }
    };
    for values in [sources.project_store_paths(), sources.topic_project_paths(), sources.worktree_paths(), sources.terminal_cwds()] {
        for v in values.unwrap_or_default() {
            v.as_str().map(&mut add);
        }
    }
    for v in sources.ui_state_values().unwrap_or_default() {
        for p in project_path_tokens_in(&v) {
            add(&p);
        }
    }
    for p in sources.workspace_projects().unwrap_or_default() {
        add(&p);
    }
    out
}

/// Every distinct non-empty `topics.project_path`, archived included.
pub fn topic_project_paths_of(db: &Connection) -> rusqlite::Result<Vec<String>> {
    Ok(rows(db, "SELECT DISTINCT project_path AS p FROM topics WHERE project_path IS NOT NULL AND project_path != ''", [])?
        .iter()
        .map(|r| r.get("p").map(js::string).unwrap_or_default())
        .collect())
}

/// Is `real` one of the known directories or under one of them?
pub fn is_inside_known_project(real: &Path, allowed: &[PathBuf]) -> bool {
    allowed.iter().any(|base| paths::is_inside(real, base))
}

use topics_server_core::rusqlite;
