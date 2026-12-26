//! `server/services/worktree-root-gc.ts`: the disk joined with the rows and with
//! what git lists, one class per folder. A folder that Topics did not make, or
//! that nobody can prove it made, is only listed.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use topics_server_files::paths;

use super::decide::{Mode, MIN_REMOVAL_AGE_MS};
use super::disk::{canonical_text, inside, ms, names_in, surely_absent, DAY_MS};
use super::ledger::{folder_owned, quarantine_folder, QuarantinedFolder};
use crate::api::git;
use crate::lifecycle::{canonical_path, list_repo_worktrees, read_owner_marker, unlock_owned, worktree_admin_dir, ListedWorktree};
use crate::ports::KnownProject;

const ARCHIVE_REF_PREFIX: &str = "refs/topics/archive/";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RootEntry {
    pub abs_path: String,
    pub slug: String,
    pub name: String,
    pub has_dot_git: bool,
    /// `.git` is a folder: a repository of its own.
    pub standalone_repo: bool,
    pub registration_lost: bool,
    pub is_symlink: bool,
    pub age_ms: f64,
    pub owned: bool,
}

#[derive(Debug, Clone, Default)]
pub struct RootScan {
    pub entries: Vec<RootEntry>,
    /// `{root}/{slug}` folders that are checkouts or projects: never descended into.
    pub checkouts: Vec<String>,
    pub ms: f64,
}

/// `(has .git, repository of its own, registration lost)`; a doubt is presence.
fn dot_git_of(path: &Path) -> (bool, bool, bool) {
    let dot_git = path.join(".git");
    match fs::symlink_metadata(&dot_git) {
        Err(_) => (!surely_absent(&dot_git), false, false),
        Ok(meta) if meta.is_dir() => (true, true, false),
        Ok(meta) => (true, false, meta.is_file() && worktree_admin_dir(path).is_some_and(|admin| surely_absent(&admin))),
    }
}

fn read_entry(root: &Path, slug: &str, name: &str, now_ms: i64) -> Option<RootEntry> {
    let path = root.join(slug).join(name);
    let meta = fs::symlink_metadata(&path).ok()?;
    let is_symlink = meta.file_type().is_symlink();
    if !is_symlink && !meta.is_dir() {
        return None;
    }
    let (has_dot_git, standalone_repo, registration_lost) = if is_symlink { (false, false, false) } else { dot_git_of(&path) };
    let changed = ms(meta.modified().ok()?);
    let born = meta.created().map(ms).ok().filter(|b| *b > 0.0).map_or(changed, |b| b.min(changed));
    let owned = folder_owned(root, &path) || (has_dot_git && !standalone_repo && read_owner_marker(&path).is_some());
    Some(RootEntry {
        abs_path: paths::text(&path),
        slug: slug.to_owned(),
        name: name.to_owned(),
        has_dot_git,
        standalone_repo,
        registration_lost,
        is_symlink,
        age_ms: (now_ms as f64 - born).max(0.0),
        owned,
    })
}

/// `project_paths` are canonical.
pub fn scan_worktree_root(root: &Path, now_ms: i64, project_paths: &HashSet<String>) -> RootScan {
    let started = Instant::now();
    let mut scan = RootScan::default();
    for slug in names_in(root).unwrap_or_default() {
        if slug.starts_with(['_', '.']) {
            continue;
        }
        let dir = root.join(&slug);
        if !fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir()) {
            continue;
        }
        // Its subfolders are its `src/` and `docs/`, never worktrees.
        if !surely_absent(&dir.join(".git")) || project_paths.contains(&paths::text(&canonical_path(&dir))) {
            scan.checkouts.push(paths::text(&dir));
            continue;
        }
        let names = names_in(&dir).unwrap_or_default();
        let visible = names.iter().filter(|n| !n.starts_with('.'));
        scan.entries.extend(visible.filter_map(|name| read_entry(root, &slug, name, now_ms)));
    }
    scan.ms = started.elapsed().as_secs_f64() * 1000.0;
    scan
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RootClass {
    Tracked,
    Orphan,
    Ghost,
    RowNoFolder,
    Foreign,
    Quarantined,
}

