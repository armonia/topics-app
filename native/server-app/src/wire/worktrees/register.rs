//! `worktree-register.ts`: a worktree another tool made gets its row, and a
//! creator is told where to put one. Blocks: call it off the async threads.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Value};
use topics_server_core::{js, paths};
use topics_server_worktrees::api::{self as wt, NewWorktree, WorktreeError, WorktreeManager, WorktreePatch};

/// `WORKTREE_CREATORS` without `topics`, which may not register itself.
const OTHER_CREATORS: [&str; 7] = ["claude-code", "claude-desktop", "codex", "jcode", "muse", "workflow", "adopted"];

/// Lookup and insert run alone: two calls for one path cannot both insert.
static ROWS: Mutex<()> = Mutex::new(());

pub struct Answer {
    pub status: u16,
    pub body: Value,
    /// The row just made, for `worktree:new`.
    pub created: Option<Value>,
}

fn answer(status: u16, body: Value) -> Answer {
    Answer { status, body, created: None }
}

fn refused(status: u16, why: &str) -> Answer {
    answer(status, json!({ "error": why }))
}

pub fn absolute(value: &Value) -> Option<&str> {
    value.as_str().filter(|p| Path::new(p).is_absolute())
}

fn branch_fits(b: &str) -> bool {
    (1..=200).contains(&b.len()) && b.bytes().all(|c| c.is_ascii_alphanumeric() || b"_./-".contains(&c))
}

/// The shape checks, before anything is asked of the disk.
pub fn shape_refusal(body: &Value) -> Option<&'static str> {
    if absolute(&body["path"]).is_none() {
        return Some("path must be an absolute path");
    }
    if !body["creator"].as_str().is_some_and(|c| OTHER_CREATORS.contains(&c)) {
        return Some("creator must name the tool that made the worktree (not topics)");
    }
    let session = &body["session"];
    if !session.is_null() {
        let id_fits = session["id"].as_str().is_some_and(|id| !id.is_empty() && id.encode_utf16().count() <= 1024 && !id.chars().any(|c| c < ' '));
        let transcript = &session["transcript"];
        let transcript_fits = transcript.is_null() || absolute(transcript).is_some_and(|t| t.encode_utf16().count() <= 1024);
        if !id_fits || !transcript_fits {
            return Some("session must be {id, transcript?} with an absolute transcript path");
        }
    }
    let branch = &body["branch"];
    (!branch.is_null() && !branch.as_str().is_some_and(branch_fits)).then_some("branch contains invalid characters")
}

