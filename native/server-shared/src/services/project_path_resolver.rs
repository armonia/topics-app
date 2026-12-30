//! `server/services/project-path-resolver.ts`: from a board id (a hash of the
//! path) back to a folder, and which project a folder belongs to.

use std::collections::HashMap;
use std::path::{Path, MAIN_SEPARATOR as SEP};

use topics_server_core::paths;
use topics_server_core::rusqlite::Connection;

use crate::ports::{js_text, BoardIds};
use crate::services::project_store;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCandidate {
    pub path: String,
    /// The store id when the project is registered.
    pub project_store_id: Option<String>,
}

fn resolve(path: &str) -> String {
    paths::text(&paths::resolve(path))
}

fn join(base: &str, name: &str) -> String {
    paths::text(&paths::join(Path::new(base), name))
}

fn inside(candidate: &str, dir: &str) -> bool {
    paths::is_inside(Path::new(candidate), Path::new(dir))
}

/// `path.dirname`.
fn dirname(path: &str) -> String {
    let trimmed = path.trim_end_matches(SEP);
    match trimmed.rfind(SEP) {
        Some(at) => {
            let head = trimmed[..at].trim_end_matches(SEP);
            if head.is_empty() || head.ends_with(':') { format!("{head}{SEP}") } else { head.to_string() }
        }
        None if path.starts_with(SEP) => SEP.to_string(),
        None => ".".to_string(),
    }
}

/// `realpathSync`.
fn real(path: &str) -> Option<String> {
    // Bun answers the working folder for `realpathSync("")`, where Node throws.
    let path = if path.is_empty() { "." } else { path };
    paths::real(Path::new(path)).ok().map(|p| paths::text(&p))
}

fn real_or_self(path: &str) -> String {
    real(path).unwrap_or_else(|| path.to_string())
}

/// The other addresses of a project: symlinks to it in the two folders above,
/// never higher than the home. Listings are memoised while the finder lives.
pub struct AliasPathFinder {
    home: String,
    listings: HashMap<String, Vec<(String, String)>>,
}

impl AliasPathFinder {
    pub fn new(home: &str) -> Self {
        Self { home: home.to_string(), listings: HashMap::new() }
    }

    fn links_in(&mut self, dir: &str) -> &[(String, String)] {
        self.listings.entry(dir.to_string()).or_insert_with(|| {
            let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
            entries
                .flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_symlink()))
                .filter_map(|e| {
                    let link = join(dir, &e.file_name().to_string_lossy());
                    let target = real(&link)?;
                    Some((link, target))
                })
                .collect()
        })
    }

    pub fn alias_paths_of(&mut self, path: &str) -> Vec<String> {
        let Some(target) = real(path) else { return Vec::new() };
        let mut out: Vec<String> = Vec::new();
        if target != path {
            out.push(target.clone());
        }
        let home = self.home.clone();
        let mut dir = dirname(&target);
        for _ in 0..2 {
            if dir == home || dir == dirname(&dir) || !inside(&dir, &home) {
                break;
            }
            for (link, to) in self.links_in(&dir) {
                if *to == target && !out.contains(link) {
                    out.push(link.clone());
                }
            }
            dir = dirname(&dir);
        }
        out
    }
}

/// The candidate whose path, or an alias of it, hashes to `project_id`.
pub fn resolve_project_path(
    ids: &dyn BoardIds,
    project_id: &str,
    candidates: &[ProjectCandidate],
    mut alias_paths_of: impl FnMut(&str) -> Vec<String>,
) -> Option<ProjectCandidate> {
    candidates
        .iter()
        .find(|c| ids.project_id_for_path(&c.path) == project_id)
        .or_else(|| candidates.iter().find(|c| alias_paths_of(&c.path).iter().any(|a| ids.project_id_for_path(a) == project_id)))
        .cloned()
}

// ── Canonical project of a folder ────────────────────────────────────────────

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalProjectRow {
    pub id: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckoutFacts {
    pub common_dir: String,
    pub top_level: String,
}

/// A probe the host answers.
pub type Probe<'a, T> = &'a dyn Fn(&str) -> Option<T>;

/// What the lookup may ask; every one has Bun's default.
#[derive(Default)]
pub struct CanonicalProjectDeps<'a> {
    pub git_facts: Option<Probe<'a, GitCheckoutFacts>>,
    /// The project that owns a registered worktree at this path.
    pub worktree_owner: Option<Probe<'a, String>>,
    pub worktree_root: Option<&'a str>,
}

