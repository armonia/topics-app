//! `server/services/worktree-relocate.ts`: what a person may do by hand to ONE folder.
//!
//! Outside the roots: `adopt` (a row, nothing moves), `move` (under the current root)
//! and `remove` (without `--force`, the branch stays). Inside them: `quarantine` a
//! leftover the cleanup only lists, and `restore` it. Every refusal is a fact read off
//! git or the disk, and a fact nobody could read refuses.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use topics_server_core::js;
use topics_server_files::paths;

use super::ledger::{find_quarantined, quarantine_ghost_folder, restore_quarantined, slug_and_name, surely_absent};
use super::manager::{DeleteOptions, LifecycleError, Manager};
use super::owner::{canonical_path, list_repo_worktrees, write_owner_marker, ListedWorktree, OwnerMarker};
use super::ready::name_for_adopted;
use super::register::{folder_name, free_name, insert_ready, row_at_path};
use crate::api::{git, run_git, GitResult, Worktree, LONG};
use crate::branches::{head_status_of_checkout, worktree_has_uncommitted, HeadStatusRow};
use crate::cleanup::{BranchState, Mode};
use crate::ports::{InsertError, NewWorktree, ProjectRef};

/// What only the server knows. An `Err` counts as "somebody is there".
pub trait RelocatePorts: Send + Sync {
    /// `canonicalProjectFor`: the project a checkout belongs to.
    fn project_of(&self, path: &Path) -> Result<Option<ProjectRef>, String>;
    /// A terminal, a sub-agent or a Topics process works inside this folder.
    fn live_inside(&self, path: &Path) -> Result<bool, String>;
    /// A card is working in this row right now.
    fn task_active(&self, row_id: &str) -> Result<bool, String>;
}

/// `RelocateCheckPayload`, with the facts it was made from.
struct Check<'a> {
    action: &'a str,
    from: PathBuf,
    to: Option<PathBuf>,
    project: Option<ProjectRef>,
    row: Option<Worktree>,
    listed: Option<ListedWorktree>,
    refusals: Vec<&'static str>,
    warnings: Vec<&'static str>,
}

