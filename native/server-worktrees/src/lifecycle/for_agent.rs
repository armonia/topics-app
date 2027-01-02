//! `server/services/worktree-for-agent.ts`: a checkout of its own for an agent.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_files::paths;

use super::{CreateWorktree, WorktreeError, WorktreeManager};
use crate::api::{git, Worktree};
use crate::branches::unrelated_origin;
use crate::cleanup::Mode;
use crate::ports::BaseRef;

/// Holds the caches every worktree of a project shares.
pub const CACHE_FOLDER: &str = "_cache";

/// A ceiling against an install that hangs, not an estimate: `TOPICS_WORKTREE_READY_MS`, at least a minute.
pub fn worktree_ready_timeout() -> Duration {
    let asked = std::env::var("TOPICS_WORKTREE_READY_MS").ok().and_then(|v| v.trim().parse::<f64>().ok());
    let ms = asked.filter(|ms| ms.is_finite() && *ms != 0.0).unwrap_or(600_000.0);
    Duration::from_millis(ms.max(60_000.0) as u64)
}

fn wait_ready(manager: &WorktreeManager, made: &Worktree, timeout: Duration) -> Result<Worktree, String> {
    let row = manager.await_materialisation(&made.id, timeout).map_err(|e| e.to_string())?;
    if row.status == "ready" {
        return Ok(row);
    }
    let why = row.error_message.filter(|m| !m.is_empty()).map(|m| format!(" {m}")).unwrap_or_default();
    Err(format!("worktree {}: {}{why}", made.id, row.status))
}

/// `origin/<branch>` fetched now, or the ref a bundle brought. No fallback: born
/// from anywhere else, the worktree would redo the work of that branch.
fn branch_base_ref(manager: &WorktreeManager, repo: Option<&str>, branch: &str) -> Result<BaseRef, String> {
    let repo = repo.filter(|r| !r.is_empty()).ok_or_else(|| format!("base branch '{branch}': the project has no repo path"))?;
    let found = |base_ref| Ok(BaseRef { base_ref, fallback: false, reason: String::new() });
    let carried = manager.ports.carried_ref(branch);
    if git(Path::new(repo), &["rev-parse", "--verify", "--quiet", &carried]).ok() {
        return found(carried);
    }
    match manager.ports.fetch_remote_base(Path::new(repo), branch) {
        (Some(reference), error) if error.is_empty() => found(reference),
        (_, error) if error.is_empty() => Err(format!("base branch '{branch}' is not on origin")),
        (_, error) => Err(format!("base branch '{branch}' is not on origin ({error})")),
    }
}

/// A new branch worktree, ready: from `base_branch`, else from the published main.
/// `warn` hears why the base is not the expected one.
pub fn create_agent_worktree(
    manager: &Arc<WorktreeManager>,
    project_id: &str,
    timeout: Duration,
    base_branch: Option<&str>,
    published_only: bool,
    warn: &dyn Fn(&str),
) -> Result<String, WorktreeError> {
    let project = manager.ports.project(project_id);
    let repo = project.as_ref().map(|p| p.path.as_str());
    let base = match base_branch.filter(|b| !b.is_empty()) {
        Some(branch) => branch_base_ref(manager, repo, branch).map_err(WorktreeError::Other)?,
        None => manager.ports.base_ref(repo.map(Path::new), published_only),
    };
    if !base.reason.is_empty() {
        warn(&if base.fallback { format!("{}: the worktree starts from HEAD", base.reason) } else { base.reason });
    }
    let input = CreateWorktree { project_id: project_id.to_owned(), name: None, mode: Mode::Branch, base_ref: base.base_ref, resume_branch: None };
    let made = manager.create(input)?;
    wait_ready(manager, &made, timeout).map(|row| row.id).map_err(WorktreeError::Other)
}

#[derive(Debug, Clone, PartialEq)]
pub struct Revived {
    pub worktree_id: String,
    /// The files that stopped the merge of the base; empty when there was none.
    pub merge_conflict: Vec<String>,
}