impl RootClass {
    pub fn as_str(self) -> &'static str {
        match self {
            RootClass::Tracked => "tracked",
            RootClass::Orphan => "orphan",
            RootClass::Ghost => "ghost",
            RootClass::RowNoFolder => "row-no-folder",
            RootClass::Foreign => "foreign",
            RootClass::Quarantined => "quarantined",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RootAction {
    Judge,
    Register,
    Quarantine,
    Purge,
    CloseRow,
    Inventory,
    Wait,
}

/// `boolean | string | null`: a plain yes does not say who.
fn who_is_inside<'de, D: serde::Deserializer<'de>>(from: D) -> Result<Option<String>, D::Error> {
    Ok(match serde_json::Value::deserialize(from)? {
        serde_json::Value::String(who) if !who.is_empty() => Some(who),
        serde_json::Value::Bool(true) => Some("a live session is inside".into()),
        _ => None,
    })
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RootFacts {
    pub has_row: bool,
    pub folder_present: bool,
    pub in_root: bool,
    pub has_dot_git: bool,
    pub standalone_repo: bool,
    pub in_git_list: bool,
    pub is_symlink: bool,
    /// Who is inside, when somebody is.
    #[serde(deserialize_with = "who_is_inside")]
    pub live_inside: Option<String>,
    pub age_ms: f64,
    pub project_known: bool,
    pub creator_marked: bool,
    pub owned: bool,
    pub registration_lost: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RootVerdict {
    pub cls: RootClass,
    pub action: RootAction,
    pub reason: String,
}

pub fn classify_root_entry(f: &RootFacts) -> RootVerdict {
    use RootAction::*;
    use RootClass::*;
    let young = f.age_ms < MIN_REMOVAL_AGE_MS as f64;
    let (cls, action, reason) = if f.has_row {
        match (f.folder_present, f.in_root) {
            (false, _) if young => (RowNoFolder, Wait, "row without a folder, younger than 24 h"),
            (false, _) => (RowNoFolder, CloseRow, "the folder is gone: the row is closed"),
            (true, false) => (Foreign, Inventory, "outside the worktree root: not Topics' to remove"),
            (true, true) => (Tracked, Judge, "judged by the sweep"),
        }
    } else if f.is_symlink {
        (Foreign, Inventory, "a symbolic link: never followed or removed")
    } else if !f.in_root {
        (Foreign, Inventory, "outside the worktree root")
    } else if f.standalone_repo {
        (Foreign, Inventory, "a repository of its own, not a worktree: never registered or removed")
    } else if f.has_dot_git || f.in_git_list {
        if f.registration_lost && !f.in_git_list {
            (Orphan, Inventory, "git lost the registration of this worktree: listed only")
        } else if !f.project_known {
            (Orphan, Inventory, "a checkout of a repository that is not a known project")
        } else if !f.owned {
            (Orphan, Inventory, "a checkout with no Topics marker (made by hand or by another tool): listed only, never registered or removed")
        } else if f.creator_marked {
            (Orphan, Register, "made by a registered creator (v2 marker): registered at once, then judged")
        } else if young {
            (Orphan, Wait, "git knows this checkout but no row does, younger than 24 h")
        } else {
            (Orphan, Register, "git knows this checkout but no row does: it is registered, then judged")
        }
    } else if !f.owned {
        (Ghost, Inventory, "no .git and no Topics marker: not known to be Topics', listed only")
    } else if let Some(who) = &f.live_inside {
        (Ghost, Wait, who.as_str())
    } else if young {
        (Ghost, Wait, "no .git and not listed by git, younger than 24 h")
    } else {
        (Ghost, Quarantine, "made by Topics, no .git, not listed by git, nobody inside: moved to quarantine")
    };
    RootVerdict { cls, action, reason: reason.to_owned() }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RootRow {
    pub id: String,
    pub project_id: String,
    pub abs_path: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootPlanEntry {
    #[serde(flatten)]
    pub verdict: RootVerdict,
    pub abs_path: String,
    pub project_id: Option<String>,
    pub row_id: Option<String>,
    pub bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

/// What git lists for the known projects, by canonical path, in the order met.
#[derive(Debug, Clone, Default)]
pub struct ListedIndex {
    entries: Vec<(String, String, ListedWorktree)>,
    at: HashMap<String, usize>,
}

impl ListedIndex {
    pub fn insert(&mut self, path: String, project_id: &str, entry: ListedWorktree) {
        if !self.at.contains_key(&path) {
            self.at.insert(path.clone(), self.entries.len());
            self.entries.push((path, project_id.to_owned(), entry));
        }
    }
    pub fn contains(&self, path: &str) -> bool {
        self.at.contains_key(path)
    }
    /// `(project, entry)`.
    pub fn get(&self, path: &str) -> Option<(&str, &ListedWorktree)> {
        self.entries.get(*self.at.get(path)?).map(|(_, project, entry)| (project.as_str(), entry))
    }
}

pub struct RootPlanInput<'a> {
    pub root: &'a str,
    pub extra_roots: &'a [String],
    pub rows: &'a [RootRow],
    pub scanned: &'a [RootEntry],
    pub listed: &'a ListedIndex,
    /// Canonical paths of the known repositories.
    pub repo_paths: &'a HashSet<String>,
    pub live_inside: &'a dyn Fn(&str) -> Option<String>,
    pub project_of: &'a dyn Fn(&RootEntry) -> Option<String>,
    pub creator_marked: &'a dyn Fn(&RootEntry) -> bool,
    pub now_ms: i64,
    pub checkouts: &'a [String],
    pub quarantined: &'a [QuarantinedFolder],
    pub quarantine_days: i64,
}

pub fn plan_root(input: &RootPlanInput) -> Vec<RootPlanEntry> {
    let mut out = Vec::new();
    let roots: Vec<String> = std::iter::once(input.root).chain(input.extra_roots.iter().map(String::as_str)).map(canonical_text).collect();
    let ours = |path: &str| roots.iter().any(|root| inside(path, root));
    let rows: Vec<(String, &RootRow)> = input.rows.iter().map(|r| (canonical_text(&r.abs_path), r)).collect();
    let with_row: HashSet<&str> = rows.iter().map(|(path, _)| path.as_str()).collect();
    let scanned: Vec<(String, &RootEntry)> = input.scanned.iter().map(|e| (canonical_text(&e.abs_path), e)).collect();
    let on_disk: HashMap<&str, &RootEntry> = scanned.iter().map(|(path, e)| (path.as_str(), *e)).collect();
    let listed_only = |path: String, project_id: Option<String>, reason: &str| RootPlanEntry {
        verdict: RootVerdict { cls: RootClass::Foreign, action: RootAction::Inventory, reason: reason.to_owned() },
        abs_path: path,
        project_id,
        row_id: None,
        bytes: None,
        from: None,
    };
    for (path, row) in &rows {
        let verdict = classify_root_entry(&RootFacts {
            has_row: true,
            folder_present: Path::new(path).exists(),
            in_root: ours(path),
            has_dot_git: on_disk.get(path.as_str()).is_some_and(|e| e.has_dot_git),
            in_git_list: input.listed.contains(path),
            age_ms: (input.now_ms - row.created_at_ms).max(0) as f64,
            project_known: true,
            ..RootFacts::default()
        });
        out.push(RootPlanEntry { verdict, abs_path: path.clone(), project_id: Some(row.project_id.clone()), row_id: Some(row.id.clone()), bytes: None, from: None });
    }
    for (path, entry) in &scanned {
        if with_row.contains(path.as_str()) {
            continue;
        }
        let project_id = (input.project_of)(entry);
        let verdict = classify_root_entry(&RootFacts {
            has_row: false,
            folder_present: true,
            in_root: true,
            has_dot_git: entry.has_dot_git,
            standalone_repo: entry.standalone_repo || input.repo_paths.contains(path),
            in_git_list: input.listed.contains(path),
            is_symlink: entry.is_symlink,
            live_inside: (input.live_inside)(&entry.abs_path).or_else(|| (input.live_inside)(path)),
            age_ms: entry.age_ms,
            project_known: project_id.is_some(),
            creator_marked: project_id.is_some() && (input.creator_marked)(entry),
            owned: entry.owned,
            registration_lost: entry.registration_lost,
        });
        out.push(RootPlanEntry { verdict, abs_path: path.clone(), project_id, row_id: None, bytes: None, from: None });
    }
    for (path, project_id, _) in &input.listed.entries {
        let known = with_row.contains(path.as_str()) || on_disk.contains_key(path.as_str()) || input.repo_paths.contains(path);
        if !known && !ours(path) {
            out.push(listed_only(path.clone(), Some(project_id.clone()), "listed by git, made by another tool"));
        }
    }
    for checkout in input.checkouts {
        out.push(listed_only(canonical_text(checkout), None, "a checkout or a project at the level of a project folder: never descended into"));
    }
    let days = input.quarantine_days;
    for held in input.quarantined {
        let due = input.now_ms - held.since_ms >= days * DAY_MS;
        let (action, reason) = if due {
            (RootAction::Purge, format!("in quarantine for {days} days: to the Trash on this pass, where there is one"))
        } else {
            (RootAction::Wait, format!("in quarantine, to the Trash after {days} days; move it back to {} to restore it", held.from))
        };
        out.push(RootPlanEntry {
            verdict: RootVerdict { cls: RootClass::Quarantined, action, reason },
            abs_path: held.path.clone(),
            project_id: None,
            row_id: None,
            bytes: None,
            from: Some(held.from.clone()),
        });
    }
    out
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootCounts {
    pub ghosts: usize,
    pub orphans: usize,
    pub rows_without_folder: usize,
    pub foreign: usize,
    pub quarantined: usize,
}

pub fn count_root<'a>(plan: impl IntoIterator<Item = &'a RootPlanEntry>) -> RootCounts {
    let mut counts = RootCounts::default();
    for entry in plan {
        match entry.verdict.cls {
            RootClass::Ghost => counts.ghosts += 1,
            RootClass::Orphan => counts.orphans += 1,
            RootClass::RowNoFolder => counts.rows_without_folder += 1,
            RootClass::Foreign => counts.foreign += 1,
            RootClass::Quarantined => counts.quarantined += 1,
            RootClass::Tracked => {}
        }
    }
    counts
}

#[derive(Debug, Clone, Default)]
pub struct Listing {
    pub listed: ListedIndex,
    pub repo_paths: HashSet<String>,
    /// Canonical repository and what it lists; one that did not answer is absent.
    pub by_repo: Vec<(String, Vec<ListedWorktree>)>,
}

pub fn index_listed_worktrees(projects: &[KnownProject]) -> Listing {
    let mut out = Listing::default();
    for project in projects {
        let repo = canonical_text(&project.path);
        out.repo_paths.insert(repo.clone());
        if out.by_repo.iter().any(|(known, _)| *known == repo) {
            continue;
        }
        let Some(list) = list_repo_worktrees(Path::new(&repo)) else { continue };
        for entry in &list {
            let path = canonical_text(&entry.path);
            if path != repo {
                out.listed.insert(path, &project.id, entry.clone());
            }
        }
        out.by_repo.push((repo, list));
    }
    out
}

/// The project a folder belongs to: its marker, then git, then a slug only one project has.
pub fn project_of_folder(entry: &RootEntry, projects: &[KnownProject], listed: &ListedIndex) -> Option<String> {
    let marked = read_owner_marker(Path::new(&entry.abs_path)).map(|m| m.project_id);
    if let Some(id) = marked.filter(|id| !id.is_empty() && projects.iter().any(|p| p.id == *id)) {
        return Some(id);
    }
    if let Some((project, _)) = listed.get(&canonical_text(&entry.abs_path)) {
        return Some(project.to_owned());
    }
    let mut same_slug = projects.iter().filter(|p| p.slug == entry.slug);
    let only = same_slug.next()?;
    same_slug.next().is_none().then(|| only.id.clone())
}

pub fn has_creator_marker(entry: &RootEntry, projects: &[KnownProject]) -> bool {
    read_owner_marker(Path::new(&entry.abs_path)).is_some_and(|m| m.creator.is_some() && projects.iter().any(|p| p.id == m.project_id))
}

/// Forgets the registrations of folders that are gone. Answers how many locks were
/// lifted and which paths they held.
pub fn prune_known_repos(by_repo: &[(String, Vec<ListedWorktree>)], row_paths: &HashSet<String>) -> (usize, HashSet<String>) {
    let mut pruned = 0;
    let mut lifted = HashSet::new();
    for (repo, list) in by_repo {
        let repo = Path::new(repo);
        for worktree in list {
            let path = Path::new(&worktree.path);
            let canonical = canonical_text(&worktree.path);
            let gone = if worktree.locked_by_claude_code() && surely_absent(path) {
                lift_vanished_claude_code_lock(repo, worktree)
            } else {
                !row_paths.contains(&canonical)
                    && worktree.locked_by_topics()
                    && (worktree.prunable || !path.exists())
                    && unlock_owned(repo, path, ListedWorktree::locked_by_topics)
            };
            if gone {
                pruned += 1;
                lifted.insert(canonical);
            }
        }
        git(repo, &["worktree", "prune"]);
    }
    (pruned, lifted)
}

/// A detached HEAD is pinned under a ref before its registration goes.
fn lift_vanished_claude_code_lock(repo: &Path, worktree: &ListedWorktree) -> bool {
    if let Some(head) = worktree.head.as_deref().filter(|h| worktree.detached && !h.is_empty()) {
        if !git(repo, &["update-ref", &format!("{ARCHIVE_REF_PREFIX}lost-{head}"), head]).ok() {
            return false;
        }
    }
    unlock_owned(repo, Path::new(&worktree.path), ListedWorktree::locked_by_claude_code)
}

/// Moves a ghost aside, re-asking the disk everything first. `require_marker` is
/// false only when a person named the folder.
pub fn quarantine_ghost_folder(root: &Path, path: &Path, now_ms: i64, require_marker: bool) -> Option<PathBuf> {
    let real_root = canonical_path(root);
    let below = paths::below(&canonical_path(path), &real_root)?;
    let first = below.to_string_lossy();
    if below.components().count() != 2 || first.starts_with(['_', '.']) {
        return None;
    }
    let target = real_root.join(&below);
    let safe = fs::symlink_metadata(path).ok()?.is_dir()
        && surely_absent(&path.join(".git"))
        && surely_absent(&path.parent()?.join(".git"))
        && paths::real(path).ok()? == target;
    if !safe || (require_marker && !folder_owned(&real_root, &target)) {
        return None;
    }
    quarantine_folder(&real_root, &target, now_ms)
}

/// A row name out of a folder name, free among `taken`.
pub fn name_for_adopted(folder: &str, taken: &HashSet<String>) -> String {
    let mut stem = String::new();
    for c in folder.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' {
            stem.push(c);
        } else if !stem.ends_with('\0') {
            stem.push('\0');
        }
    }
    let stem = stem.replace('\0', "-");
    let stem = stem.trim_start_matches(|c: char| !c.is_ascii_lowercase());
    let stem = &stem[..stem.len().min(56)];
    let stem = if stem.is_empty() { "adopted" } else { stem };
    std::iter::once(stem.to_owned()).chain((2..).map(|i| format!("{stem}-{i}"))).find(|n| !taken.contains(n)).unwrap_or_default()
}

/// The row an orphan checkout is registered with.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewRow {
    pub project_id: String,
    pub name: String,
    pub branch_name: Option<String>,
    pub base_ref: Option<String>,
    pub mode: Mode,
    pub abs_path: String,
    /// The creator, when it is not Topics.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_ref: Option<String>,
}

pub fn row_for_orphan(
    entry: &RootEntry,
    project_id: &str,
    listed: Option<&ListedWorktree>,
    head_branch: Option<String>,
    taken: &HashSet<String>,
) -> NewRow {
    let branch = match listed {
        Some(listed) if listed.detached => None,
        Some(listed) => listed.branch.clone(),
        None => head_branch,
    };
    let branch = branch.filter(|b| !b.is_empty());
    let mode = match &branch {
        None => Mode::Detached,
        Some(name) if name.starts_with("topics/") => Mode::Branch,
        Some(_) => Mode::Reuse,
    };
    let marker = read_owner_marker(Path::new(&entry.abs_path)).filter(|m| m.creator.as_deref().is_some_and(|c| c != "topics"));
    let (source, session_ref) = marker.map_or((None, None), |m| (m.creator, m.session.map(|s| s.transcript.unwrap_or(s.id))));
    NewRow {
        project_id: project_id.to_owned(),
        name: name_for_adopted(&Path::new(&entry.abs_path).file_name().unwrap_or_default().to_string_lossy(), taken),
        base_ref: branch.clone(),
        branch_name: branch,
        mode,
        abs_path: entry.abs_path.clone(),
        source,
        session_ref,
    }
}