fn read_text(path: &str) -> Option<String> {
    std::fs::read(path).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// The git dir a `.git` file points at: `/^gitdir:\s*(.+?)\s*$/m`.
fn git_dir_of_file(file: &str) -> Option<String> {
    let text = read_text(file)?;
    let mut start = 0;
    loop {
        if let Some(rest) = text[start..].strip_prefix("gitdir:") {
            let value = rest.trim_start_matches(js_text::is_space);
            let line = value.split(js_text::is_terminator).next().unwrap_or("").trim_end_matches(js_text::is_space);
            if !line.is_empty() {
                return Some(paths::text(&paths::resolve(Path::new(&dirname(file)).join(line))));
            }
        }
        let (at, c) = text[start..].char_indices().find(|(_, c)| js_text::is_terminator(*c))?;
        start += at + c.len_utf8();
    }
}

/// Common dir and top level of a folder, read off the `.git` entries: no
/// process is spawned.
pub fn read_git_checkout_facts(dir: &str) -> Option<GitCheckoutFacts> {
    let mut top = resolve(dir);
    loop {
        let dot_git = join(&top, ".git");
        if let Ok(found) = std::fs::metadata(&dot_git) {
            let git_dir = if found.is_dir() { dot_git } else { git_dir_of_file(&dot_git)? };
            let common = match read_text(&join(&git_dir, "commondir")) {
                Some(text) => paths::text(&paths::resolve(Path::new(&git_dir).join(js_text::trim(&text)))),
                None => git_dir,
            };
            return Some(GitCheckoutFacts { common_dir: real(&common)?, top_level: real(&top)? });
        }
        if dirname(&top) == top {
            return None;
        }
        top = dirname(&top);
    }
}

fn main_checkout_of(common_dir: &str) -> String {
    if common_dir.ends_with(&format!("{SEP}.git")) { dirname(common_dir) } else { common_dir.to_string() }
}

fn claude_worktrees() -> String {
    format!("{SEP}.claude{SEP}worktrees{SEP}")
}

/// The project a vanished folder was a worktree of, read off the path alone.
pub fn vanished_worktree_parent<'a>(path: &str, projects: &'a [CanonicalProjectRow], worktree_root: Option<&str>) -> Option<&'a CanonicalProjectRow> {
    if let Some(root) = worktree_root.filter(|r| !r.is_empty() && inside(path, r)) {
        let below = paths::below(Path::new(path), Path::new(root)).map(|p| paths::text(&p)).unwrap_or_default();
        let slug = below.split(SEP).next().unwrap_or("");
        let hit = (!slug.is_empty()).then(|| projects.iter().find(|p| p.slug.as_deref() == Some(slug))).flatten();
        if hit.is_some() {
            return hit;
        }
    }
    let at = path.find(&claude_worktrees()).filter(|at| *at > 0)?;
    let repo = &path[..at];
    projects.iter().find(|p| p.path == repo || real_or_self(&p.path) == real_or_self(repo))
}

fn facts_of(deps: &CanonicalProjectDeps, real: &str) -> Option<GitCheckoutFacts> {
    match deps.git_facts {
        Some(probe) => probe(real),
        None => read_git_checkout_facts(real),
    }
}

/// The project a folder canonically belongs to.
pub fn canonical_project_for<'a>(path: &str, projects: &'a [CanonicalProjectRow], deps: &CanonicalProjectDeps) -> Option<&'a CanonicalProjectRow> {
    if path.is_empty() || !Path::new(path).has_root() {
        return None;
    }
    let Some(real_path) = real(path) else {
        // Gone: the registry and the path layout answer.
        let owner = deps.worktree_owner.and_then(|owner| owner(path)).filter(|o| !o.is_empty());
        let by_row = owner.and_then(|o| projects.iter().find(|p| p.id == o));
        return by_row.or_else(|| vanished_worktree_parent(path, projects, deps.worktree_root));
    };
    let facts = facts_of(deps, &real_path).filter(|f| f.top_level == real_path)?;
    let main = main_checkout_of(&facts.common_dir);
    projects.iter().find(|p| real_or_self(&p.path) == main)
}

