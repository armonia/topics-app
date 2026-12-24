//! `server/services/worktree-register.ts`: the door through which another tool says
//! "I made this checkout", asks where to put one, or says that one is gone.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use topics_server_core::js;
use topics_server_files::paths;

use super::ledger::{forget_folder_owned, mark_folder_owned, surely_absent, write_root_sentinel};
use super::manager::Manager;
use super::naming::is_valid_worktree_name;
use super::owner::{canonical_path, is_worktree_creator, path_key, read_owner_marker, worktree_admin_dir, write_owner_marker, OwnerMarker, OwnerSession};
use super::ready::name_for_adopted;
use crate::api::{git, Worktree};
use crate::ports::{InsertError, LifecyclePorts, NewWorktree, ProjectRef};

const SESSION_FIELD_MAX: usize = 1024;
const INSERT_ATTEMPTS: usize = 3;

type Answer = Result<(u16, Value), String>;

fn refuse(status: u16, why: &str) -> Answer {
    Ok((status, json!({ "error": why })))
}

/// `isAbsoluteServerPath`: on Windows a path from the current drive's root counts too.
fn absolute(value: &Value) -> Option<&str> {
    value.as_str().filter(|p| Path::new(p).has_root())
}

pub(super) fn folder_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// The row of this folder, however its path was spelled when it was stored: a root
/// reached through a link must not give one folder two rows.
pub(super) fn row_at_path<'a>(rows: &'a [Worktree], path: &Path) -> Option<&'a Worktree> {
    rows.iter().find(|w| Path::new(&w.abs_path) == path).or_else(|| {
        let key = path_key(path);
        rows.iter().find(|w| path_key(Path::new(&w.abs_path)) == key)
    })
}

/// A display name no other row of the project has.
pub(super) fn free_name(rows: &[Worktree], project_id: &str, wanted: &str) -> String {
    name_for_adopted(wanted, |name| rows.iter().any(|w| w.project_id == project_id && w.name == name))
}

/// Inserts a row for a checkout that is already on disk.
pub(super) fn insert_ready(host: &dyn LifecyclePorts, new: &NewWorktree) -> Result<Worktree, InsertError> {
    let row = host.insert(new)?;
    match host.set_status(&row.id, "ready", None) {
        Ok(ready) => Ok(ready.unwrap_or(row)),
        Err(why) => {
            // Left `pending`, it would pass for a checkout still being made.
            if let Err(error) = host.remove_row(&row.id) {
                eprintln!("[worktree-register] row {} stays pending: {error}", row.id);
            }
            Err(InsertError::Other(why))
        }
    }
}

/// The current root, then the default one.
fn roots(manager: &Manager) -> Result<Vec<PathBuf>, String> {
    let host = manager.host();
    Ok(vec![host.root()?, host.default_root()])
}

/// The root that holds this path, canonical.
fn root_of(manager: &Manager, path: &Path) -> Result<Option<PathBuf>, String> {
    Ok(roots(manager)?.iter().map(|root| canonical_path(root)).find(|root| paths::is_inside(path, root)))
}

/// `Err(())`: there is a session, and it is not one.
fn clean_session(value: &Value) -> Result<Option<OwnerSession>, ()> {
    if value.is_null() {
        return Ok(None);
    }
    let fits = |text: &str| text.encode_utf16().count() <= SESSION_FIELD_MAX;
    // A control character is refused, not stripped: what was sent is not an id.
    let id = value["id"].as_str().filter(|id| !id.is_empty() && fits(id) && !id.chars().any(|c| c < ' ')).ok_or(())?;
    let transcript = match &value["transcript"] {
        Value::Null => None,
        given => Some(absolute(given).filter(|t| fits(t)).ok_or(())?.to_owned()),
    };
    Ok(Some(OwnerSession { id: id.to_owned(), transcript }))
}

fn branch_fits(branch: &str) -> bool {
    (1..=200).contains(&branch.len()) && branch.bytes().all(|b| b.is_ascii_alphanumeric() || b"_./-".contains(&b))
}

