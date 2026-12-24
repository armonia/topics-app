//! `server/services/worktree-root-gc.ts` and `worktree-gc-root-pass.ts`, the reading
//! half: every row and every folder of the worktree roots, with what the cleanup
//! would do about it. Nothing here writes.

use std::collections::{hash_map::Entry, HashMap, HashSet};
use std::fs::Metadata;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use topics_server_files::paths;

use super::decide::MIN_REMOVAL_AGE_MS;
use crate::api::Worktree;
use crate::lifecycle::{
    canonical_path, folder_owned, iso_ms, list_quarantine, list_repo_worktrees, read_owner_marker, surely_absent, worktree_admin_dir, OwnerMarker,
};
use crate::ports::ProjectRef;

const DAY_MS: i64 = 24 * 3_600_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RootClass {
    /// Row and folder inside a root.
    Tracked,
    /// No row, but git knows the checkout.
    Orphan,
    /// No row and no `.git`.
    Ghost,
    RowNoFolder,
    /// Outside the roots, or never a worktree of Topics.
    Foreign,
    Quarantined,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RootAction {
    /// The sweep decides.
    Judge,
    Register,
    Quarantine,
    /// Deleted from the quarantine.
    Purge,
    CloseRow,
    /// Listed only.
    Inventory,
    /// It will qualify, not yet.
    Wait,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RootVerdict {
    pub class: RootClass,
    pub action: RootAction,
    pub reason: String,
}

fn verdict(class: RootClass, action: RootAction, reason: impl Into<String>) -> RootVerdict {
    RootVerdict { class, action, reason: reason.into() }
}

/// A folder found at `{root}/{slug}/{name}`.
#[derive(Debug, Clone, PartialEq)]
pub struct RootEntry {
    pub path: PathBuf,
    pub slug: String,
    pub has_dot_git: bool,
    /// `.git` is a folder: a repository of its own, never a linked worktree.
    pub standalone_repo: bool,
    /// `.git` points at an admin folder that is gone.
    pub registration_lost: bool,
    pub is_symlink: bool,
    pub age_ms: i64,
    /// Topics' marker is there.
    pub owned: bool,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RootScan {
    pub entries: Vec<RootEntry>,
    /// `{root}/{slug}` folders that are checkouts or projects: never descended into.
    pub checkouts: Vec<PathBuf>,
}

/// The entries of a folder whose name starts with none of `hidden`. Unreadable is empty.
fn children(dir: &Path, hidden: &[char]) -> Vec<(String, PathBuf)> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let named = entries.flatten().map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()));
    named.filter(|(name, _)| !name.starts_with(hidden)).collect()
}

/// Since the folder was born or last changed, the earlier of the two. No date reads as new.
fn age_ms(meta: &Metadata, now_ms: i64) -> i64 {
    let millis = |at: SystemTime| at.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
    let Ok(changed) = meta.modified().map(millis) else { return 0 };
    let born = meta.created().map(millis).ok().filter(|born| *born > 0);
    (now_ms - born.map_or(changed, |born| born.min(changed))).max(0)
}

/// `None` for a file, or for what vanished while reading.
fn root_entry(root: &Path, slug: &str, path: PathBuf, now_ms: i64) -> Option<RootEntry> {
    let meta = path.symlink_metadata().ok()?;
    let is_symlink = meta.file_type().is_symlink();
    if !is_symlink && !meta.is_dir() {
        return None;
    }
    let dot_git = path.join(".git");
    // Only "not found" means no `.git`: an unreadable one counts as there.
    let has_dot_git = !is_symlink && !surely_absent(&dot_git);
    let standalone_repo = has_dot_git && dot_git.symlink_metadata().is_ok_and(|m| m.is_dir());
    let linked = has_dot_git && !standalone_repo;
    Some(RootEntry {
        slug: slug.to_owned(),
        has_dot_git,
        standalone_repo,
        registration_lost: linked && worktree_admin_dir(&path).is_some_and(|admin| surely_absent(&admin)),
        is_symlink,
        age_ms: age_ms(&meta, now_ms),
        owned: folder_owned(root, &path) || (linked && read_owner_marker(&path).is_some()),
        path,
    })
}