/// Projects without a parent whose own path is a worktree.
pub fn projects_inside_worktrees<'a>(projects: &'a [CanonicalProjectRow], deps: &CanonicalProjectDeps) -> Vec<&'a CanonicalProjectRow> {
    projects
        .iter()
        .filter(|p| p.parent_id.as_deref().is_none_or(str::is_empty))
        .filter(|p| match real(&p.path) {
            None => {
                let in_root = deps.worktree_root.filter(|r| !r.is_empty()).is_some_and(|root| inside(&p.path, root) && p.path != resolve(root));
                in_root || p.path.contains(&claude_worktrees())
            }
            Some(real_path) => facts_of(deps, &real_path).is_some_and(|f| f.top_level == real_path && main_checkout_of(&f.common_dir) != real_path),
        })
        .collect()
}

// ── Which folders are projects ───────────────────────────────────────────────

pub const SKIP_DIRS: [&str; 4] = ["node_modules", "memory", "backups", "test-results"];
pub const PROJECT_MARKERS: [&str; 15] = [
    ".git", "package.json", "CLAUDE.md", "Cargo.toml", "go.mod", "pyproject.toml", "Makefile", "README.md", "tsconfig.json",
    "requirements.txt", "Dockerfile", "index.html", "server.ts", "server.py", "server.js",
];
const NON_PROJECT_DOTDIRS: [&str; 11] = [".config", ".cache", ".local", ".npm", ".bun", ".cargo", ".rustup", ".ssh", ".vscode", ".cursor", ".git"];

/// `NON_PROJECT_DOTDIR` and `CLAUDE_HOME_NON_PROJECT`, on `/` as written.
fn is_tooling_folder(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    parts.iter().enumerate().skip(1).any(|(i, part)| {
        NON_PROJECT_DOTDIRS.contains(part)
            || matches!(*part, ".Trash" | ".topics")
            || (*part == ".claude" && parts.get(i + 1).is_none_or(|next| ["worktrees", "projects", "plugins", "skills", "agents"].contains(next)))
    })
}

fn exists_on_disk(path: &str) -> bool {
    Path::new(path).exists()
}

/// Which candidates are offered as selectable boards. `exists` defaults to the disk.
pub fn is_selectable_project_dir(path: &str, workspace_dir: &str, home_dir: &str, exists: Option<&dyn Fn(&str) -> bool>) -> bool {
    if !Path::new(path).has_root() {
        return false;
    }
    let p = resolve(path);
    if p == resolve(&join(workspace_dir, "generale")) || inside(&p, &join(workspace_dir, "tasks")) || p == resolve(home_dir) || is_tooling_folder(&p) {
        return false;
    }
    let exists = |p: &str| exists.map_or_else(|| exists_on_disk(p), |probe| probe(p));
    if !exists(&p) {
        return false;
    }
    let workspace = resolve(workspace_dir);
    // Inside the workspace a folder must carry a marker.
    !(p != workspace && inside(&p, &workspace) && !PROJECT_MARKERS.iter().any(|m| exists(&join(&p, m))))
}

/// The direct children of the workspace that carry a project marker.
pub fn scan_workspace_projects(workspace_dir: &str) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(workspace_dir) else { return Vec::new() };
    let mut out = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else { return Vec::new() };
        let name = entry.file_name().to_string_lossy().into_owned();
        if !entry.file_type().is_ok_and(|t| t.is_dir()) || name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) {
            continue;
        }
        let dir = join(workspace_dir, &name);
        if PROJECT_MARKERS.iter().any(|m| exists_on_disk(&join(&dir, m))) {
            out.push(dir);
        }
    }
    out
}

/// Registered rows first, then the workspace, then the folders the host knows.
/// `registered` is `(path, store id)` of the live projects.
pub fn build_project_candidates(registered: &[(String, String)], workspace_dir: &str, extra_paths: &[String]) -> Vec<ProjectCandidate> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for (path, id) in registered {
        if seen.insert(path.clone()) {
            out.push(ProjectCandidate { path: path.clone(), project_store_id: Some(id.clone()) });
        }
    }
    let extras = extra_paths.iter().filter(|p| !p.is_empty() && Path::new(p.as_str()).has_root()).map(|p| resolve(p));
    for path in scan_workspace_projects(workspace_dir).into_iter().chain(extras) {
        if seen.insert(path.clone()) {
            out.push(ProjectCandidate { path, project_store_id: None });
        }
    }
    out
}

// ── Where a new project is born ──────────────────────────────────────────────

const TEMPORARY_ROOTS: [&str; 6] = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", "/var/folders", "/private/var/folders"];

/// `os.tmpdir()`.
fn tmpdir() -> String {
    let dir = paths::text(&std::env::temp_dir());
    let cut = dir.trim_end_matches(SEP);
    if cut.is_empty() { dir } else { cut.to_string() }
}

