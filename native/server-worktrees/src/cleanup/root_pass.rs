//! `server/services/worktree-gc-root-pass.ts`: the disk before the rows. Orphans
//! are registered, ghosts go to quarantine, git forgets what is gone; then the
//! merged worktrees other tools made.

use std::collections::HashSet;
use std::path::Path;

use serde::Serialize;

use super::decide::MIN_REMOVAL_AGE_MS;
use super::gate::TrashDoor;
use super::disk::{canonical_text, inside};
use super::ledger::{list_quarantine, mark_folder_owned, purge_quarantine, slug_and_name};
use super::root_gc::*;
use crate::api::git;
use crate::lifecycle::{read_lock_off_disk, ListedWorktree};
use crate::ports::{RunnerPorts, StoredRow};

/// "Is somebody in this folder?"
pub trait LiveInside {
    /// Who is in the folder, as of the pass's read.
    fn seen(&self, path: &str) -> Option<String>;
    /// The same question read again, right before a folder is moved or deleted.
    fn held_now(&self, path: &str) -> Option<String>;
    /// For many folders in a row: the lists are read once.
    fn burst(&self) -> Box<dyn Fn(&str) -> Option<String> + '_>;
}

pub struct RootPass<'a> {
    pub host: &'a dyn RunnerPorts,
    pub live: &'a dyn LiveInside,
    pub quarantine_days: i64,
    pub abandon_days: f64,
    pub now_ms: i64,
    /// `saved`: a folder without `.git` cannot prove it is saved, so nothing is
    /// quarantined, purged or pruned.
    pub saved_only: bool,
    /// An expired quarantine goes here, and stays where there is none.
    pub trash: Option<TrashDoor>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootPassResult {
    pub scan_ms: f64,
    pub registered: usize,
    pub ghosts_quarantined: usize,
    pub purged: usize,
    pub pruned: usize,
    pub found: RootCounts,
    /// Canonical paths under a lock that is not ours to lift.
    #[serde(skip)]
    pub locked_by_others: HashSet<String>,
}

pub struct RootPreview {
    pub plan: Vec<RootPlanEntry>,
    pub scan_ms: f64,
    pub locked_by_others: HashSet<String>,
}

struct Gathered {
    roots: Vec<String>,
    rows: Vec<RootRow>,
    scanned: Vec<RootEntry>,
    listing: Listing,
    preview: RootPreview,
}