/// A new folder on the branch a card already has, with `origin/<base>` merged in.
/// A conflict is undone, and the undoing is checked.
pub fn revive_agent_worktree(manager: &Arc<WorktreeManager>, project_id: &str, branch: &str, timeout: Duration, base_branch: &str) -> Result<Revived, WorktreeError> {
    let local_only = manager.ports.project(project_id).is_some_and(|p| unrelated_origin(Path::new(&p.path), base_branch));
    let base = if local_only { base_branch.to_owned() } else { format!("origin/{base_branch}") };
    let named = |name: Option<&str>| CreateWorktree {
        project_id: project_id.to_owned(),
        name: name.map(str::to_owned),
        mode: Mode::Branch,
        base_ref: base.clone(),
        resume_branch: Some(branch.to_owned()),
    };
    let own = branch.strip_prefix("topics/").unwrap_or(branch);
    // The name may be taken or not valid: then a generated one.
    let made = manager.create(named(Some(own))).or_else(|_| manager.create(named(None)))?;
    let row = wait_ready(manager, &made, timeout).map_err(WorktreeError::Other)?;
    let folder = Path::new(&row.abs_path);
    let mut revived = Revived { worktree_id: row.id.clone(), merge_conflict: Vec::new() };
    if git(folder, &["merge-base", "--is-ancestor", &base, "HEAD"]).code != 1 || git(folder, &["merge", "--no-edit", &base]).ok() {
        return Ok(revived);
    }
    let unmerged = git(folder, &["diff", "--name-only", "--diff-filter=U"]);
    revived.merge_conflict = unmerged.stdout.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_owned).collect();
    if revived.merge_conflict.is_empty() {
        revived.merge_conflict.push("(merge non riuscito, file non leggibili)".into());
    }
    if !git(folder, &["merge", "--abort"]).ok() {
        git(folder, &["reset", "--merge"]);
    }
    if git(folder, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).ok() {
        return Err(WorktreeError::Other(format!("merge of {base} into {branch} could not be aborted in {}", row.abs_path)));
    }
    Ok(revived)
}

/// The project of the first folder somebody owns: the folder asked for, the
/// parent's, the topic's. A worktree answers with the project of its row.
pub fn resolve_agent_project(
    candidates: [Option<&str>; 3],
    project_at: impl Fn(&str) -> Option<String>,
    worktree_project_at: impl Fn(&str) -> Option<String>,
) -> Result<String, String> {
    let tried: Vec<&str> = candidates.into_iter().flatten().filter(|c| !c.is_empty()).collect();
    tried.iter().find_map(|dir| project_at(dir).or_else(|| worktree_project_at(dir))).ok_or_else(|| {
        let place = if tried.is_empty() { "no known directory".to_owned() } else { tried.join(", ") };
        format!("isolation 'worktree': no project owns {place}")
    })
}

/// How the worktrees of a project build with cargo.
#[derive(Debug, Clone, Serialize)]
pub struct CargoRoots {
    /// The setting `cargo_target` is `shared`.
    pub shared: bool,
    pub root: PathBuf,
    pub default_root: PathBuf,
}

/// The one `CARGO_TARGET_DIR` of a project, `{root}/_cache/cargo/{slug}`.
pub fn cargo_target_dir(roots: &CargoRoots, slug: &str) -> Option<PathBuf> {
    if !roots.shared || !slug.bytes().any(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    let safe = |c: char| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '-' };
    Some(roots.root.join(CACHE_FOLDER).join("cargo").join(slug.chars().map(safe).collect::<String>()))
}

/// Read from the files of git, with no process: this runs at every start of an agent.
fn git_common_dir(dir: &Path) -> Option<PathBuf> {
    let dot_git = dir.join(".git");
    if dot_git.is_dir() {
        return paths::real(&dot_git).ok();
    }
    let admin = super::worktree_admin_dir(dir)?;
    let common = std::fs::read_to_string(admin.join("commondir")).ok()?;
    paths::real(&admin.join(common.trim())).ok()
}

