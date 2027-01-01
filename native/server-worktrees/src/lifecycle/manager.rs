//! `server/services/worktree-manager.ts`, `worktree-name-taken.ts` and
//! `archived-worktree.ts`: makes, deletes and brings back checkouts.
//! Everything here blocks: call it from `spawn_blocking` or a thread of its own.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;
use topics_server_core::worktree_birth;
use topics_server_files::paths;

use super::owner::{forget_gone_checkout, list_repo_worktrees, mark_owned, path_key, read_lock_off_disk, unlock_owned, worktree_admin_dir};
use super::platform::{io_means_alive, removal_means_alive, worktree_git_args};
use super::provision::{install_worktree_deps, provision_tauri_sidecars, INSTALL_TIMEOUT};
use super::queue::{lock, SerialQueue};
use super::ready::{copy_worktree_includes, read_worktree_project_config, run_worktree_command, worktree_port, SetupResult, SetupStatus};
use super::{generate_worktree_name, is_valid_worktree_name, NewWorktree, WorktreeError, WorktreePatch, WorktreeStore};
use crate::api::{git, run_git, GitResult, Worktree, LONG};
use crate::branches::{guard_branch_delete, worktree_has_uncommitted, BranchCustody};
use crate::cleanup::{is_worktree_junk, salvage_row, to_trash, Mode, TrashDoor};
use crate::ports::LifecyclePorts;

type Result<T> = std::result::Result<T, WorktreeError>;

const RM_ATTEMPTS: usize = 3;
const RM_RETRY: Duration = Duration::from_millis(500);
/// How long a script of the worktree gets to stop, and its port to be free again.
const EVICT_GRACE: Duration = Duration::from_secs(2);
/// A creation waiting its turn is given up after this many timeouts in which no
/// other creation of its project began: whatever holds the line is stuck.
const STALLED_LINE: u32 = 3;
/// What a creation given up before it began says; the dispatcher knows it by
/// these words and charges the card no attempt for it.
pub const NEVER_STARTED: &str = "never started: the line of creations is stuck";

/// The creations this process has not settled yet.
#[derive(Default)]
struct Builds {
    /// Row id to its project and to when its build began; `None` while in line.
    pending: HashMap<String, (String, Option<Instant>)>,
    /// When the last build of each project began.
    last_began: HashMap<String, Instant>,
}