/// The branch checked out there, `None` when HEAD is detached. A git that does not
/// answer is neither.
fn head_branch(path: &Path) -> Result<Option<String>, String> {
    let head = git(path, &["symbolic-ref", "-q", "HEAD"]);
    match head.code {
        0 => Ok(head.stdout.trim().strip_prefix("refs/heads/").map(str::to_owned)),
        1 if head.stderr.trim().is_empty() => Ok(None),
        code => Err(format!("git could not read HEAD of {} (exit {code}): {}", path.display(), head.stderr.trim())),
    }
}

/// The branch was born with this checkout, so the cleanup may delete it with the
/// folder. Any other one was there before and makes a `reuse` row.
fn creator_owns_branch(branch: &str, path: &Path) -> bool {
    branch.strip_prefix("worktree-").is_some_and(|name| name == folder_name(path)) || branch.starts_with("topics/")
}

struct Registration<'a> {
    path: &'a Path,
    in_root: bool,
    project: &'a ProjectRef,
    creator: &'a str,
    session: Option<&'a OwnerSession>,
    name: Option<&'a str>,
}

/// The row of the folder, and whether it was made now. Of two calls for one path the
/// second to insert finds the path taken and reads the row of the first.
fn find_or_insert(host: &dyn LifecyclePorts, asked: &Registration<'_>) -> Result<(Worktree, bool), String> {
    for _ in 0..INSERT_ATTEMPTS {
        let rows = host.worktrees()?;
        if let Some(row) = row_at_path(&rows, asked.path) {
            return Ok((row.clone(), false));
        }
        // Read off the checkout, never taken from the body: removing a `branch` row deletes it.
        let branch = head_branch(asked.path)?;
        let mode = match &branch {
            None => "detached",
            Some(branch) if asked.in_root && creator_owns_branch(branch, asked.path) => "branch",
            Some(_) => "reuse",
        };
        let wanted = asked.name.map_or_else(|| folder_name(asked.path), str::to_owned);
        let new = NewWorktree {
            project_id: asked.project.id.clone(),
            name: free_name(&rows, &asked.project.id, &wanted),
            base_ref: branch.clone(),
            branch_name: branch,
            mode: mode.to_owned(),
            abs_path: paths::text(asked.path),
            source: Some(asked.creator.to_owned()),
            session_ref: asked.session.map(|s| s.transcript.clone().unwrap_or_else(|| s.id.clone())),
        };
        match insert_ready(host, &new) {
            Ok(row) => return Ok((row, true)),
            Err(InsertError::PathTaken) => {}
            Err(InsertError::Other(why)) => return Err(why),
        }
    }
    Err(format!("the path is taken by a row nobody can read: {}", asked.path.display()))
}

/// Idempotent on the path. A repository no project knows gets 202 and nothing is written.
pub fn register_worktree(
    manager: &Manager,
    project_of: &dyn Fn(&Path) -> Result<Option<ProjectRef>, String>,
    machine: &str,
    body: &Value,
) -> Result<(u16, Value), String> {
    let Some(path) = absolute(&body["path"]) else { return refuse(400, "path must be an absolute path") };
    let Some(creator) = body["creator"].as_str().filter(|c| is_worktree_creator(c) && *c != "topics") else {
        return refuse(400, "creator must name the tool that made the worktree (not topics)");
    };
    let Ok(session) = clean_session(&body["session"]) else {
        return refuse(400, "session must be {id, transcript?} with an absolute transcript path");
    };
    // Checked for shape only.
    let branch = &body["branch"];
    if !branch.is_null() && !branch.as_str().is_some_and(branch_fits) {
        return refuse(400, "branch contains invalid characters");
    }

    let path = canonical_path(Path::new(path));
    let root = root_of(manager, &path)?;
    let in_root = root.is_some();
    let Some(project) = project_of(&path)? else {
        return Ok((202, json!({ "class": "inventory", "inRoot": in_root })));
    };
    if worktree_admin_dir(&path).is_none() {
        return refuse(400, "path is not a linked worktree (a main checkout is never registered)");
    }

    let name = body["name"].as_str().filter(|n| is_valid_worktree_name(n));
    let asked = Registration { path: &path, in_root, project: &project, creator, session: session.as_ref(), name };
    let (row, created) = find_or_insert(manager.host(), &asked)?;
    if row.project_id != project.id {
        return refuse(409, "the path already belongs to another project");
    }

    // Outside the roots the folder is not ours to mark.
    if let Some(root) = root {
        if write_root_sentinel(&root) {
            mark_folder_owned(&root, &path, &row.id, &project.id);
        }
        let prior = read_owner_marker(&path).unwrap_or_default();
        let marker = OwnerMarker {
            worktree_id: row.id.clone(),
            project_id: project.id.clone(),
            created_at: if prior.created_at.is_empty() { js::iso_time(js::now_ms()) } else { prior.created_at },
            creator: prior.creator.filter(|c| c != "topics").or_else(|| Some(creator.to_owned())),
            session: session.or(prior.session),
            machine: prior.machine.or_else(|| Some(machine.to_owned())),
        };
        write_owner_marker(&path, &marker);
    }
    let class = if in_root { "tracked" } else { "foreign" };
    Ok((200, json!({ "id": row.id, "class": class, "inRoot": in_root, "created": created })))
}