/// The root that holds this path, canonical.
fn root_of(manager: &WorktreeManager, path: &Path) -> Option<PathBuf> {
    manager.registration_roots().iter().map(wt::canonical_path).find(|root| paths::is_inside(path, root))
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Idempotent on the path. `body` has passed [`shape_refusal`].
pub fn register(manager: &WorktreeManager, body: &Value, machine: &str) -> Result<Answer, WorktreeError> {
    let Some(path) = absolute(&body["path"]) else { return Ok(refused(400, "path must be an absolute path")) };
    let creator = body["creator"].as_str().unwrap_or_default().to_owned();
    let path = wt::canonical_path(path);
    let text = paths::text(&path);
    let root = root_of(manager, &path);
    let in_root = root.is_some();
    // An unknown repository: an inventory answer, and nothing written anywhere.
    let Some(project) = manager.registration_project(&path) else { return Ok(answer(202, json!({ "class": "inventory", "inRoot": in_root }))) };
    if !path.exists() || wt::worktree_admin_dir(&path).is_none() {
        return Ok(refused(400, "path is not a linked worktree (a main checkout is never registered)"));
    }
    // Read off the checkout, never taken from the body: a `branch` row's removal deletes it.
    let branch = wt::head_branch(&path);
    let session = body["session"]["id"].as_str().map(|id| wt::OwnerSession { id: id.to_owned(), transcript: body["session"]["transcript"].as_str().map(str::to_owned) });

    let _alone = ROWS.lock().unwrap_or_else(|p| p.into_inner());
    let mut existing = manager.store.get_by_abs_path(&text)?;
    if existing.is_none() && cfg!(windows) {
        let key = wt::path_key(&path);
        existing = manager.store.list(None, None)?.into_iter().find(|row| wt::path_key(&row.abs_path) == key);
    }
    if existing.as_ref().is_some_and(|row| row.project_id != project.id) {
        return Ok(refused(409, "the path already belongs to another project"));
    }
    let mut created = None;
    let id = match existing {
        Some(row) => row.id,
        None => {
            let folder = file_name(&path);
            // The branch was born with this checkout, so it may go with the folder.
            let owns = |b: &str| *b == format!("worktree-{folder}") || b.starts_with("topics/");
            let mode = match branch.as_deref() {
                None => wt::Mode::Detached,
                Some(b) if in_root && owns(b) => wt::Mode::Branch,
                Some(_) => wt::Mode::Reuse,
            };
            let wanted = body["name"].as_str().filter(|n| wt::is_valid_worktree_name(n)).unwrap_or(&folder);
            let row = manager.store.create(NewWorktree {
                project_id: project.id.clone(),
                name: wt::name_for_adopted(wanted, &manager.store.names_for_project(&project.id)?),
                branch_name: branch.clone(),
                base_ref: branch,
                mode,
                abs_path: text,
                source: Some(creator.clone()),
                session_ref: session.as_ref().map(|s| s.transcript.clone().unwrap_or_else(|| s.id.clone())),
            })?;
            let patch = WorktreePatch { status: Some("ready"), ..WorktreePatch::default() };
            created = manager.store.update(&row.id, patch)?.map(|row| json!(row));
            row.id
        }
    };

    // Inside the root the markers are written or completed; outside the folder is not ours to mark.
    if let Some(root) = root {
        let now = js::now_ms();
        if wt::write_root_sentinel(&root, now) {
            wt::mark_folder_owned(&root, &path, Some(&id), Some(&project.id), now);
        }
        let prior = wt::read_owner_marker(&path);
        let had = |pick: fn(&wt::OwnerMarker) -> Option<String>| prior.as_ref().and_then(pick).filter(|s| !s.is_empty());
        let marker = wt::OwnerMarker {
            worktree_id: id.clone(),
            project_id: project.id.clone(),
            created_at: had(|m| Some(m.created_at.clone())).unwrap_or_else(|| js::iso_time(now)),
            creator: Some(had(|m| m.creator.clone()).filter(|c| c != "topics").unwrap_or(creator)),
            session: session.or_else(|| prior.as_ref().and_then(|m| m.session.clone())),
            machine: Some(had(|m| m.machine.clone()).unwrap_or_else(|| machine.to_owned())),
        };
        wt::write_owner_marker(&path, &marker);
    }
    let class = if in_root { "tracked" } else { "foreign" };
    let body = json!({ "id": id, "class": class, "inRoot": in_root, "created": created.is_some() });
    Ok(Answer { status: 200, body, created })
}

/// `{root}/{slug}/…` for a repository, and the project when one is known.
pub fn placement_for(manager: &WorktreeManager, repo: &str) -> Value {
    // The hook sends git's common dir (`<repo>/.git`): the repository is its parent.
    let trimmed = repo.trim_end_matches(['\\', '/']);
    let dir = trimmed.strip_suffix("/.git").or_else(|| trimmed.strip_suffix("\\.git")).unwrap_or(trimmed);
    let project = manager.registration_project(Path::new(dir));
    let slug = project.as_ref().map(|p| p.slug.clone()).filter(|s| !s.is_empty()).unwrap_or_else(|| slug_of(dir));
    json!({ "root": first_root(manager), "slug": slug, "projectId": project.map(|p| p.id) })
}

/// `None` when no project has this slug or id.
pub fn placement_of_project(manager: &WorktreeManager, reference: &str) -> Option<Value> {
    let project = manager.project_by_ref(reference)?;
    Some(json!({ "root": first_root(manager), "slug": project.slug, "projectId": project.id, "repo": project.path }))
}

fn first_root(manager: &WorktreeManager) -> String {
    manager.registration_roots().first().map(|r| r.to_string_lossy().into_owned()).unwrap_or_default()
}

fn slug_of(dir: &str) -> String {
    let base = dir.replace('\\', "/");
    let base = base.rsplit('/').next().unwrap_or_default().to_lowercase();
    let mut slug = String::new();
    for c in base.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' {
            slug.push(c);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = slug.trim_matches('-');
    if slug.is_empty() { "repo".into() } else { slug.to_owned() }
}