impl<'a> Check<'a> {
    fn new(action: &'a str, from: PathBuf) -> Check<'a> {
        Check { action, from, to: None, project: None, row: None, listed: None, refusals: Vec::new(), warnings: Vec::new() }
    }

    fn ok(&self) -> bool {
        self.refusals.is_empty()
    }

    fn payload(&self) -> Value {
        json!({
            "action": self.action,
            "from": paths::text(&self.from),
            "to": self.to.as_deref().map(paths::text),
            "projectId": self.project.as_ref().map(|p| &p.id),
            "projectName": self.project.as_ref().map(|p| &p.slug),
            "rowId": self.row.as_ref().map(|r| &r.id),
            "ok": self.ok(),
            "refusals": self.refusals,
            "warnings": self.warnings,
        })
    }

    fn refused(&self) -> Value {
        json!({ "ok": false, "check": self.payload() })
    }

    fn failed(&self, error: impl Into<String>) -> Value {
        json!({ "ok": false, "check": self.payload(), "error": error.into() })
    }

    fn done(&self, to: Option<&Path>, row_id: Option<&str>) -> Value {
        let mut out = json!({ "ok": true, "check": self.payload() });
        if let Some(to) = to {
            out["to"] = json!(paths::text(to));
        }
        if let Some(id) = row_id {
            out["rowId"] = json!(id);
        }
        out
    }

    /// The branch the checkout is on; `None` when its HEAD is detached.
    fn branch(&self) -> Option<&str> {
        self.listed.as_ref().filter(|l| !l.detached)?.branch.as_deref()
    }
}

fn is_inside_action(action: &str) -> Result<bool, String> {
    match action {
        "adopt" | "move" | "remove" => Ok(false),
        "quarantine" | "restore" => Ok(true),
        other => Err(format!("unknown relocate action: {other}")),
    }
}

/// The preview a person confirms: nothing is written.
pub fn check_relocation(manager: &Manager, ports: &dyn RelocatePorts, action: &str, path: &Path) -> Result<Value, String> {
    if is_inside_action(action)? {
        return Ok(check_inside_root(manager, ports, action, path)?.0.payload());
    }
    Ok(check_outside(manager, ports, action, path)?.payload())
}

/// Checks again, since the folder may have changed after the preview, then acts.
pub fn run_relocation(manager: &Manager, ports: &dyn RelocatePorts, action: &str, path: &Path) -> Result<Value, String> {
    if is_inside_action(action)? {
        return run_inside_root(manager, ports, action, path);
    }
    let check = check_outside(manager, ports, action, path)?;
    let Some(project) = check.project.as_ref().filter(|_| check.ok()) else { return Ok(check.refused()) };
    match (action, &check.to) {
        ("adopt", _) => adopt(manager, &check, project),
        ("move", Some(to)) => move_checkout(manager, &check, project, to),
        ("remove", _) => remove(manager, &check, project),
        _ => Ok(check.refused()),
    }
}

fn canonical_roots(manager: &Manager) -> Result<Vec<PathBuf>, String> {
    Ok(manager.owned_roots()?.iter().map(|root| canonical_path(root)).collect())
}

// ---- outside the roots ----

fn is_linked_checkout(path: &Path) -> bool {
    path.join(".git").symlink_metadata().is_ok_and(|m| m.is_file())
}

/// Git refuses to move or remove a checkout with an initialised submodule.
fn may_have_submodules(path: &Path) -> bool {
    if matches!(path.join(".gitmodules").try_exists(), Ok(false)) {
        return false;
    }
    let status = git(path, &["submodule", "status"]);
    !status.ok() || status.stdout.split('\n').any(|line| !line.is_empty() && !line.starts_with('-'))
}

fn check_outside<'a>(manager: &Manager, ports: &dyn RelocatePorts, action: &'a str, path: &Path) -> Result<Check<'a>, String> {
    let host = manager.host();
    let rows = host.worktrees()?;
    let mut check = Check::new(action, canonical_path(path));
    check.row = row_at_path(&rows, path).cloned();
    if let Some(row) = &check.row {
        check.project = host.project(&row.project_id)?;
    }
    let present = check.from.exists();
    if check.project.is_none() && present {
        check.project = ports.project_of(&check.from)?;
    }
    let all = check.project.as_ref().and_then(|p| list_repo_worktrees(Path::new(&p.path))).unwrap_or_default();
    check.listed = all.into_iter().find(|w| canonical_path(Path::new(&w.path)) == check.from);

    let inside = canonical_roots(manager)?.iter().any(|root| paths::is_inside(&check.from, root));
    let refusal = if inside {
        Some("inside-root")
    } else if !present {
        Some("missing")
    } else if !is_linked_checkout(&check.from) {
        Some("not-linked")
    } else if check.project.is_none() {
        Some("no-project")
    } else if check.listed.is_none() {
        Some("not-listed")
    } else {
        None
    };
    if let Some(refusal) = refusal {
        check.refusals.push(refusal);
        return Ok(check);
    }
    if action == "adopt" {
        // Nothing on disk changes, so a real worktree of a known project is enough.
        if check.row.is_some() {
            check.warnings.push("already-adopted");
        }
        return Ok(check);
    }

    if worktree_has_uncommitted(&check.from, None) != Some(false) {
        check.refusals.push("dirty");
    }
    if may_have_submodules(&check.from) {
        check.refusals.push("submodules");
    }
    if check.listed.as_ref().is_some_and(|l| l.locked) {
        check.refusals.push("locked");
    }
    if ports.live_inside(&check.from).unwrap_or(true) {
        check.refusals.push("live-session");
    }
    if check.row.as_ref().is_some_and(|row| ports.task_active(&row.id).unwrap_or(true)) {
        check.refusals.push("active-task");
    }
    if action == "move" {
        let to = target_of(manager, &check, &rows)?;
        if to.as_deref().is_some_and(|to| !surely_absent(to)) {
            check.refusals.push("target-exists");
        }
        check.to = to;
        // Claude keeps the transcripts per folder: the old ones stay under the old path.
        check.warnings.push("transcripts");
    } else if check.branch().is_some() {
        check.warnings.push("branch-kept");
    } else {
        // The folder may be the only thing that keeps the commits of a detached HEAD.
        let head = HeadStatusRow { abs_path: &check.from, branch_name: None, mode: Mode::Detached };
        let repo = check.project.as_ref().map(|p| Path::new(&p.path));
        if head_status_of_checkout(&head, repo) != BranchState::Merged {
            check.refusals.push("unmerged-commits");
        }
    }
    Ok(check)
}