/// Reads `{root}/{slug}/{name}`. A `{slug}` with a `.git`, or that is a project's own
/// path, holds the folders of that project and not worktrees.
pub fn scan_worktree_root(root: &Path, now_ms: i64, project_paths: &HashSet<PathBuf>) -> RootScan {
    let mut scan = RootScan::default();
    for (slug, dir) in children(root, &['_', '.']) {
        if !dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            continue;
        }
        if !surely_absent(&dir.join(".git")) || project_paths.contains(&canonical_path(&dir)) {
            scan.checkouts.push(dir);
            continue;
        }
        let found = children(&dir, &['.']).into_iter().filter_map(|(_, path)| root_entry(root, &slug, path, now_ms));
        scan.entries.extend(found);
    }
    scan
}

/// What is done about a row. `age_ms` is the row's.
pub fn classify_row(folder_present: bool, in_root: bool, age_ms: i64) -> RootVerdict {
    if !folder_present {
        return if age_ms < MIN_REMOVAL_AGE_MS {
            verdict(RootClass::RowNoFolder, RootAction::Wait, "row without a folder, younger than 24 h")
        } else {
            verdict(RootClass::RowNoFolder, RootAction::CloseRow, "the folder is gone: the row is closed")
        };
    }
    if !in_root {
        return verdict(RootClass::Foreign, RootAction::Inventory, "outside the worktree root: not Topics' to remove");
    }
    verdict(RootClass::Tracked, RootAction::Judge, "judged by the sweep")
}

/// What else is known of a folder with no row.
#[derive(Debug, Clone)]
pub struct FolderFacts {
    /// The main checkout of a known project.
    pub project_checkout: bool,
    /// Git names it as a worktree; `None` when git could not answer.
    pub in_git_list: Option<bool>,
    pub live_inside: Result<bool, String>,
    pub project_known: bool,
    /// Its marker names a creator, for a known project: registered at once.
    pub creator_marked: bool,
}

/// What is done about a folder of the root that no row knows.
pub fn classify_folder(entry: &RootEntry, facts: &FolderFacts) -> RootVerdict {
    use RootAction::*;
    use RootClass::*;
    let listed = facts.in_git_list == Some(true);
    if entry.is_symlink {
        return verdict(Foreign, Inventory, "a symbolic link: never followed or removed");
    }
    if entry.standalone_repo || facts.project_checkout {
        return verdict(Foreign, Inventory, "a repository of its own, not a worktree: never registered or removed");
    }
    if entry.has_dot_git || listed {
        return if entry.registration_lost && !listed {
            verdict(Orphan, Inventory, "git lost the registration of this worktree: listed only")
        } else if !facts.project_known {
            verdict(Orphan, Inventory, "a checkout of a repository that is not a known project")
        } else if !entry.owned {
            // A row would hand its ignored files (a `.env`) to `git worktree remove --force`.
            verdict(Orphan, Inventory, "a checkout with no Topics marker (made by hand or by another tool): listed only, never registered or removed")
        } else if facts.creator_marked {
            verdict(Orphan, Register, "made by a registered creator (v2 marker): registered at once, then judged")
        } else if entry.age_ms < MIN_REMOVAL_AGE_MS {
            // It may be a create in flight.
            verdict(Orphan, Wait, "git knows this checkout but no row does, younger than 24 h")
        } else {
            verdict(Orphan, Register, "git knows this checkout but no row does: it is registered, then judged")
        };
    }
    if !entry.owned {
        return verdict(Ghost, Inventory, "no .git and no Topics marker: not known to be Topics', listed only");
    }
    match &facts.live_inside {
        Ok(false) => {}
        Ok(true) => return verdict(Ghost, Wait, "a live session is inside"),
        Err(why) => return verdict(Ghost, Wait, format!("nobody can tell who is inside: {why}")),
    }
    if entry.age_ms < MIN_REMOVAL_AGE_MS {
        return verdict(Ghost, Wait, "no .git and not listed by git, younger than 24 h");
    }
    // Bun reads a repository that did not answer as "not listed".
    if facts.in_git_list.is_none() {
        return verdict(Ghost, Wait, "no .git, and git could not list the worktrees of its project");
    }
    verdict(Ghost, Quarantine, "made by Topics, no .git, not listed by git, nobody inside: moved to quarantine")
}

