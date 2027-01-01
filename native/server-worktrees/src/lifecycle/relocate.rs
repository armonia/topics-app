//! `server/services/worktree-relocate.ts`: adopt, move or remove by hand a
//! worktree another tool made, and quarantine or restore a loose folder.
//! Always checked again when it runs: the folder may have changed since the preview.

use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use topics_server_core::js::{iso_time, now_ms};
use topics_server_files::paths;

use super::owner::worktree_admin_dir;
use super::owner::{canonical_path, list_repo_worktrees, write_owner_marker, ListedWorktree, OwnerMarker};
use super::{DeleteWorktree, NewWorktree, WorktreeError, WorktreeManager, WorktreePatch};
use crate::api::{git, GitResult, Worktree};
use crate::cleanup::Mode;
use crate::ports::KnownProject;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RelocateAction {
    Adopt,
    Move,
    Remove,
    Quarantine,
    Restore,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RelocateRefusal {
    InsideRoot,
    Missing,
    NotLinked,
    NotListed,
    NoProject,
    Dirty,
    Submodules,
    LiveSession,
    Locked,
    ActiveTask,
    TargetExists,
    UnmergedCommits,
    NotAGhost,
    NotQuarantined,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RelocateWarning {
    /// The conversations stay under the old path.
    Transcripts,
    BranchKept,
    AlreadyAdopted,
}

/// What an action would do, and whether it may.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelocateCheck {
    pub action: RelocateAction,
    pub from: String,
    pub to: Option<String>,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub row_id: Option<String>,
    pub ok: bool,
    pub refusals: Vec<RelocateRefusal>,
    pub warnings: Vec<RelocateWarning>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelocateResult {
    pub ok: bool,
    pub check: RelocateCheck,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub row_id: Option<String>,
    /// A failure after the checks passed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

type Done = Result<RelocateResult, WorktreeError>;

impl RelocateResult {
    fn done(check: &RelocateCheck, to: Option<String>, row_id: Option<String>) -> Self {
        RelocateResult { ok: true, check: check.clone(), to, row_id, error: None }
    }

    fn failed(check: &RelocateCheck, error: Option<String>) -> Self {
        RelocateResult { ok: false, check: check.clone(), to: None, row_id: None, error }
    }
}

struct Facts {
    from: PathBuf,
    project: Option<KnownProject>,
    row: Option<Worktree>,
    listed: Option<ListedWorktree>,
}

impl Facts {
    /// The branch the folder is on; `None` when detached.
    fn branch(&self) -> Option<&str> {
        self.listed.as_ref().filter(|w| !w.detached)?.branch.as_deref()
    }

    fn folder_name(&self) -> String {
        file_name(&self.from)
    }
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// False also when nobody can tell.
fn surely_absent(path: &Path) -> bool {
    matches!(path.symlink_metadata(), Err(error) if error.kind() == ErrorKind::NotFound)
}

/// Git refuses to move or remove such a worktree. A failed answer counts as yes.
/// Their repositories live in the worktree's admin folder and outlast a switch to
/// a branch without them.
pub fn has_initialized_submodules(path: &Path) -> bool {
    let modules = worktree_admin_dir(path).map(|admin| admin.join("modules"));
    if modules.is_some_and(|m| std::fs::read_dir(m).is_ok_and(|mut entries| entries.next().is_some())) {
        return true;
    }
    // Asked to the index, not to `.gitmodules`: a clone committed in here has no line there,
    // and `git status` shows nothing of what it holds, commits and ignored files included.
    let index = git(path, &["ls-files", "--stage", "-z"]);
    let holds_something = |at: &str| match std::fs::read_dir(path.join(at)) {
        Ok(mut inside) => inside.next().is_some(),
        Err(error) => error.kind() != ErrorKind::NotFound,
    };
    !index.ok() || index.stdout.split('\0').filter_map(|entry| entry.strip_prefix("160000 ")?.split_once('\t')).any(|(_, at)| holds_something(at))
}

fn said(out: &GitResult, otherwise: &str) -> String {
    [out.stderr.as_str(), out.stdout.as_str(), otherwise].into_iter().find(|t| !t.is_empty()).unwrap_or_default().trim().to_owned()
}

fn refused(action: RelocateAction, from: &Path) -> RelocateCheck {
    RelocateCheck {
        action,
        from: paths::text(from),
        to: None,
        project_id: None,
        project_name: None,
        row_id: None,
        ok: false,
        refusals: Vec::new(),
        warnings: Vec::new(),
    }
}

/// The preview: reads only.
pub fn check_relocation(manager: &WorktreeManager, action: RelocateAction, path: &str) -> Result<RelocateCheck, WorktreeError> {
    match action {
        RelocateAction::Quarantine | RelocateAction::Restore => Ok(check_inside_root(manager, action, path)?.0),
        _ => check_with(manager, action, &gather(manager, path)?),
    }
}

/// Checks again, then acts. A failure of the act is in the answer, not an `Err`.
pub fn run_relocation(manager: &WorktreeManager, action: RelocateAction, path: &str) -> Done {
    if matches!(action, RelocateAction::Quarantine | RelocateAction::Restore) {
        return run_inside_root(manager, action, path);
    }
    let facts = gather(manager, path)?;
    let check = check_with(manager, action, &facts)?;
    let Some(project) = facts.project.as_ref().filter(|_| check.ok) else { return Ok(RelocateResult::failed(&check, None)) };
    let done = match action {
        RelocateAction::Adopt => adopt(manager, &check, &facts, project),
        RelocateAction::Move => move_in(manager, &check, &facts, project),
        _ => remove(manager, &check, &facts, project),
    };
    Ok(done.unwrap_or_else(|error| RelocateResult::failed(&check, Some(error.to_string()))))
}

fn gather(manager: &WorktreeManager, path: &str) -> Result<Facts, WorktreeError> {
    let from = canonical_path(path);
    let row = match manager.store.get_by_abs_path(path)? {
        Some(row) => Some(row),
        None => manager.store.get_by_abs_path(&paths::text(&from))?,
    };
    let of_row = row.as_ref().and_then(|row| manager.ports.projects().into_iter().find(|p| p.id == row.project_id));
    let project = of_row.or_else(|| if from.exists() { manager.ports.canonical_project(&from, &|_| None) } else { None });
    let listed = project
        .as_ref()
        .and_then(|p| list_repo_worktrees(Path::new(&p.path)))
        .and_then(|list| list.into_iter().find(|w| canonical_path(&w.path) == from));
    Ok(Facts { from, project, row, listed })
}

fn roots(manager: &WorktreeManager) -> Result<Vec<PathBuf>, WorktreeError> {
    Ok(manager.ports.owned_roots(&manager.store.list(None, None)?).iter().map(canonical_path).collect())
}

fn check_with(manager: &WorktreeManager, action: RelocateAction, facts: &Facts) -> Result<RelocateCheck, WorktreeError> {
    use RelocateRefusal::*;
    let Facts { from, project, row, listed } = facts;
    let mut check = refused(action, from);
    check.project_id = project.as_ref().map(|p| p.id.clone());
    check.project_name = project.as_ref().map(|p| p.slug.clone());
    check.row_id = row.as_ref().map(|r| r.id.clone());
    let first = if roots(manager)?.iter().any(|root| paths::is_inside(from, root)) {
        Some(InsideRoot)
    } else if !from.exists() {
        Some(Missing)
    } else if !from.join(".git").symlink_metadata().is_ok_and(|m| m.is_file()) {
        Some(NotLinked)
    } else if project.is_none() {
        Some(NoProject)
    } else if listed.is_none() {
        Some(NotListed)
    } else {
        None
    };
    if let Some(refusal) = first {
        check.refusals.push(refusal);
        return Ok(check);
    }
    if action == RelocateAction::Adopt {
        // Nothing moves: a real worktree of a known project is enough.
        if row.is_some() {
            check.warnings.push(RelocateWarning::AlreadyAdopted);
        }
        check.ok = true;
        return Ok(check);
    }
    let dirt = manager.ports.dirt(from);
    let mut refuse_if = |held: bool, refusal| {
        if held {
            check.refusals.push(refusal);
        }
    };
    refuse_if(!dirt.ok || !dirt.paths.is_empty(), Dirty);
    refuse_if(has_initialized_submodules(from), Submodules);
    refuse_if(listed.as_ref().is_some_and(|w| w.locked), Locked);
    refuse_if(manager.ports.live_inside(from), LiveSession);
    refuse_if(row.as_ref().is_some_and(|r| manager.ports.task_active(&r.id)), ActiveTask);
    if let (RelocateAction::Move, Some(project)) = (action, project) {
        let folder = manager.ports.root().join(&project.slug);
        let mut taken = manager.store.names_for_project(&project.id)?;
        if let Some(row) = row {
            taken.remove(&row.name);
        }
        let present = std::fs::read_dir(&folder).into_iter().flatten().flatten();
        taken.extend(present.map(|entry| entry.file_name().to_string_lossy().into_owned()));
        let wanted = row.as_ref().map_or_else(|| facts.folder_name(), |r| r.name.clone());
        let to = folder.join(manager.ports.name_for_adopted(&wanted, &taken));
        refuse_if(to.exists(), TargetExists);
        check.to = Some(paths::text(&to));
        check.warnings.push(RelocateWarning::Transcripts);
    } else if facts.branch().is_some() {
        check.warnings.push(RelocateWarning::BranchKept);
    } else if let Some(project) = project {
        // Detached: the folder may be all that keeps its commits.
        refuse_if(!manager.ports.head_is_merged(from, Path::new(&project.path)), UnmergedCommits);
    }
    check.ok = check.refusals.is_empty();
    Ok(check)
}

/// A `ready` row for a folder found on disk.
fn new_row(manager: &WorktreeManager, facts: &Facts, project: &KnownProject, path: &Path) -> Result<String, WorktreeError> {
    let taken: HashSet<String> = manager.store.names_for_project(&project.id)?;
    let branch = facts.branch().map(str::to_owned);
    let row = manager.store.create(NewWorktree {
        project_id: project.id.clone(),
        name: manager.ports.name_for_adopted(&file_name(path), &taken),
        mode: if branch.is_some() { Mode::Reuse } else { Mode::Detached },
        base_ref: branch.clone(),
        branch_name: branch,
        abs_path: paths::text(path),
        source: None,
        session_ref: None,
    })?;
    manager.store.update(&row.id, WorktreePatch { status: Some("ready"), ..WorktreePatch::default() })?;
    Ok(row.id)
}

fn adopt(manager: &WorktreeManager, check: &RelocateCheck, facts: &Facts, project: &KnownProject) -> Done {
    let id = match &facts.row {
        Some(row) => row.id.clone(),
        None => new_row(manager, facts, project, &facts.from)?,
    };
    Ok(RelocateResult::done(check, None, Some(id)))
}

fn move_in(manager: &WorktreeManager, check: &RelocateCheck, facts: &Facts, project: &KnownProject) -> Done {
    let repo = Path::new(&project.path);
    let Some(to) = check.to.as_deref() else { return Ok(RelocateResult::failed(check, None)) };
    let target = Path::new(to);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let from = paths::text(&facts.from);
    let moved = git(repo, &["worktree", "move", &from, to]);
    if !moved.ok() {
        return Ok(RelocateResult::failed(check, Some(said(&moved, "git worktree move failed"))));
    }
    // Makes the pointers of the two sides agree whatever the filesystem did to the path.
    git(repo, &["worktree", "repair", to]);
    let put_back = |why: String| {
        git(repo, &["worktree", "move", to, &from]);
        Ok(RelocateResult::failed(check, Some(why)))
    };
    let wanted = canonical_path(target);
    if !list_repo_worktrees(repo).is_some_and(|list| list.iter().any(|w| canonical_path(&w.path) == wanted)) {
        return put_back("git does not list the worktree at its new path; it was put back".into());
    }
    let row = match &facts.row {
        Some(row) => manager
            .store
            .update(&row.id, WorktreePatch { abs_path: Some(to.to_owned()), ..WorktreePatch::default() })
            .and_then(|updated| updated.map(|row| row.id).ok_or_else(|| WorktreeError::Other("the row could not be updated".into()))),
        None => new_row(manager, facts, project, target),
    };
    let id = match row {
        Ok(id) => id,
        Err(error) => return put_back(format!("{error}; the worktree was put back")),
    };
    let marker = OwnerMarker {
        worktree_id: id.clone(),
        project_id: project.id.clone(),
        created_at: iso_time(now_ms()),
        creator: None,
        session: None,
        machine: None,
    };
    write_owner_marker(target, &marker);
    Ok(RelocateResult::done(check, Some(to.to_owned()), Some(id)))
}

fn remove(manager: &WorktreeManager, check: &RelocateCheck, facts: &Facts, project: &KnownProject) -> Done {
    if let Some(row) = &facts.row {
        let options = DeleteWorktree { delete_branch: Some(false), include_foreign: true, discard: false };
        return Ok(if manager.delete(&row.id, options)? {
            RelocateResult::done(check, None, Some(row.id.clone()))
        } else {
            RelocateResult::failed(check, Some("the worktree could not be removed".into()))
        });
    }
    // No `--force`: git itself refuses a dirty or locked checkout.
    let out = git(Path::new(&project.path), &["worktree", "remove", &paths::text(&facts.from)]);
    Ok(if out.ok() { RelocateResult::done(check, None, None) } else { RelocateResult::failed(check, Some(said(&out, "git worktree remove failed"))) })
}

/// A real folder with no `.git` in it or above it, no row, and that no known repository lists.
fn is_loose_folder(manager: &WorktreeManager, path: &Path) -> Result<bool, WorktreeError> {
    let real_folder = path.symlink_metadata().is_ok_and(|m| m.is_dir());
    let above = path.parent().is_some_and(|parent| surely_absent(&parent.join(".git")));
    if !real_folder || !surely_absent(&path.join(".git")) || !above || manager.store.get_by_abs_path(&paths::text(path))?.is_some() {
        return Ok(false);
    }
    let listed = manager.ports.projects().iter().any(|project| {
        let repo = canonical_path(&project.path);
        path != repo && list_repo_worktrees(&repo).unwrap_or_default().iter().any(|w| canonical_path(&w.path) == path)
    });
    Ok(!listed)
}

fn check_inside_root(manager: &WorktreeManager, action: RelocateAction, path: &str) -> Result<(RelocateCheck, Option<PathBuf>), WorktreeError> {
    use RelocateRefusal::*;
    let from = canonical_path(path);
    let roots = roots(manager)?;
    let mut check = refused(action, &from);
    let mut root = None;
    let refusal = if action == RelocateAction::Restore {
        let found = roots.into_iter().find_map(|r| manager.ports.quarantined_from(&r, &from).map(|to| (r, to)));
        match found {
            None => Some(NotQuarantined),
            Some((r, to)) => {
                root = Some(r);
                check.to = Some(paths::text(&to));
                (!surely_absent(&to)).then_some(TargetExists)
            }
        }
    } else {
        root = roots.into_iter().find(|r| manager.ports.is_worktree_slot(r, &from));
        if root.is_none() {
            Some(NotAGhost)
        } else if surely_absent(&from) {
            Some(Missing)
        } else if !is_loose_folder(manager, &from)? {
            Some(NotAGhost)
        } else {
            manager.ports.live_inside(&from).then_some(LiveSession)
        }
    };
    check.ok = refusal.is_none();
    check.refusals.extend(refusal);
    Ok((check, root))
}

fn run_inside_root(manager: &WorktreeManager, action: RelocateAction, path: &str) -> Done {
    let (check, root) = check_inside_root(manager, action, path)?;
    let Some(root) = root.filter(|_| check.ok) else { return Ok(RelocateResult::failed(&check, None)) };
    let from = Path::new(&check.from);
    let (moved, otherwise) = if action == RelocateAction::Restore {
        (manager.ports.restore_quarantined(&root, from), "the folder could not be moved back")
    } else {
        (manager.ports.quarantine(&root, from), "the folder changed since the preview and was left where it is")
    };
    Ok(match moved {
        Some(to) => RelocateResult::done(&check, Some(paths::text(&to)), None),
        None => RelocateResult::failed(&check, Some(otherwise.into())),
    })
}