/// `{root}/{slug}/{name}`, with a name free among the rows and the folders of the project.
fn target_of(manager: &Manager, check: &Check<'_>, rows: &[Worktree]) -> Result<Option<PathBuf>, String> {
    let Some(project) = &check.project else { return Ok(None) };
    let slug_dir = paths::join(&manager.host().root()?, &project.slug);
    let own = check.row.as_ref().map(|r| r.id.as_str());
    let mut taken: HashSet<String> =
        rows.iter().filter(|w| w.project_id == project.id && Some(w.id.as_str()) != own).map(|w| w.name.clone()).collect();
    // No folder yet: it is made at the move.
    if let Ok(entries) = std::fs::read_dir(&slug_dir) {
        taken.extend(entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()));
    }
    let wanted = check.row.as_ref().map_or_else(|| folder_name(&check.from), |r| r.name.clone());
    Ok(Some(slug_dir.join(name_for_adopted(&wanted, |name| taken.contains(name)))))
}

fn new_row(check: &Check<'_>, project: &ProjectRef, name: String, path: &Path) -> NewWorktree {
    let branch = check.branch().map(str::to_owned);
    NewWorktree {
        project_id: project.id.clone(),
        name,
        mode: if branch.is_some() { "reuse" } else { "detached" }.to_owned(),
        base_ref: branch.clone(),
        branch_name: branch,
        abs_path: paths::text(path),
        source: None,
        session_ref: None,
    }
}

fn why_not_stored(error: InsertError) -> String {
    match error {
        InsertError::PathTaken => "another row already has this path".to_owned(),
        InsertError::Other(why) => why,
    }
}

fn adopt(manager: &Manager, check: &Check<'_>, project: &ProjectRef) -> Result<Value, String> {
    if let Some(row) = &check.row {
        return Ok(check.done(None, Some(&row.id)));
    }
    let host = manager.host();
    let name = free_name(&host.worktrees()?, &project.id, &folder_name(&check.from));
    match insert_ready(host, &new_row(check, project, name, &check.from)) {
        Ok(row) => Ok(check.done(None, Some(&row.id))),
        // Somebody adopted it a moment ago: that row is the answer.
        Err(InsertError::PathTaken) => match row_at_path(&host.worktrees()?, &check.from) {
            Some(row) if row.project_id == project.id => Ok(check.done(None, Some(&row.id))),
            _ => Ok(check.failed(why_not_stored(InsertError::PathTaken))),
        },
        Err(error) => Ok(check.failed(why_not_stored(error))),
    }
}

fn said(out: &GitResult, otherwise: &str) -> String {
    let text = [&out.stderr, &out.stdout].into_iter().find(|t| !t.is_empty());
    text.map_or_else(|| otherwise.to_owned(), |t| t.trim().to_owned())
}

fn move_checkout(manager: &Manager, check: &Check<'_>, project: &ProjectRef, to: &Path) -> Result<Value, String> {
    let host = manager.host();
    // Read while nothing has moved: a failure here costs nothing.
    let name = free_name(&host.worktrees()?, &project.id, &folder_name(to));
    let repo = Path::new(&project.path);
    let (from_text, to_text) = (paths::text(&check.from), paths::text(to));
    if let Err(error) = to.parent().map_or(Ok(()), std::fs::create_dir_all) {
        return Ok(check.failed(error.to_string()));
    }
    let relocate = |from: &str, to: &str| run_git(repo, &["worktree", "move", from, to], Vec::new(), LONG);
    let moved = relocate(&from_text, &to_text);
    if !moved.ok() {
        return Ok(check.failed(said(&moved, "git worktree move failed")));
    }
    // Makes the two pointers agree whatever the filesystem did to the path. The list
    // below is the judge, not its exit code.
    git(repo, &["worktree", "repair", &to_text]);

    let put_back = |why: &str| {
        let end = if relocate(&to_text, &from_text).ok() { "was put back" } else { "could not be put back and is at its new path" };
        Ok(check.failed(format!("{why}; the worktree {end}")))
    };
    let real = canonical_path(to);
    let listed = list_repo_worktrees(repo).is_some_and(|all| all.iter().any(|w| canonical_path(Path::new(&w.path)) == real));
    if !listed {
        return put_back("git does not list the worktree at its new path");
    }
    let stored = match &check.row {
        Some(row) => match host.set_path(&row.id, &to_text) {
            Ok(true) => Ok(row.id.clone()),
            Ok(false) => Err("the row could not be updated".to_owned()),
            Err(why) => Err(why),
        },
        None => insert_ready(host, &new_row(check, project, name, to)).map(|row| row.id).map_err(why_not_stored),
    };
    let id = match stored {
        Ok(id) => id,
        Err(why) => return put_back(&why),
    };
    let marker = OwnerMarker {
        worktree_id: id.clone(),
        project_id: project.id.clone(),
        created_at: js::iso_time(js::now_ms()),
        ..OwnerMarker::default()
    };
    write_owner_marker(to, &marker);
    Ok(check.done(Some(to), Some(&id)))
}