fn slug_of_repository(db: &Connection, dir: &Path) -> rusqlite::Result<Option<String>> {
    let Some(common) = git_common_dir(dir) else { return Ok(None) };
    let mut query = db.prepare("SELECT slug, path FROM projects WHERE archived = 0")?;
    let rows = query.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
    for row in rows {
        let (slug, path) = row?;
        if !path.is_empty() && !slug.is_empty() && git_common_dir(Path::new(&path)).as_ref() == Some(&common) {
            return Ok(Some(slug));
        }
    }
    Ok(None)
}

/// A `RUSTC_WORKSPACE_WRAPPER` that only runs the compiler, at a path of this
/// copy alone: cargo hashes that path into the artifacts of the project's own
/// crates. Without it a crate has the same fingerprint in every copy, cargo
/// compares dates, and a test may run on the code another copy just built. It
/// sits in git's folder of the worktree, out of the status and of `cargo clean`,
/// and goes with it.
#[cfg(unix)]
fn rustc_of_this_copy(dir: &Path) -> Option<PathBuf> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    const SCRIPT: &str = "#!/bin/sh\nexec \"$@\"\n";
    let dot_git = dir.join(".git");
    let admin = if dot_git.is_dir() { dot_git } else { super::worktree_admin_dir(dir).filter(|admin| admin.is_dir())? };
    let folder = admin.join("topics-cargo");
    let wrapper = folder.join("rustc");
    // Cargo probes the compiler again when the file is newer: written once.
    if std::fs::read_to_string(&wrapper).is_ok_and(|text| text == SCRIPT) {
        return Some(wrapper);
    }
    std::fs::create_dir_all(&folder).ok()?;
    let draft = folder.join(format!("rustc.{}.{:?}.tmp", std::process::id(), std::thread::current().id()));
    let mut file = std::fs::OpenOptions::new().create(true).write(true).truncate(true).mode(0o755).open(&draft).ok()?;
    file.write_all(SCRIPT.as_bytes()).ok()?;
    drop(file);
    std::fs::rename(&draft, &wrapper).ok()?;
    Some(wrapper)
}

/// Windows starts only a real executable there: each copy builds in its own folder.
#[cfg(not(unix))]
fn rustc_of_this_copy(_: &Path) -> Option<PathBuf> {
    None
}

/// What the agent behind a session builds with, when it works in a worktree
/// under one of the roots: the folder its project shares, never without the mark
/// that keeps its own code apart. No incremental builds there: their state is
/// another copy of the project's crates for each working copy, more than half of
/// the folder when it was measured, and it only helps who builds the same copy
/// over and over. `None` on any failure: a slower first build, never a lost session.
pub fn worktree_cargo_env(db: &Connection, session_key: &str, roots: &CargoRoots) -> Option<[(&'static str, OsString); 3]> {
    let env = |dir: &str, slug: &str| {
        let target = cargo_target_dir(roots, slug)?;
        let mark = rustc_of_this_copy(Path::new(dir))?;
        Some([("CARGO_TARGET_DIR", target.into()), ("RUSTC_WORKSPACE_WRAPPER", mark.into()), ("CARGO_INCREMENTAL", "0".into())])
    };
    let ours = |dir: &str| paths::is_inside(Path::new(dir), &roots.root) || paths::is_inside(Path::new(dir), &roots.default_root);
    let row = db
        .query_row(
            "SELECT w.abs_path, p.slug FROM topics t JOIN worktrees w ON w.id = t.worktree_id JOIN projects p ON p.id = w.project_id
              WHERE t.session_key = ? LIMIT 1",
            [session_key],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .ok()?;
    if let Some((path, slug)) = row.filter(|(path, slug)| !path.is_empty() && !slug.is_empty()) {
        return if ours(&path) { env(&path, &slug) } else { None };
    }
    // A plain `git worktree add` has no row: the folder of the topic says which repository.
    let folder: Option<String> = db.query_row("SELECT project_path FROM topics WHERE session_key = ? LIMIT 1", [session_key], |row| row.get(0)).ok()?;
    let folder = folder.filter(|dir| !dir.is_empty() && ours(dir))?;
    env(&folder, &slug_of_repository(db, Path::new(&folder)).ok()??)
}