/// `git worktree list` of the known projects.
#[derive(Debug, Clone, Default)]
pub struct ListedIndex {
    /// The project of each worktree, by canonical path.
    pub listed: HashMap<PathBuf, String>,
    /// The same paths in the order git gave them.
    pub order: Vec<PathBuf>,
    /// The main checkouts.
    pub repos: HashSet<PathBuf>,
    /// Projects git could not answer for. A plain folder without git is an answer.
    pub unanswered: HashSet<String>,
}

pub fn index_listed_worktrees(projects: &[ProjectRef]) -> ListedIndex {
    let mut index = ListedIndex::default();
    let mut answered = HashSet::new();
    for project in projects {
        let repo = canonical_path(Path::new(&project.path));
        index.repos.insert(repo.clone());
        if answered.contains(&repo) {
            continue;
        }
        let Some(list) = list_repo_worktrees(&repo) else {
            if !(repo.is_dir() && surely_absent(&repo.join(".git"))) {
                index.unanswered.insert(project.id.clone());
            }
            continue;
        };
        for entry in list {
            let path = canonical_path(Path::new(&entry.path));
            if path == repo {
                continue;
            }
            if let Entry::Vacant(free) = index.listed.entry(path) {
                index.order.push(free.key().clone());
                free.insert(project.id.clone());
            }
        }
        answered.insert(repo);
    }
    index
}

/// By its marker, then by the repository that lists it, then by its `{slug}` when only
/// one project has it.
fn project_of_folder(entry: &RootEntry, path: &Path, marker: Option<&OwnerMarker>, projects: &[ProjectRef], index: &ListedIndex) -> Option<String> {
    let marked = marker.map(|m| &m.project_id).filter(|id| projects.iter().any(|p| p.id == **id));
    if let Some(id) = marked.or_else(|| index.listed.get(path)) {
        return Some(id.clone());
    }
    let mut named = projects.iter().filter(|p| p.slug == entry.slug);
    let first = named.next()?;
    named.next().is_none().then(|| first.id.clone())
}

/// One line of the plan.
#[derive(Debug, Clone, PartialEq)]
pub struct RootPlanEntry {
    pub verdict: RootVerdict,
    pub path: PathBuf,
    pub project_id: Option<String>,
    pub row_id: Option<String>,
    /// Where a quarantined folder came from.
    pub from: Option<PathBuf>,
}

impl RootPlanEntry {
    fn new(verdict: RootVerdict, path: PathBuf) -> RootPlanEntry {
        RootPlanEntry { verdict, path, project_id: None, row_id: None, from: None }
    }
}

pub struct RootPlanInput<'a> {
    /// The roots of Topics, and only these.
    pub roots: &'a [PathBuf],
    /// Every row, archived checkouts too.
    pub rows: &'a [Worktree],
    pub projects: &'a [ProjectRef],
    pub quarantine_days: i64,
    pub now_ms: i64,
    /// Asked for a folder no row knows.
    pub live_inside: &'a dyn Fn(&Path) -> Result<bool, String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RootPlan {
    pub entries: Vec<RootPlanEntry>,
    /// How long the disk took, git excluded.
    pub scan_ms: f64,
}