impl RootPass<'_> {
    /// `None` when the worktree root is not known.
    fn gather(&self) -> Result<Option<Gathered>, String> {
        let Some(owned) = self.host.roots() else { return Ok(None) };
        let projects = self.host.projects();
        let rows: Vec<RootRow> = self
            .host
            .rows()?
            .into_iter()
            .map(|w| RootRow { id: w.id, project_id: w.project_id, abs_path: w.abs_path, created_at_ms: w.created_at_ms.unwrap_or(self.now_ms) })
            .collect();
        let roots = owned.all();
        let project_paths = projects.iter().map(|p| canonical_text(&p.path)).collect();
        let scans: Vec<RootScan> = roots.iter().map(|r| scan_worktree_root(Path::new(r), self.now_ms, &project_paths)).collect();
        let scan_ms = scans.iter().map(|s| s.ms).sum();
        let checkouts: Vec<String> = scans.iter().flat_map(|s| s.checkouts.clone()).collect();
        let scanned: Vec<RootEntry> = scans.into_iter().flat_map(|s| s.entries).collect();
        let listing = index_listed_worktrees(&projects);
        let held = |w: &ListedWorktree| !w.may_be_unlocked(|| self.abandon_days);
        let mut locked_by_others: HashSet<String> =
            listing.by_repo.iter().flat_map(|(_, list)| list).filter(|w| held(w)).map(|w| canonical_text(&w.path)).collect();
        for row in &rows {
            let Some(project) = projects.iter().rev().find(|p| p.id == row.project_id) else { continue };
            let repo = canonical_text(&project.path);
            if listing.by_repo.iter().any(|(known, _)| *known == repo) {
                continue;
            }
            // Git did not answer for this repository: the lock is read off the disk, and an unreadable one holds.
            if read_lock_off_disk(Path::new(&row.abs_path)).is_none_or(|w| held(&w)) {
                locked_by_others.insert(canonical_text(&row.abs_path));
            }
        }
        let quarantined: Vec<_> = roots.iter().flat_map(|r| list_quarantine(Path::new(r))).collect();
        let live = self.live.burst();
        let plan = plan_root(&RootPlanInput {
            root: &owned.root,
            extra_roots: &owned.extra_roots,
            rows: &rows,
            scanned: &scanned,
            listed: &listing.listed,
            repo_paths: &listing.repo_paths,
            live_inside: &*live,
            project_of: &|e| project_of_folder(e, &projects, &listing.listed),
            creator_marked: &|e| has_creator_marker(e, &projects),
            now_ms: self.now_ms,
            checkouts: &checkouts,
            quarantined: &quarantined,
            quarantine_days: self.quarantine_days,
        });
        Ok(Some(Gathered { roots, rows, scanned, listing, preview: RootPreview { plan, scan_ms, locked_by_others } }))
    }

    /// What the pass would do, with nothing written.
    pub fn preview(&self) -> Result<Option<RootPreview>, String> {
        Ok(self.gather()?.map(|g| g.preview))
    }

    pub fn run(&self) -> Result<Option<RootPassResult>, String> {
        let Some(g) = self.gather()? else { return Ok(None) };
        let RootPreview { plan, scan_ms, mut locked_by_others } = g.preview;
        let (mut registered, mut ghosts_quarantined) = (0, 0);
        for row in &g.rows {
            let path = Path::new(&row.abs_path);
            if let Some(root) = g.roots.iter().map(Path::new).find(|root| slug_and_name(root, path).is_some()) {
                mark_folder_owned(root, path, Some(&row.id), Some(&row.project_id), self.now_ms);
            }
        }
        for entry in &plan {
            let done = match entry.verdict.action {
                RootAction::Register => self.register(entry, &g.scanned, &g.listing).map(|done| registered += usize::from(done)),
                RootAction::Quarantine if !self.saved_only => {
                    ghosts_quarantined += usize::from(self.quarantine(entry, &g.roots));
                    Ok(())
                }
                _ => Ok(()),
            };
            if let Err(error) = done {
                self.host.log(&format!("[worktree-gc] passata sulla radice, {}: {error}", entry.abs_path));
            }
        }
        if self.saved_only {
            return Ok(Some(RootPassResult { scan_ms, registered, ghosts_quarantined, purged: 0, pruned: 0, found: count_root(&plan), locked_by_others }));
        }
        let days = self.quarantine_days;
        let held = |path: &Path| self.live.held_now(&path.to_string_lossy()).is_some();
        let purged = self.trash.as_ref().map_or(0, |trash| {
            let take_away = |path: &Path| trash(path, &Default::default()).is_ok();
            g.roots.iter().map(|root| purge_quarantine(Path::new(root), days, self.now_ms, &take_away, &held)).sum()
        });
        if purged > 0 {
            self.host.log(&format!("[worktree-gc] {purged} quarantined folders moved to the Trash after {days} days"));
        }
        let row_paths = g.rows.iter().map(|r| canonical_text(&r.abs_path)).collect();
        let (pruned, lifted) = prune_known_repos(&g.listing.by_repo, &row_paths);
        // A lock lifted here no longer holds its row: the sweep of this pass closes it.
        locked_by_others.retain(|path| !lifted.contains(path));
        Ok(Some(RootPassResult { scan_ms, registered, ghosts_quarantined, purged, pruned, found: count_root(&plan), locked_by_others }))
    }

    fn register(&self, entry: &RootPlanEntry, scanned: &[RootEntry], listing: &Listing) -> Result<bool, String> {
        let Some(project) = entry.project_id.as_deref().filter(|p| !p.is_empty()) else { return Ok(false) };
        let Some(found) = scanned.iter().rev().find(|e| canonical_text(&e.abs_path) == entry.abs_path) else { return Ok(false) };
        let listed = listing.listed.get(&entry.abs_path).map(|(_, listed)| listed);
        let head = if listed.is_some() { None } else { head_branch_of(Path::new(&found.abs_path)) };
        let taken = self.host.names_of_project(project)?.into_iter().collect();
        let id = self.host.register_row(&row_for_orphan(found, project, listed, head, &taken))?;
        self.host.log(&format!("[worktree-gc] cartella orfana registrata: {} (riga {id})", entry.abs_path));
        Ok(true)
    }

    fn quarantine(&self, entry: &RootPlanEntry, roots: &[String]) -> bool {
        // Asked again at the last moment: somebody may have walked in since the scan.
        if self.live.seen(&entry.abs_path).is_some() || self.live.held_now(&entry.abs_path).is_some() {
            return false;
        }
        let Some(root) = roots.iter().find(|root| inside(&entry.abs_path, &canonical_text(root))) else { return false };
        let Some(to) = quarantine_ghost_folder(Path::new(root), Path::new(&entry.abs_path), self.now_ms, true) else { return false };
        self.host.log(&format!("[worktree-gc] ghost folder moved to quarantine: {} -> {}", entry.abs_path, to.display()));
        true
    }
}