fn is_temporary_path(path: &str) -> bool {
    TEMPORARY_ROOTS.iter().any(|root| inside(path, root)) || inside(path, &tmpdir())
}

fn has_hidden_segment(path: &str) -> bool {
    path.split(SEP).any(|segment| js_text::len(segment) > 1 && segment.starts_with('.'))
}

/// The folder most known projects share, else the workspace.
pub fn new_project_parent_dir(dirs: &[String], workspace_dir: &str, home_dir: &str, exists: Option<&dyn Fn(&str) -> bool>) -> String {
    let workspace = resolve(workspace_dir);
    let home = resolve(home_dir);
    // An app whose data lives in a scratch dir has nowhere else to go.
    let sandboxed = is_temporary_path(&workspace);
    let mut counts: Vec<(String, usize)> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for raw in dirs.iter().filter(|r| Path::new(r.as_str()).has_root()) {
        let path = resolve(raw);
        if !seen.insert(path.clone()) || inside(&path, &workspace) {
            continue;
        }
        let parent = dirname(&path);
        if dirname(&parent) == parent || parent == home || has_hidden_segment(&parent) || (!sandboxed && is_temporary_path(&parent)) {
            continue;
        }
        match counts.iter_mut().find(|(p, _)| *p == parent) {
            Some((_, n)) => *n += 1,
            None => counts.push((parent, 1)),
        }
    }
    let mut best: Option<&str> = None;
    let mut best_count = 1; // at least two make a habit
    for (parent, n) in &counts {
        if *n < best_count || !exists.map_or_else(|| exists_on_disk(parent), |probe| probe(parent)) {
            continue;
        }
        let shorter = |b: &str| {
            let (p, b_len) = (js_text::len(parent), js_text::len(b));
            p < b_len || (p == b_len && js_text::cmp(parent, b).is_lt())
        };
        if *n > best_count {
            best_count = *n;
            best = Some(parent);
        } else if best.is_some_and(shorter) {
            best = Some(parent);
        }
    }
    best.map_or(workspace.clone(), String::from)
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Scaffolded {
    pub dir: String,
    /// A folder of that name was already there: nothing was touched.
    pub exists: bool,
}

/// Node's words for a failed file operation.
fn fs_error(error: &std::io::Error, call: &str, path: &str) -> String {
    use std::io::ErrorKind;
    let code = match error.kind() {
        ErrorKind::PermissionDenied => "EACCES: permission denied",
        ErrorKind::NotADirectory => "ENOTDIR: not a directory",
        ErrorKind::AlreadyExists => "EEXIST: file already exists",
        ErrorKind::NotFound => "ENOENT: no such file or directory",
        _ => return error.to_string(),
    };
    format!("{code}, {call} '{path}'")
}

/// Creates the folder of a new project and registers it in the store, when one
/// is given. Disk errors propagate.
pub fn scaffold_new_project(
    ids: &dyn BoardIds,
    store: Option<&Connection>,
    safe_name: &str,
    workspace_dir: &str,
    home_dir: &str,
    known_dirs: &[String],
) -> Result<Scaffolded, String> {
    let dir = join(&new_project_parent_dir(known_dirs, workspace_dir, home_dir, None), safe_name);
    if exists_on_disk(&dir) {
        return Ok(Scaffolded { dir, exists: true });
    }
    std::fs::create_dir_all(&dir).map_err(|e| fs_error(&e, "mkdir", &dir))?;
    let readme = join(&dir, "CLAUDE.md");
    std::fs::write(&readme, format!("# {safe_name}\n")).map_err(|e| fs_error(&e, "open", &readme))?;
    let Some(db) = store else { return Ok(Scaffolded { dir, exists: false }) };
    if project_store::get_by_path(db, &dir).map_err(|e| e.to_string())?.is_none() {
        // A taken slug gets a derived one rather than an invisible folder.
        let base = project_store::slugify(safe_name);
        let hash = ids.project_id_for_path(&dir);
        let derived = format!("{base}-{}", hash.rsplit('-').next().unwrap_or(""));
        for slug in [base, derived] {
            let input = project_store::NewProject { name: Some(safe_name.into()), slug, path: Some(dir.clone()), ..Default::default() };
            if project_store::create_keeping_policies(db, &input).is_ok() {
                break;
            }
        }
    }
    Ok(Scaffolded { dir, exists: false })
}