pub fn plan_root(input: &RootPlanInput) -> RootPlan {
    let project_paths = input.projects.iter().map(|p| canonical_path(Path::new(&p.path))).collect();
    let started = Instant::now();
    let scans: Vec<RootScan> = input.roots.iter().map(|root| scan_worktree_root(root, input.now_ms, &project_paths)).collect();
    let scan_ms = started.elapsed().as_secs_f64() * 1000.0;
    let index = index_listed_worktrees(input.projects);
    let roots: Vec<PathBuf> = input.roots.iter().map(|root| canonical_path(root)).collect();
    let ours = |path: &Path| roots.iter().any(|root| paths::is_inside(path, root));

    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    for row in input.rows {
        let path = canonical_path(Path::new(&row.abs_path));
        // A folder nobody can look at counts as there.
        let present = path.try_exists().unwrap_or(true);
        let age = iso_ms(&row.created_at).map_or(0, |born| (input.now_ms - born).max(0));
        seen.insert(path.clone());
        entries.push(RootPlanEntry {
            project_id: Some(row.project_id.clone()),
            row_id: Some(row.id.clone()),
            ..RootPlanEntry::new(classify_row(present, ours(&path), age), path)
        });
    }
    let mut scanned = HashSet::new();
    for entry in scans.iter().flat_map(|scan| &scan.entries) {
        let path = canonical_path(&entry.path);
        scanned.insert(path.clone());
        if seen.contains(&path) {
            continue;
        }
        let marker = read_owner_marker(&entry.path);
        let project_id = project_of_folder(entry, &path, marker.as_ref(), input.projects, &index);
        let unanswered = project_id.as_ref().map_or(!index.unanswered.is_empty(), |id| index.unanswered.contains(id));
        let in_git_list = if index.listed.contains_key(&path) { Some(true) } else { (!unanswered).then_some(false) };
        let live_inside = match (input.live_inside)(&entry.path) {
            Ok(false) if path != entry.path => (input.live_inside)(&path),
            answer => answer,
        };
        let creator_marked = marker.is_some_and(|m| m.creator.is_some() && input.projects.iter().any(|p| p.id == m.project_id));
        let facts = FolderFacts {
            project_checkout: index.repos.contains(&path),
            in_git_list,
            live_inside,
            project_known: project_id.is_some(),
            creator_marked,
        };
        entries.push(RootPlanEntry { project_id, ..RootPlanEntry::new(classify_folder(entry, &facts), path) });
    }
    let foreign = |reason: &str| verdict(RootClass::Foreign, RootAction::Inventory, reason);
    for path in &index.order {
        if seen.contains(path) || scanned.contains(path) || index.repos.contains(path) || ours(path) {
            continue;
        }
        let project_id = index.listed.get(path).cloned();
        entries.push(RootPlanEntry { project_id, ..RootPlanEntry::new(foreign("listed by git, made by another tool"), path.clone()) });
    }
    for checkout in scans.iter().flat_map(|scan| &scan.checkouts) {
        let reason = "a checkout or a project at the level of a project folder: never descended into";
        entries.push(RootPlanEntry::new(foreign(reason), canonical_path(checkout)));
    }
    let days = input.quarantine_days;
    for folder in input.roots.iter().flat_map(|root| list_quarantine(root)) {
        let (action, reason) = if input.now_ms - folder.since_ms >= days.saturating_mul(DAY_MS) {
            (RootAction::Purge, format!("in quarantine for {days} days: deleted on this pass"))
        } else {
            let from = folder.from.display();
            (RootAction::Wait, format!("in quarantine, deleted after {days} days; move it back to {from} to restore it"))
        };
        entries.push(RootPlanEntry { from: Some(folder.from), ..RootPlanEntry::new(verdict(RootClass::Quarantined, action, reason), folder.path) });
    }
    RootPlan { entries, scan_ms }
}