#[derive(Debug, Clone)]
pub struct CreateWorktree {
    pub project_id: String,
    /// Generated when missing.
    pub name: Option<String>,
    pub mode: Mode,
    /// What to fork from (`branch`), to check out (`reuse`) or to detach at (`detached`).
    pub base_ref: String,
    /// Mode `branch`: this existing branch instead of a new `topics/<name>`.
    pub resume_branch: Option<String>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct DeleteWorktree {
    /// `None`: only the branch of a worktree in mode `branch`.
    pub delete_branch: Option<bool>,
    /// Remove also a folder outside the roots, with no `--force`.
    pub include_foreign: bool,
    /// A person threw it away: no guard over uncommitted work.
    pub discard: bool,
}

pub struct WorktreeManager {
    pub store: WorktreeStore,
    pub ports: Arc<dyn LifecyclePorts>,
    projects: Arc<SerialQueue>,
    restores: Arc<SerialQueue>,
    builds: Mutex<Builds>,
    archiving: Mutex<HashSet<String>>,
    setups: Mutex<HashMap<String, SetupResult>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorktreeSource {
    Ok,
    NoGit,
    /// `.git` is a file: the folder is itself a worktree.
    Nested,
}

/// May `git worktree add` run from this project?
pub fn classify_worktree_source(project: &Path) -> WorktreeSource {
    let dot_git = project.join(".git");
    if dot_git.is_file() {
        WorktreeSource::Nested
    } else if dot_git.exists() {
        WorktreeSource::Ok
    } else {
        WorktreeSource::NoGit
    }
}

/// The gate of the timed cleanup taking a folder itself: `None` when it is gone,
/// else why it stayed.
pub type TakeFolder<'a> = Option<&'a dyn Fn() -> Option<String>>;

/// Tool leftovers out of a folder about to go, so that git can be asked to remove
/// it WITHOUT `--force`: forced, it would also take a file written a moment
/// before. Only untracked paths git itself lists.
fn drop_worktree_junk(folder: &Path) {
    let out = git(folder, &["status", "--porcelain=v1", "--untracked-files=all", "-z"]);
    if !out.ok() {
        return;
    }
    for path in out.stdout.split('\0').filter_map(|entry| entry.strip_prefix("?? ")) {
        if is_worktree_junk(path) {
            let _ = std::fs::remove_file(folder.join(path));
        }
    }
}

/// Runs a removal that lifts the lock on its way, and puts the lock back with the
/// reason it had when the folder is still there at the end: refused by the Trash,
/// by git, or kept by a question asked too late. Without it a kept folder would
/// stay open to the next `git worktree prune` or to anybody's `remove`.
fn keeping_lock<T>(repo: Option<&Path>, folder: &Path, log: &dyn Fn(&str), work: impl FnOnce() -> T) -> T {
    let before = read_lock_off_disk(folder).filter(|lock| lock.locked);
    let done = work();
    if let (Some(repo), Some(before)) = (repo, before) {
        if folder.exists() && read_lock_off_disk(folder).is_some_and(|now| !now.locked) {
            let path = folder.to_string_lossy();
            let mut args = vec!["worktree", "lock"];
            if let Some(reason) = before.lock_reason.as_deref() {
                args.extend(["--reason", reason]);
            }
            args.push(&path);
            let out = git(repo, &args);
            if !out.ok() {
                log(&format!("the lock of {path} could not be put back: {}", out.stderr.trim()));
            }
        }
    }
    done
}

/// A git command that has to succeed.
fn must(cwd: &Path, args: &[&str]) -> Result<GitResult> {
    let out = run_git(cwd, args, Vec::new(), LONG);
    if out.ok() {
        return Ok(out);
    }
    let message = format!("git {} failed (exit {})", args.first().unwrap_or(&"?"), out.code);
    Err(WorktreeError::Operation { message, stderr: out.stderr.trim().to_owned(), code: Some(out.code) })
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// `<common-dir>/git-crypt` when the repository uses git-crypt.
fn git_crypt_dir(project: &Path) -> Option<PathBuf> {
    let common = must(project, &["rev-parse", "--git-common-dir"]).ok()?;
    Some(project.join(common.stdout.trim()).join("git-crypt")).filter(|dir| dir.exists())
}

/// `git worktree add`, by the turn host when there is one (`worktree_birth`,
/// which handles git-crypt too). Without it: the checkout of a git-crypt
/// repository needs the key in the git dir of the worktree first, or its filter
/// fails.
fn add_worktree(project: &Path, path: &str, add: &[&str]) -> Result<()> {
    if let Some(born) = worktree_birth::by_turn_host(project, Path::new(path), add) {
        if born.code == 0 {
            return Ok(());
        }
        let message = format!("git worktree failed (exit {})", born.code);
        return Err(WorktreeError::Operation { message, stderr: born.stderr.trim().to_owned(), code: Some(born.code) });
    }
    let with = |first: &[&'static str]| must(project, &worktree_git_args(&[first, add].concat(), cfg!(windows)));
    let Some(key) = git_crypt_dir(project) else { return with(&["worktree", "add"]).map(|_| ()) };
    with(&["worktree", "add", "--no-checkout"])?;
    let folder = Path::new(path);
    let check_out = || -> Result<()> {
        let git_dir = folder.join(must(folder, &["rev-parse", "--git-dir"])?.stdout.trim());
        // A copy: on Windows `worktree remove` follows a junction and deletes the real key.
        if !git_dir.join("git-crypt").exists() {
            copy_dir(&key, &git_dir.join("git-crypt"))?;
        }
        must(folder, &["reset", "--hard", "--quiet"]).map(|_| ())
    };
    check_out().inspect_err(|_| {
        // Nothing half made stays, the branch `-b` just made included.
        let _ = must(project, &["worktree", "remove", "--force", path]);
        let _ = must(project, &["worktree", "prune"]);
        if let ["-b", branch, ..] = add {
            let _ = must(project, &["branch", "-D", branch]);
        }
    })
}

/// Puts a checkout back where it was, on its branch or on its commit.
fn restore_checkout(repo: &Path, path: &str, reference: &str) -> Result<()> {
    let branch = reference.strip_prefix("refs/heads/");
    let folder = Path::new(path);
    if folder.exists() {
        // A crash before git removed it leaves the original in place. The first entry is the main checkout.
        let listed = list_repo_worktrees(repo).unwrap_or_default();
        let entry = listed.iter().skip(1).find(|w| path_key(&w.path) == path_key(path));
        let original = worktree_admin_dir(folder).is_some()
            && entry.is_some_and(|w| {
                !w.prunable && if branch.is_some() { w.branch.as_deref() == branch } else { w.detached && w.head.as_deref() == Some(reference) }
            });
        return if original { Ok(()) } else { Err(WorktreeError::Other("The original worktree path is occupied.".into())) };
    }
    match branch {
        Some(_) if !git(repo, &["show-ref", "--verify", reference]).ok() => {
            Err(WorktreeError::Other("The original worktree branch is unavailable.".into()))
        }
        Some(branch) => add_worktree(repo, path, &["--", path, branch]),
        None => add_worktree(repo, path, &["--detach", "--", path, reference]),
    }
}

/// A new name that is no worktree's, no card's branch and no branch of the
/// repository: a name drawn twice once cost a live branch.
fn free_worktree_name(ports: &dyn LifecyclePorts, repo: &Path, existing: &HashSet<String>) -> String {
    let listed = git(repo, &["for-each-ref", "--format=%(refname)", "refs/heads/topics/", "refs/remotes/origin/topics/"]);
    let refs: HashSet<&str> = if listed.ok() { listed.stdout.lines().map(str::trim).collect() } else { HashSet::new() };
    generate_worktree_name(|name| {
        let branch = format!("topics/{name}");
        existing.contains(name)
            || refs.contains(format!("refs/heads/{branch}").as_str())
            || refs.contains(format!("refs/remotes/origin/{branch}").as_str())
            || ports.branch_of_a_card(&branch)
    })
}

/// A checkout being taken away with its ref kept, so the chat can come back.
/// Until it is dropped the checkout cannot be restored.
pub struct ArchivedRemoval {
    manager: Arc<WorktreeManager>,
    id: String,
}

impl ArchivedRemoval {
    /// The ref goes when the checkout stayed. Dropped without an answer it is
    /// kept: a restore accepts a checkout still in place.
    pub fn finish(self, removed: bool) -> Result<()> {
        if removed { Ok(()) } else { self.manager.store.set_archived_ref(&self.id, None) }
    }
}

impl Drop for ArchivedRemoval {
    fn drop(&mut self) {
        lock(&self.manager.archiving).remove(&self.id);
    }
}

impl WorktreeManager {
    pub fn new(store: WorktreeStore, ports: Arc<dyn LifecyclePorts>) -> Arc<Self> {
        Arc::new(WorktreeManager {
            store,
            ports,
            projects: Arc::default(),
            restores: Arc::default(),
            builds: Mutex::default(),
            archiving: Mutex::default(),
            setups: Mutex::default(),
        })
    }

    fn log(&self, message: &str) {
        self.ports.log(&format!("[WorktreeManager] {message}"));
    }

    fn pick_name(&self, project_id: &str, repo: &Path, requested: Option<String>) -> Result<String> {
        match requested {
            Some(name) if is_valid_worktree_name(&name) => Ok(name),
            Some(_) => Err(WorktreeError::Refused("Invalid worktree name: must match /^[a-z][a-z0-9-]{0,63}$/".into())),
            None => Ok(free_worktree_name(&*self.ports, repo, &self.store.names_for_project(project_id)?)),
        }
    }

    /// Returns the row in `pending`; git and the setup go on in the background,
    /// one worktree at a time per project, and end in `ready` or `error`.
    /// The caller broadcasts `worktree:new`.
    pub fn create(self: &Arc<Self>, input: CreateWorktree) -> Result<Worktree> {
        let refuse = |why: String| Err(WorktreeError::Refused(why));
        let Some(project) = self.ports.project(&input.project_id) else {
            return refuse(format!("Project not found: {}", input.project_id));
        };
        let repo = PathBuf::from(&project.path);
        match classify_worktree_source(&repo) {
            WorktreeSource::Ok => {}
            WorktreeSource::NoGit => return refuse(format!("Project path is not a git repository: {}", project.path)),
            WorktreeSource::Nested => {
                return refuse(format!(
                    "Cannot create worktrees from inside an existing worktree ({}). Pick the original repository instead.",
                    project.path
                ))
            }
        }
        let name = self.pick_name(&input.project_id, &repo, input.name.clone())?;
        let root = self.ports.root();
        let folder = root.join(&project.slug);
        std::fs::create_dir_all(&folder)?;
        let folder = folder.join(&name);
        let path = paths::text(&folder);
        if folder.exists() {
            return refuse(format!("Target path already exists on disk: {path}"));
        }
        let branch = match input.mode {
            Mode::Branch => Some(input.resume_branch.clone().unwrap_or_else(|| format!("topics/{name}"))),
            Mode::Reuse => Some(input.base_ref.clone()),
            Mode::Detached => None,
        };
        let base_ref = (input.mode != Mode::Detached).then(|| input.base_ref.clone());
        // Asked before the row exists: a refusal leaves nothing behind.
        self.ports
            .before_create(json!({
                "hook_event_name": "worktree-create",
                "session_id": "",
                "cwd": project.path,
                "worktree_name": name,
                "worktree_path": path,
                "branch_name": branch,
                "base_ref": base_ref,
            }))
            .map_err(WorktreeError::Refused)?;
        let row = self.store.create(NewWorktree {
            project_id: input.project_id.clone(),
            name,
            branch_name: branch,
            base_ref,
            mode: input.mode,
            abs_path: path,
            source: None,
            session_ref: None,
        })?;
        // The proof the cleanup asks before it moves this folder, written before git touches the disk.
        self.ports.claim_folder(&root, &folder, Some(&row.id), Some(&input.project_id));
        lock(&self.builds).pending.insert(row.id.clone(), (input.project_id.clone(), None));
        let turn = self.projects.join(&input.project_id);
        let (manager, made, asked) = (Arc::clone(self), row.clone(), input.clone());
        let started = std::thread::Builder::new().name("worktree-create".into()).spawn(move || {
            turn.wait();
            if !manager.begin_build(&made.id) {
                return;
            }
            let built = manager.build(&repo, &made, &asked);
            manager.settle(&made.id, built);
        });
        if let Err(error) = started {
            self.settle(&row.id, Err(error.into()));
        }
        self.ports.after_create(&input.project_id);
        Ok(row)
    }

    /// Writes how the build ended and tells the windows.
    fn settle(&self, id: &str, built: Result<()>) {
        let patch = match built {
            Ok(()) => WorktreePatch { status: Some("ready"), ..WorktreePatch::default() },
            Err(error) => {
                let said = error.detail();
                self.log(&format!("create failed {{ worktree: {id} }}: {said}"));
                WorktreePatch { status: Some("error"), error_message: Some(Some(said.chars().take(4000).collect())), ..WorktreePatch::default() }
            }
        };
        match self.store.update(id, patch) {
            Ok(Some(row)) => self.ports.broadcast(json!({ "type": "worktree:updated", "worktree": row, "payload_version": 1 })),
            Ok(None) => {}
            Err(error) => self.log(&format!("status update skipped (DB unavailable): {error}")),
        }
        lock(&self.builds).pending.remove(id);
    }

    /// `false`: whoever waited gave the creation up while it stood in line.
    fn begin_build(&self, id: &str) -> bool {
        let mut builds = lock(&self.builds);
        let Some((project, began)) = builds.pending.get_mut(id) else { return false };
        let now = Instant::now();
        *began = Some(now);
        let project = project.clone();
        builds.last_began.insert(project, now);
        true
    }

    fn build(&self, repo: &Path, row: &Worktree, input: &CreateWorktree) -> Result<()> {
        let started = Instant::now();
        let path = row.abs_path.as_str();
        let base = input.base_ref.as_str();
        let branch = row.branch_name.as_deref().unwrap_or_default();
        match (input.mode, &input.resume_branch) {
            (Mode::Branch, Some(existing)) => {
                // A folder deleted without telling git still holds the branch, and the card would restart from main.
                forget_gone_checkout(repo, existing, |entry| entry.may_be_unlocked(|| self.ports.abandon_days()));
                add_worktree(repo, path, &[path, existing])?;
            }
            (Mode::Branch, None) => add_worktree(repo, path, &["-b", branch, path, base])?,
            (Mode::Reuse, _) => add_worktree(repo, path, &[path, base])?,
            (Mode::Detached, _) => add_worktree(repo, path, &["--detach", path, base])?,
        }
        self.log(&format!("created {{ worktree: {path}, base_ref: {base}, ms: {} }}", started.elapsed().as_millis()));

        let folder = Path::new(path);
        match copy_worktree_includes(repo, folder) {
            Ok(includes) if includes.skipped.is_empty() => {}
            Ok(includes) => self.log(&format!("worktreeinclude skipped {{ worktree: {path}, paths: {} }}", includes.skipped.join("; "))),
            Err(error) => self.log(&format!("worktreeinclude failed {{ worktree: {path}, error: {error} }}")),
        }
        let deps = install_worktree_deps(&*self.ports, folder, INSTALL_TIMEOUT);
        self.log(&format!("deps installed {{ worktree: {path}, ok: {}/{}, ms: {} }}", deps.ok, deps.attempted, deps.ms));
        let (status, why) = provision_tauri_sidecars(repo, folder);
        self.log(&format!("tauri sidecars {{ worktree: {path}, status: {status:?} }} {}", why.unwrap_or_default()));
        let setup = read_worktree_project_config(repo).setup;
        let result = run_worktree_command(folder, setup.as_ref(), self.port_for_path(path)?).map_err(WorktreeError::Other)?;
        self.log(&format!("setup {{ worktree: {}, status: {:?}, exit: {:?} }}", row.id, result.status, result.exit_code));
        lock(&self.setups).insert(row.id.clone(), result);
        if !mark_owned(repo, folder, row) {
            self.log(&format!("owner lock failed {{ worktree: {path} }}"));
        }
        Ok(())
    }

    /// The oldest row first, so that a newcomer never takes a port already in use.
    pub fn port_for_path(&self, path: &str) -> Result<u32> {
        let mut rows = self.store.list(None, None)?;
        rows.sort_by(|a, b| (&a.created_at, &a.abs_path).cmp(&(&b.created_at, &b.abs_path)));
        let known: Vec<String> = rows.into_iter().map(|row| row.abs_path).chain([path.to_owned()]).collect();
        Ok(worktree_port(path, &known))
    }

    /// `None` for a folder that is no worktree of ours: a main checkout gets no port.
    pub fn known_worktree_port(&self, path: &str) -> Result<Option<u32>> {
        let target = paths::resolve(path);
        let known = self.store.list(None, None)?.iter().any(|row| paths::resolve(&row.abs_path) == target);
        if known { self.port_for_path(path).map(Some) } else { Ok(None) }
    }

    /// Kept until the server restarts.
    pub fn setup_result(&self, id: &str) -> Option<SetupResult> {
        lock(&self.setups).get(id).cloned()
    }

    /// This process is still building it: a `pending` row nobody builds is a leftover.
    pub fn is_materialising(&self, id: &str) -> bool {
        lock(&self.builds).pending.contains_key(id)
    }

    /// Waits for `ready` or `error`. `timeout` runs from when the build of this
    /// worktree begins: standing in line behind other creations is no failure.
    pub fn await_materialisation(&self, id: &str, timeout: Duration) -> Result<Worktree> {
        let asked = Instant::now();
        loop {
            match self.store.get(id)? {
                None => return Err(WorktreeError::Other(format!("Worktree {id} not found"))),
                Some(row) if row.status != "pending" => return Ok(row),
                Some(_) => {}
            }
            let mut builds = lock(&self.builds);
            let (clock, in_line) = match builds.pending.get(id) {
                Some((_, Some(began))) => (*began, false),
                Some((project, None)) => (builds.last_began.get(project).map_or(asked, |last| asked.max(*last)), true),
                // Nobody here builds it: a leftover row.
                None => (asked, false),
            };
            let limit = if in_line { timeout.saturating_mul(STALLED_LINE) } else { timeout };
            if clock.elapsed() >= limit {
                if !in_line {
                    return Err(WorktreeError::Other(format!("Worktree {id} did not materialise within {}ms", timeout.as_millis())));
                }
                // Taken out of the line under the same lock that would begin it.
                builds.pending.remove(id);
                drop(builds);
                let why = format!("Worktree {id} {NEVER_STARTED}");
                self.settle(id, Err(WorktreeError::Other(why.clone())));
                return Err(WorktreeError::Other(why));
            }
            drop(builds);
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// Stops the processes Topics started inside, when `TOPICS_GHOST_REAP=1`; else only says so.
    fn evict_owned_scripts(&self, folder: &Path) {
        let inside: Vec<_> = self
            .ports
            .running_scripts()
            .into_iter()
            .filter(|script| !script.project_path.is_empty() && paths::is_inside(Path::new(&script.project_path), folder))
            .collect();
        let armed = std::env::var("TOPICS_GHOST_REAP").is_ok_and(|v| v == "1");
        for script in &inside {
            let what = if armed { "KILLING" } else { "only log (set TOPICS_GHOST_REAP=1 to arm)" };
            self.ports.log(&format!("[ghost-reap] pid={} in {}: {what}", script.pid, script.project_path));
            if armed {
                if let Err(error) = self.ports.kill_tree(script.pid, EVICT_GRACE) {
                    self.ports.log(&format!("[ghost-reap] killTree({}) failed: {error}", script.pid));
                }
            }
        }
        if armed && !inside.is_empty() {
            std::thread::sleep(EVICT_GRACE);
        }
    }

    /// Git gave up on a folder already judged safe to remove. If it survives us
    /// too, the error keeps the row: the row is all the cleanup knows it by.
    fn remove_folder_ourselves(&self, repo: &Path, path: &str, cause: &str) -> Result<()> {
        if let Err(error) = must(repo, &["worktree", "prune"]) {
            self.log(&format!("git worktree prune failed for {}: {}", repo.display(), error.detail()));
        }
        let folder = Path::new(path);
        let mut detail = "folder still present".to_owned();
        for attempt in 1..=RM_ATTEMPTS {
            if let Err(error) = std::fs::remove_dir_all(folder) {
                detail = error.to_string();
                if io_means_alive(&error) {
                    break;
                }
            }
            if !folder.exists() {
                self.log(&format!("folder removed by hand after git refused (attempt {attempt}): {path}"));
                return Ok(());
            }
            if attempt < RM_ATTEMPTS {
                std::thread::sleep(RM_RETRY);
            }
        }
        self.log(&format!("cannot remove worktree folder {path} (git: {cause}; rm: {detail}), row kept so the GC retries"));
        self.ports.notify(
            "Cartella di worktree non rimovibile",
            &format!("{path}: git ha rifiutato ({cause}) e la rimozione diretta e' fallita ({detail}). La riga resta, il GC riprova."),
            &format!("worktree-rm-failed:{path}"),
        );
        Err(WorktreeError::operation(format!("worktree folder could not be removed: {path}"), detail))
    }

    fn forget_row(&self, id: &str) -> Result<bool> {
        let removed = self.store.delete(id)?;
        lock(&self.setups).remove(id);
        Ok(removed)
    }

    /// Folder, then branch, then row. `false`: there was nothing to delete, or
    /// the checkout is archived. The caller broadcasts.
    pub fn delete(&self, id: &str, options: DeleteWorktree) -> Result<bool> {
        self.delete_unless_held(id, options, &|| None, None)
    }

    /// `delete` at the end of a piece of work (a landed card, a losing attempt, a
    /// dispatcher clean-up): what git ignores in the folder is on no branch, so it goes
    /// to the Trash. One the Trash refuses stays, row and branch included, and the error
    /// says why. Where the system has no Trash git removes it, without `--force`.
    pub fn delete_to_trash(&self, id: &str, trash: Option<TrashDoor>) -> Result<bool> {
        let row = self.store.get(id)?;
        let project = row.as_ref().and_then(|row| self.ports.project(&row.project_id));
        let (Some(trash), Some(row), Some(project)) = (trash, row, project) else { return self.delete(id, DeleteWorktree::default()) };
        let refused = std::cell::RefCell::new(None);
        let take = || {
            refused.replace(to_trash(&trash, Path::new(&project.path), &row.abs_path));
            refused.borrow().clone()
        };
        let gone = self.delete_unless_held(id, DeleteWorktree::default(), &|| None, Some(&take))?;
        refused.into_inner().map_or(Ok(gone), |why| Err(WorktreeError::Other(why)))
    }

    /// Asked before the processes inside are stopped and right before the folder
    /// goes. `repo`: this removal takes the folder.
    fn still_held(&self, row: &Worktree, repo: Option<&Path>, discard: bool, held_now: &dyn Fn() -> Option<String>) -> Result<bool> {
        let folder = Path::new(&row.abs_path);
        if !folder.exists() {
            return Ok(false);
        }
        if let Some(why) = held_now() {
            self.log(&format!("{} stays: {why}", row.abs_path));
            return Ok(true);
        }
        // Here and not in the callers: a new road to `delete` cannot forget it.
        let Some(repo) = repo.filter(|_| !discard) else { return Ok(false) };
        let own = || self.ports.own_ignored(folder, repo).reason();
        match salvage_row(&row.id, folder, repo, own) {
            Some(unsaved) => Err(WorktreeError::operation(format!("{unsaved} ({})", row.abs_path), unsaved)),
            None => Ok(false),
        }
    }

    fn taken_by_cleanup(&self, path: &str, take: &dyn Fn() -> Option<String>) -> bool {
        let why = take();
        if let Some(why) = &why {
            self.log(&format!("{path} stays: {why}"));
        }
        why.is_none()
    }

    /// `delete`, asking `held_now` for a reason to keep the folder after all;
    /// `take` is the cleanup gate, which then takes the folder itself.
    pub fn delete_unless_held(&self, id: &str, options: DeleteWorktree, held_now: &dyn Fn() -> Option<String>, take: TakeFolder) -> Result<bool> {
        let Some(row) = self.store.get(id)? else { return Ok(false) };
        let project = self.ports.project(&row.project_id);
        let repo = project.as_ref().map(|p| Path::new(&p.path));
        let folder = Path::new(&row.abs_path);
        let turn = self.projects.join(&row.project_id);
        turn.wait();
        keeping_lock(repo, folder, &|message| self.log(message), || self.delete_in_turn(&row, repo, options, held_now, take))
    }

    fn delete_in_turn(&self, row: &Worktree, repo: Option<&Path>, options: DeleteWorktree, held_now: &dyn Fn() -> Option<String>, take: TakeFolder) -> Result<bool> {
        let id = row.id.as_str();
        let folder = Path::new(&row.abs_path);
        if !options.discard && self.store.get(id)?.is_some_and(|now| now.archived_checkout_ref.is_some()) {
            return Ok(false);
        }
        let roots = self.ports.owned_roots(&self.store.list(None, None)?);
        let ours = roots.iter().find(|root| paths::is_inside(folder, root));
        if self.still_held(row, repo.filter(|_| ours.is_some() || options.include_foreign), options.discard, held_now)? {
            return Ok(false);
        }
        let Some(root) = ours else {
            // Not ours: the folder and its branch belong to whoever made them.
            if let Some(repo) = repo.filter(|_| options.include_foreign && folder.exists()) {
                match take {
                    None => {
                        must(repo, &["worktree", "remove", &row.abs_path])?;
                    }
                    Some(take) if !self.taken_by_cleanup(&row.abs_path, take) => return Ok(false),
                    Some(_) => {}
                }
            }
            return self.forget_row(id);
        };
        if let Some(repo) = repo {
            if !unlock_owned(repo, folder, |entry| entry.may_be_unlocked(|| self.ports.abandon_days())) {
                return Err(WorktreeError::operation(
                    format!("worktree is locked by someone else: {}", row.abs_path),
                    "git worktree lock with a foreign reason, or a lock nobody could read",
                ));
            }
            if folder.exists() {
                if !self.remove_checkout(repo, row, options.discard, held_now, take)? {
                    return Ok(false);
                }
            } else if let Err(error) = must(repo, &["worktree", "prune"]) {
                // Without the prune git still holds the branch of a folder deleted by hand.
                self.log(&format!("git worktree prune failed for {}: {}", repo.display(), error.detail()));
            }
            if options.delete_branch.unwrap_or(row.mode == "branch") {
                self.remove_branch(repo, row, options.discard);
            }
        }
        let removed = self.forget_row(id)?;
        if !folder.exists() {
            self.ports.forget_folder(root, folder);
        }
        Ok(removed)
    }

    fn remove_checkout(&self, repo: &Path, row: &Worktree, discard: bool, held_now: &dyn Fn() -> Option<String>, take: TakeFolder) -> Result<bool> {
        let path = row.abs_path.as_str();
        let folder = Path::new(path);
        let branch = row.branch_name.as_deref().filter(|_| row.mode == "branch");
        // Unknown counts as work.
        if !discard && worktree_has_uncommitted(folder, branch.map(|b| (repo, b))) != Some(false) {
            return Err(WorktreeError::operation(
                format!("worktree has uncommitted changes: {path}"),
                "git status --porcelain non vuoto o illeggibile: rimozione automatica rifiutata",
            ));
        }
        let archive = read_worktree_project_config(repo).archive;
        // Asked here too: a folder held only after its script ran would see it run again next time.
        if let Some(why) = archive.as_ref().and_then(|_| held_now()) {
            self.log(&format!("{path} stays: {why}"));
            return Ok(false);
        }
        let ran = run_worktree_command(folder, archive.as_ref(), self.port_for_path(path)?).map_err(WorktreeError::Other)?;
        if matches!(ran.status, SetupStatus::Failed | SetupStatus::TimedOut) {
            self.log(&format!("archive script {{ worktree: {}, status: {:?}, output: {} }}", row.id, ran.status, ran.output.join(" | ")));
        }
        self.evict_owned_scripts(folder);
        if self.still_held(row, Some(repo), discard, held_now)? {
            return Ok(false);
        }
        if let Some(take) = take {
            return Ok(self.taken_by_cleanup(path, take));
        }
        // Forced only for a person's discard: without `--force` git looks at the files once more, right before it deletes.
        if !discard {
            drop_worktree_junk(folder);
        }
        let mut args = vec!["worktree", "remove", path];
        if discard {
            args.push("--force");
        }
        let Err(error) = must(repo, &args) else { return Ok(true) };
        let cause = error.detail();
        self.log(&format!("git worktree remove failed for {path}: {cause}"));
        if removal_means_alive(None, &cause, cfg!(windows)) {
            return Err(WorktreeError::operation(format!("worktree is in use: {path}"), cause));
        }
        // A lock taken since the check.
        if cause.to_lowercase().contains("locked working tree") {
            return Err(WorktreeError::operation(format!("worktree is locked by someone else: {path}"), cause));
        }
        // Written since the check above: deleting by hand would take exactly what git has just refused to.
        let said = cause.to_lowercase();
        if !discard && (said.contains("modified or untracked") || said.contains("use --force")) {
            return Err(WorktreeError::operation(format!("worktree has uncommitted changes: {path}"), cause));
        }
        self.remove_folder_ourselves(repo, path, &cause).map(|()| true)
    }

    /// Commits that are only here get a custody ref first; a doubt keeps the branch.
    fn remove_branch(&self, repo: &Path, row: &Worktree, discard: bool) {
        let Some(branch) = row.branch_name.as_deref().filter(|b| !b.is_empty()) else { return };
        if !discard {
            match guard_branch_delete(repo, branch, row.base_ref.as_deref()) {
                BranchCustody::Merged => {}
                BranchCustody::Kept { reference, sha } => self.log(&format!("branch {branch} not merged: custody {reference} -> {sha}")),
                BranchCustody::Refuse { reason } => return self.log(&format!("branch {branch} kept: {reason}")),
            }
        }
        if let Err(error) = must(repo, &["branch", "-D", branch]) {
            self.log(&format!("git branch -D {branch} failed: {}", error.detail()));
        }
    }

    /// Records where an archived checkout comes back from, before it is removed.
    pub fn begin_archived_removal(self: &Arc<Self>, id: &str, reference: &str) -> Result<ArchivedRemoval> {
        self.store.set_archived_ref(id, Some(reference))?;
        lock(&self.archiving).insert(id.to_owned());
        Ok(ArchivedRemoval { manager: Arc::clone(self), id: id.to_owned() })
    }

    /// Brings back the checkout of an archived chat, on the same row and path.
    pub fn restore_archived(&self, id: &str) -> Result<()> {
        let turn = self.restores.join(id);
        turn.wait();
        let Some(row) = self.store.get(id)? else { return Ok(()) };
        let Some(reference) = row.archived_checkout_ref.clone() else { return Ok(()) };
        if lock(&self.archiving).contains(id) {
            return Err(WorktreeError::Other("Worktree cleanup is in progress. Try reopening the chat again.".into()));
        }
        {
            let turn = self.projects.join(&row.project_id);
            turn.wait();
            let project = self.ports.project(&row.project_id).ok_or_else(|| WorktreeError::Other("The project checkout is unavailable.".into()))?;
            restore_checkout(Path::new(&project.path), &row.abs_path, &reference)?;
            mark_owned(Path::new(&project.path), Path::new(&row.abs_path), &row);
        }
        self.store.set_archived_ref(id, None)
    }
}