fn remove(manager: &Manager, check: &Check<'_>, project: &ProjectRef) -> Result<Value, String> {
    if let Some(row) = &check.row {
        let options = DeleteOptions { delete_branch: Some(false), include_foreign: true, discard: false };
        return match manager.delete(&row.id, options) {
            Ok(true) => Ok(check.done(None, Some(&row.id))),
            Ok(false) => Ok(check.failed("the worktree could not be removed")),
            Err(LifecycleError::Store(why)) => Err(why),
            Err(error) => Ok(check.failed(error.to_string())),
        };
    }
    // No `--force`: git itself refuses a dirty or locked checkout.
    let out = run_git(Path::new(&project.path), &["worktree", "remove", &paths::text(&check.from)], Vec::new(), LONG);
    Ok(if out.ok() { check.done(None, None) } else { check.failed(said(&out, "git worktree remove failed")) })
}

// ---- inside the roots ----

/// Whether it may run, and the root it acts in.
fn check_inside_root<'a>(
    manager: &Manager,
    ports: &dyn RelocatePorts,
    action: &'a str,
    path: &Path,
) -> Result<(Check<'a>, Option<PathBuf>), String> {
    let mut check = Check::new(action, canonical_path(path));
    let roots = canonical_roots(manager)?;
    if action == "restore" {
        let found = roots.into_iter().find_map(|root| find_quarantined(&root, &check.from).map(|q| (root, q.from)));
        let Some((root, to)) = found else {
            check.refusals.push("not-quarantined");
            return Ok((check, None));
        };
        if !surely_absent(&to) {
            check.refusals.push("target-exists");
        }
        check.to = Some(to);
        return Ok((check, Some(root)));
    }
    let root = roots.into_iter().find(|root| slug_and_name(root, &check.from).is_some());
    if root.is_none() {
        check.refusals.push("not-a-ghost");
    } else if surely_absent(&check.from) {
        check.refusals.push("missing");
    } else if !is_loose_folder(manager, &check.from)? {
        check.refusals.push("not-a-ghost");
    } else if ports.live_inside(&check.from).unwrap_or(true) {
        check.refusals.push("live-session");
    }
    Ok((check, root))
}

/// A real folder with no `.git` (nor its parent), no row, and that no project's
/// repository lists.
fn is_loose_folder(manager: &Manager, path: &Path) -> Result<bool, String> {
    let host = manager.host();
    let plain = path.symlink_metadata().is_ok_and(|m| m.is_dir());
    let no_git = surely_absent(&path.join(".git")) && path.parent().is_some_and(|dir| surely_absent(&dir.join(".git")));
    if !plain || !no_git || row_at_path(&host.worktrees()?, path).is_some() {
        return Ok(false);
    }
    let mut asked = HashSet::new();
    for project in host.projects()? {
        let repo = canonical_path(Path::new(&project.path));
        if !asked.insert(repo.clone()) {
            continue;
        }
        let free = match list_repo_worktrees(&repo) {
            Some(all) => !all.iter().any(|w| canonical_path(Path::new(&w.path)) == path),
            // A project that is no repository lists nothing; a repository that does not answer may.
            None => repo.ancestors().all(|dir| surely_absent(&dir.join(".git"))),
        };
        if !free {
            return Ok(false);
        }
    }
    Ok(true)
}

fn run_inside_root(manager: &Manager, ports: &dyn RelocatePorts, action: &str, path: &Path) -> Result<Value, String> {
    let (check, root) = check_inside_root(manager, ports, action, path)?;
    let Some(root) = root.filter(|_| check.ok()) else { return Ok(check.refused()) };
    let (moved, otherwise) = if action == "restore" {
        (restore_quarantined(&root, &check.from), "the folder could not be moved back")
    } else {
        let moved = quarantine_ghost_folder(&root, &check.from, js::now_ms(), true);
        (moved, "the folder changed since the preview and was left where it is")
    };
    Ok(match moved {
        Some(to) => check.done(Some(&to), None),
        None => check.failed(otherwise),
    })
}