/// `[^a-z0-9-]+` becomes a dash, and none stays at the ends.
fn slug_of(folder: &str) -> String {
    let lower = folder.to_lowercase();
    let plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-';
    let parts: Vec<&str> = lower.split(|c: char| !plain(c)).filter(|p| !p.is_empty()).collect();
    let slug = parts.join("-");
    let slug = slug.trim_matches('-');
    if slug.is_empty() { "repo".to_owned() } else { slug.to_owned() }
}

/// Where a creator puts a checkout of `repo`: `{root}/{slug}/...`.
pub fn placement_for(
    manager: &Manager,
    project_of: &dyn Fn(&Path) -> Result<Option<ProjectRef>, String>,
    repo: Option<&str>,
) -> Result<(u16, Value), String> {
    let Some(repo) = repo.filter(|r| Path::new(r).has_root()) else { return refuse(400, "repo must be an absolute path") };
    let separators = ['/', '\\'];
    // The hook sends git's common dir (`<repo>/.git`): the repository is its parent.
    let trimmed = repo.trim_end_matches(separators);
    let dir = trimmed.strip_suffix(".git").and_then(|d| d.strip_suffix(separators)).unwrap_or(trimmed);
    // An empty path would be read as the folder the server runs in.
    let dir = if dir.is_empty() { "/" } else { dir };
    let project = project_of(Path::new(dir))?;
    let folder = dir.rsplit(separators).find(|part| !part.is_empty()).unwrap_or_default();
    let known = project.as_ref().map(|p| p.slug.clone()).filter(|slug| !slug.is_empty());
    let root = paths::text(&manager.host().root()?);
    Ok((200, json!({ "root": root, "slug": known.unwrap_or_else(|| slug_of(folder)), "projectId": project.map(|p| p.id) })))
}

/// Forgets the row of a checkout whose folder is gone. An unknown path is nothing to do.
pub fn forget_worktree(manager: &Manager, path: &Value) -> Result<(u16, Value), String> {
    let Some(path) = absolute(path) else { return refuse(400, "path must be an absolute path") };
    let path = canonical_path(Path::new(path));
    let host = manager.host();
    let rows = host.worktrees()?;
    let Some(row) = row_at_path(&rows, &path) else { return Ok((200, json!({ "removed": false, "id": null }))) };
    // Topics' own delete also handles the branch and the card.
    if row.source.as_deref().unwrap_or("topics") == "topics" {
        return refuse(409, "a worktree Topics made is removed by Topics, not unregistered");
    }
    if !surely_absent(&path) {
        return refuse(409, "the folder is still there: remove it first, or let the GC judge it");
    }
    let root = root_of(manager, &path)?;
    let removed = host.remove_row(&row.id)?;
    if let Some(root) = root {
        forget_folder_owned(&root, &path);
    }
    Ok((200, json!({ "removed": removed, "id": row.id })))
}