/// The branch HEAD is on; `None` when it is detached or git cannot say.
fn head_branch_of(path: &Path) -> Option<String> {
    let out = git(path, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let name = out.stdout.trim();
    (out.ok() && !name.is_empty() && name != "HEAD").then(|| name.to_owned())
}

/// What the pass on other tools' worktrees asks.
pub trait ForeignHost {
    fn is_foreign(&self, path: &str) -> bool;
    /// A live session, a running turn, or a task holds the row.
    fn held(&self, row: &StoredRow) -> bool;
    fn merged_and_clean(&self, row: &StoredRow) -> Result<bool, String>;
    fn own_ignored(&self, row: &StoredRow) -> Option<String>;
    /// Why somebody still holds the folder, read right before it goes.
    fn held_now(&self, row: &StoredRow) -> Option<String>;
    fn on_kept(&mut self, id: &str, reason: &str);
    fn remove(&mut self, id: &str) -> Result<bool, String>;
    fn log(&self, message: &str);
}

/// `gc_foreign = merged`: adopted, on main, clean, nobody inside, a day old.
pub fn remove_merged_foreign(rows: &[StoredRow], host: &mut dyn ForeignHost, now_ms: i64) -> usize {
    let mut removed = 0;
    for row in rows {
        let aged = row.created_at_ms.is_some_and(|born| now_ms - born >= MIN_REMOVAL_AGE_MS);
        if row.status.as_deref() != Some("ready") || !aged || !host.is_foreign(&row.abs_path) || host.held(row) {
            continue;
        }
        let gone = host.merged_and_clean(row).and_then(|ready| {
            if !ready {
                return Ok(false);
            }
            // `git worktree remove` deletes ignored files without a word.
            if let Some(own) = host.own_ignored(row).or_else(|| host.held_now(row)) {
                host.on_kept(&row.id, &own);
                host.log(&format!("[worktree-gc] worktree esterno {} tenuto: {own}", row.abs_path));
                return Ok(false);
            }
            host.remove(&row.id)
        });
        match gone {
            Ok(true) => {
                removed += 1;
                host.log(&format!("[worktree-gc] worktree esterno già su main, rimosso: {}", row.abs_path));
            }
            Ok(false) => {}
            Err(error) => host.log(&format!("[worktree-gc] worktree esterno {}: {error}", row.abs_path)),
        }
    }
    removed
}
