//! `server/services/worktree-manager.ts`: makes and removes worktrees.
//!
//! One operation at a time per project, in the order they were asked: a delete
//! asked while its worktree is still being made waits for it. Every call blocks.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

use topics_server_files::paths;

use super::ledger::{forget_folder_owned, mark_folder_owned, owned_worktree_roots, past_roots_from_rows, surely_absent, write_root_sentinel};
use super::naming::{generate_worktree_name, is_valid_worktree_name};
use super::owner::{list_repo_worktrees, mark_owned, may_lift_lock, path_key, unlock_owned, worktree_admin_dir};
use super::ready::{copy_worktree_includes, provision_tauri_sidecars, read_worktree_project_config, run_worktree_command, SetupStatus, WorktreeSetupResult};
use crate::api::{git, run_git, GitResult, Worktree, LONG};
use crate::branches::{guard_branch_delete, worktree_has_uncommitted, BranchCustody};
use crate::ports::{InsertError, LifecyclePorts, NewWorktree, ProjectRef, WorktreeHookAsk};

const RM_ATTEMPTS: u32 = 3;
const RM_RETRY: Duration = Duration::from_millis(500);
const ERROR_MESSAGE_MAX: usize = 4000;

#[derive(Debug, Clone, PartialEq)]
pub enum LifecycleError {
    /// `WorktreeRefusalError`: the request cannot be served as asked.
    Refused(String),
    /// Another row has this folder.
    PathTaken(String),
    /// `WorktreeOperationError`: git or the disk said no. Nothing was forgotten.
    Failed { message: String, stderr: String },
    /// The database did not answer.
    Store(String),
}

impl std::fmt::Display for LifecycleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(why) | Self::Store(why) | Self::Failed { message: why, .. } => f.write_str(why),
            Self::PathTaken(path) => write!(f, "Worktree path already in use: {path}"),
        }
    }
}

impl std::error::Error for LifecycleError {}

fn failed(message: String, stderr: impl Into<String>) -> LifecycleError {
    LifecycleError::Failed { message, stderr: stderr.into() }
}

#[derive(Debug, Clone, Default)]
pub struct CreateInput {
    pub project_id: String,
    pub name: Option<String>,
    /// `branch`, `reuse` or `detached`.
    pub mode: String,
    pub base_ref: String,
    /// Mode `branch`: check out this existing branch instead of a new `topics/<name>`.
    pub resume_branch: Option<String>,
}

/// The default is an AUTOMATIC removal: uncommitted work and unmerged commits hold it.
#[derive(Debug, Clone, Copy, Default)]
pub struct DeleteOptions {
    /// `None`: only for a worktree of mode `branch`.
    pub delete_branch: Option<bool>,
    /// Remove the folder of a worktree outside the roots too, without `--force`.
    pub include_foreign: bool,
    /// A person asked for it: nothing is kept.
    pub discard: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorktreeOrigin {
    Ok,
    NoGit,
    NestedWorktree,
}

/// `classifyWorktreeSource`: whether worktrees can be made from this folder.
pub fn classify_worktree_source(project: &Path) -> WorktreeOrigin {
    match project.join(".git").metadata() {
        Err(_) => WorktreeOrigin::NoGit,
        Ok(found) if found.is_file() => WorktreeOrigin::NestedWorktree,
        Ok(_) => WorktreeOrigin::Ok,
    }
}

/// `git worktree add` on Windows needs long paths for `node_modules`.
fn worktree_args<'a>(args: &[&'a str]) -> Vec<&'a str> {
    let long: &[&'a str] = if cfg!(windows) { &["-c", "core.longpaths=true"] } else { &[] };
    long.iter().chain(args).copied().collect()
}

/// On Windows a removal refused as busy means somebody is inside.
fn removal_means_alive(text: &str) -> bool {
    let text = text.to_lowercase();
    let busy = ["device or resource busy", "permission denied", "being used by another process", "access is denied"];
    cfg!(windows) && busy.iter().any(|b| text.contains(b))
}

fn checked(verb: &str, out: GitResult) -> Result<GitResult, LifecycleError> {
    if out.ok() {
        return Ok(out);
    }
    Err(failed(format!("git {verb} failed (exit {})", out.code), out.stderr.trim()))
}

fn run(cwd: &Path, args: &[&str]) -> Result<GitResult, LifecycleError> {
    checked(args.first().unwrap_or(&"?"), run_git(cwd, args, Vec::new(), LONG))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// First come, first served.
#[derive(Default)]
struct Queue {
    /// Next ticket to hand out, ticket being served.
    state: Mutex<(u64, u64)>,
    moved: Condvar,
}

struct Turn {
    queue: Arc<Queue>,
    ticket: u64,
}

impl Turn {
    fn take(queue: Arc<Queue>) -> Turn {
        let ticket = {
            let mut state = lock(&queue.state);
            state.0 += 1;
            state.0 - 1
        };
        Turn { queue, ticket }
    }

    fn wait(&self) {
        let mut state = lock(&self.queue.state);
        while state.1 != self.ticket {
            state = self.queue.moved.wait(state).unwrap_or_else(|p| p.into_inner());
        }
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        self.wait();
        lock(&self.queue.state).1 += 1;
        self.queue.moved.notify_all();
    }
}

pub struct Manager {
    host: Box<dyn LifecyclePorts>,
    queues: Mutex<HashMap<String, Arc<Queue>>>,
    building: Mutex<HashSet<String>>,
    setups: Mutex<HashMap<String, WorktreeSetupResult>>,
}

impl Manager {
    pub fn new(host: Box<dyn LifecyclePorts>) -> Manager {
        Manager { host, queues: Mutex::default(), building: Mutex::default(), setups: Mutex::default() }
    }

    pub fn host(&self) -> &dyn LifecyclePorts {
        self.host.as_ref()
    }

    fn turn(&self, project: &str) -> Turn {
        Turn::take(lock(&self.queues).entry(project.to_owned()).or_default().clone())
    }

    /// `ownedWorktreeRoots`: the current root first, then every other one of Topics.
    pub fn owned_roots(&self) -> Result<Vec<PathBuf>, String> {
        let slugs: HashSet<String> = self.host.projects()?.into_iter().map(|p| p.slug).collect();
        let rows = self.host.worktrees()?;
        let past = past_roots_from_rows(rows.iter().map(|w| w.abs_path.as_str()), &slugs);
        Ok(owned_worktree_roots(&self.host.root()?, &self.host.default_root(), past))
    }

    /// While this process still builds `id` on disk.
    pub fn is_materialising(&self, id: &str) -> bool {
        lock(&self.building).contains(id)
    }

    pub fn setup_result(&self, id: &str) -> Option<WorktreeSetupResult> {
        lock(&self.setups).get(id).cloned()
    }

    fn pick_name(&self, project: &ProjectRef, asked: Option<&str>) -> Result<String, LifecycleError> {
        if let Some(name) = asked {
            return if is_valid_worktree_name(name) {
                Ok(name.to_owned())
            } else {
                Err(LifecycleError::Refused("Invalid worktree name: must match /^[a-z][a-z0-9-]{0,63}$/".into()))
            };
        }
        let rows = self.host.worktrees().map_err(LifecycleError::Store)?;
        let mut taken: HashSet<String> = rows.into_iter().filter(|w| w.project_id == project.id).map(|w| w.name).collect();
        // `freeWorktreeName`: nor a branch a card ever named, nor one this repository or origin has.
        let refs = git(Path::new(&project.path), &["for-each-ref", "--format=%(refname)", "refs/heads/topics/", "refs/remotes/origin/topics/"]);
        let of_refs = refs.stdout.lines().filter_map(|l| {
            let l = l.trim();
            l.strip_prefix("refs/heads/topics/").or_else(|| l.strip_prefix("refs/remotes/origin/topics/"))
        });
        taken.extend(of_refs.map(str::to_owned));
        taken.extend(self.host.card_branches().iter().filter_map(|b| b.strip_prefix("topics/")).map(str::to_owned));
        Ok(generate_worktree_name(&taken))
    }

    /// Inserts a `pending` row, hands it to `announce`, and builds the checkout in the
    /// background: the row then turns `ready` or `error`.
    pub fn create(self: &Arc<Self>, input: CreateInput, announce: impl FnOnce(&Worktree)) -> Result<Worktree, LifecycleError> {
        let project = self.host.project(&input.project_id).map_err(LifecycleError::Store)?;
        let project = project.ok_or_else(|| LifecycleError::Refused(format!("Project not found: {}", input.project_id)))?;
        let source = PathBuf::from(&project.path);
        let shown = &project.path;
        match classify_worktree_source(&source) {
            WorktreeOrigin::Ok => {}
            WorktreeOrigin::NoGit => return Err(LifecycleError::Refused(format!("Project path is not a git repository: {shown}"))),
            WorktreeOrigin::NestedWorktree => {
                return Err(LifecycleError::Refused(format!(
                    "Cannot create worktrees from inside an existing worktree ({shown}). Pick the original repository instead."
                )))
            }
        }
        let name = self.pick_name(&project, input.name.as_deref())?;
        let root = self.host.root().map_err(LifecycleError::Store)?;
        let dir = root.join(&project.slug);
        std::fs::create_dir_all(&dir).map_err(|e| LifecycleError::Store(e.to_string()))?;
        let path = paths::resolve(dir.join(&name));
        if path.exists() {
            return Err(LifecycleError::Refused(format!("Target path already exists on disk: {}", path.display())));
        }
        let branch = match input.mode.as_str() {
            "branch" => Some(input.resume_branch.clone().unwrap_or_else(|| format!("topics/{name}"))),
            "reuse" => Some(input.base_ref.clone()),
            _ => None,
        };
        let base = (input.mode != "detached").then(|| input.base_ref.clone());
        let abs_path = paths::text(&path);
        // The person's own hook is asked before any row exists.
        let ask = WorktreeHookAsk { cwd: shown, name: &name, path: &abs_path, branch: branch.as_deref(), base_ref: base.as_deref() };
        self.host.before_create(&ask).map_err(LifecycleError::Refused)?;

        let new = NewWorktree {
            project_id: project.id.clone(),
            name,
            branch_name: branch,
            base_ref: base,
            mode: input.mode.clone(),
            abs_path: abs_path.clone(),
            source: None,
            session_ref: None,
        };
        let row = self.host.insert(&new).map_err(|error| match error {
            InsertError::PathTaken => LifecycleError::PathTaken(abs_path),
            InsertError::Other(why) => LifecycleError::Store(why),
        })?;
        // The proof the cleanup asks before it may ever move this folder.
        write_root_sentinel(&root);
        mark_folder_owned(&root, &path, &row.id, &project.id);
        lock(&self.building).insert(row.id.clone());
        // The place in the queue is taken now, so that a delete asked next comes after.
        let turn = self.turn(&project.id);
        announce(&row);
        let (manager, made) = (self.clone(), row.clone());
        let spawned = std::thread::Builder::new().name("worktree-create".into()).spawn(move || {
            turn.wait();
            manager.build(&source, &made, &input);
            lock(&manager.building).remove(&made.id);
        });
        if let Err(error) = spawned {
            lock(&self.building).remove(&row.id);
            self.settle(&row.id, Some(&error.to_string()));
        }
        self.host.after_create(&project.id);
        Ok(row)
    }

    fn settle(&self, id: &str, error: Option<&str>) {
        let message: Option<String> = error.map(|e| e.chars().take(ERROR_MESSAGE_MAX).collect());
        match self.host.set_status(id, if error.is_some() { "error" } else { "ready" }, message.as_deref()) {
            Ok(Some(row)) => self.host.updated(&row),
            Ok(None) => {}
            Err(why) => eprintln!("[WorktreeManager] status update skipped: {why}"),
        }
    }

    fn build(&self, project: &Path, row: &Worktree, input: &CreateInput) {
        match self.materialise(project, row, input) {
            Ok(setup) => {
                lock(&self.setups).insert(row.id.clone(), setup);
                mark_owned(project, Path::new(&row.abs_path), row);
                self.settle(&row.id, None);
            }
            Err(error) => {
                let text = match &error {
                    LifecycleError::Failed { stderr, .. } if !stderr.is_empty() => stderr.clone(),
                    other => other.to_string(),
                };
                eprintln!("[WorktreeManager] create failed {{ worktree: {} }} {text}", row.abs_path);
                self.settle(&row.id, Some(&text));
            }
        }
    }

    fn materialise(&self, project: &Path, row: &Worktree, input: &CreateInput) -> Result<WorktreeSetupResult, LifecycleError> {
        let path = Path::new(&row.abs_path);
        let branch = row.branch_name.as_deref().unwrap_or_default();
        let args: Vec<&str> = match (input.mode.as_str(), &input.resume_branch) {
            ("branch", Some(existing)) => vec![&row.abs_path, existing],
            ("branch", None) => vec!["-b", branch, &row.abs_path, &input.base_ref],
            ("reuse", _) => vec![&row.abs_path, &input.base_ref],
            _ => vec!["--detach", &row.abs_path, &input.base_ref],
        };
        add_worktree(project, path, &args)?;
        println!("[WorktreeManager] created {{ worktree: {}, mode: {}, base_ref: {} }}", row.abs_path, input.mode, input.base_ref);
        // Best effort from here: none of these costs the worktree.
        match copy_worktree_includes(project, path) {
            Ok(done) if !done.skipped.is_empty() => eprintln!("[WorktreeManager] worktreeinclude skipped: {}", done.skipped.join("; ")),
            Ok(_) => {}
            Err(why) => eprintln!("[WorktreeManager] worktreeinclude failed: {why}"),
        }
        self.host.install_deps(path);
        if let Err(why) = provision_tauri_sidecars(project, path) {
            eprintln!("[WorktreeManager] tauri sidecars failed: {why}");
        }
        let setup = read_worktree_project_config(project).setup;
        Ok(run_worktree_command(path, setup.as_ref(), self.host.port_of(&row.abs_path)))
    }

    /// `git` refused: prune, then delete the folder ourselves. While it still stands
    /// the row stays, or nobody would ever find the folder again.
    fn remove_folder_ourselves(&self, project: &Path, path: &Path, cause: &str) -> Result<(), LifecycleError> {
        prune(project);
        let mut last = "folder still present".to_owned();
        for attempt in 1..=RM_ATTEMPTS {
            if let Err(error) = std::fs::remove_dir_all(path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    last = error.to_string();
                    if removal_means_alive(&last) {
                        break;
                    }
                }
            }
            if surely_absent(path) {
                println!("[WorktreeManager] folder removed by hand after git refused (attempt {attempt}): {}", path.display());
                return Ok(());
            }
            if attempt < RM_ATTEMPTS {
                std::thread::sleep(RM_RETRY);
            }
        }
        let at = path.display();
        eprintln!("[WorktreeManager] cannot remove worktree folder {at} (git: {cause}; rm: {last}), row kept so the GC retries");
        self.host.notify(
            "Cartella di worktree non rimovibile",
            &format!("{at}: git ha rifiutato ({cause}) e la rimozione diretta e' fallita ({last}). La riga resta, il GC riprova."),
            &format!("worktree-rm-failed:{at}"),
        );
        Err(failed(format!("worktree folder could not be removed: {at}"), last))
    }

    /// Removes the folder, the branch when it is ours, then the row. `Ok(false)`: no such
    /// row, or an archived checkout an automatic pass must leave.
    pub fn delete(&self, id: &str, options: DeleteOptions) -> Result<bool, LifecycleError> {
        let Some(row) = self.host.worktree(id).map_err(LifecycleError::Store)? else { return Ok(false) };
        let project = self.host.project(&row.project_id).map_err(LifecycleError::Store)?;
        let turn = self.turn(&row.project_id);
        turn.wait();
        if !options.discard {
            let now = self.host.worktree(id).map_err(LifecycleError::Store)?;
            if now.is_some_and(|w| w.archived_checkout_ref.is_some_and(|r| !r.is_empty())) {
                return Ok(false);
            }
        }
        let path = paths::resolve(&row.abs_path);
        let repo = project.as_ref().map(|p| PathBuf::from(&p.path));
        // Roots nobody could read are not "outside every root".
        let roots = self.owned_roots().map_err(LifecycleError::Store)?;
        let Some(root) = roots.into_iter().find(|root| paths::is_inside(&path, root)) else {
            // Somebody else's folder: only its row is forgotten, unless asked for by name.
            if let Some(repo) = repo.filter(|_| options.include_foreign && path.exists()) {
                run(&repo, &["worktree", "remove", &row.abs_path])?;
            }
            return self.forget(id);
        };
        // Bun does not check this: a row that points at a root, or above another worktree,
        // would take the work of others with it.
        let others = self.host.worktrees().map_err(LifecycleError::Store)?;
        if path == root || others.iter().any(|w| w.id != row.id && paths::is_inside(Path::new(&w.abs_path), &path)) {
            return Err(failed(format!("the folder holds other worktrees, left alone: {}", row.abs_path), "refused before touching the disk"));
        }
        if let Some(repo) = &repo {
            self.remove_checkout(repo, &row, &path, options)?;
            if options.delete_branch.unwrap_or(row.mode == "branch") {
                self.remove_branch(repo, &row, options.discard);
            }
        }
        let removed = self.forget(id)?;
        if surely_absent(&path) {
            forget_folder_owned(&root, &path);
        }
        Ok(removed)
    }

    fn forget(&self, id: &str) -> Result<bool, LifecycleError> {
        let removed = self.host.remove_row(id).map_err(LifecycleError::Store)?;
        lock(&self.setups).remove(id);
        Ok(removed)
    }

    fn remove_checkout(&self, repo: &Path, row: &Worktree, path: &Path, options: DeleteOptions) -> Result<(), LifecycleError> {
        let locked = || format!("worktree is locked by someone else: {}", row.abs_path);
        let abandon_days = self.host.abandon_days();
        if !unlock_owned(repo, path, |entry| may_lift_lock(entry, abandon_days)) {
            return Err(failed(locked(), "git worktree lock with a foreign reason, or a lock nobody could read"));
        }
        if surely_absent(path) {
            // Git still holds the registration, and while it does it refuses to delete the branch.
            prune(repo);
            return Ok(());
        }
        let branch = row.branch_name.as_deref().filter(|_| row.mode == "branch").unwrap_or_default();
        if !options.discard && worktree_has_uncommitted(path, Some((repo, branch))) != Some(false) {
            let why = "git status --porcelain non vuoto o illeggibile: rimozione automatica rifiutata";
            return Err(failed(format!("worktree has uncommitted changes: {}", row.abs_path), why));
        }
        let archive = read_worktree_project_config(repo).archive;
        let archived = run_worktree_command(path, archive.as_ref(), self.host.port_of(&row.abs_path));
        if matches!(archived.status, SetupStatus::Failed | SetupStatus::TimedOut) {
            eprintln!("[WorktreeManager] archive script {{ worktree: {}, status: {:?} }}: {}", row.id, archived.status, archived.output.join(" | "));
        }
        self.host.evict_scripts(path);
        let removed = run_git(repo, &["worktree", "remove", &row.abs_path, "--force"], Vec::new(), LONG);
        if removed.ok() {
            return Ok(());
        }
        let cause = removed.stderr.trim();
        eprintln!("[WorktreeManager] git worktree remove failed for {}: {cause}", row.abs_path);
        if removal_means_alive(cause) {
            return Err(failed(format!("worktree is in use: {}", row.abs_path), cause));
        }
        if cause.to_lowercase().contains("locked working tree") {
            return Err(failed(locked(), cause));
        }
        self.remove_folder_ourselves(repo, path, cause)
    }

    /// A branch with commits of its own is saved under a custody ref first; one nobody
    /// can judge stays.
    fn remove_branch(&self, repo: &Path, row: &Worktree, discard: bool) {
        let Some(branch) = row.branch_name.as_deref().filter(|b| !b.is_empty()) else { return };
        if !discard {
            match guard_branch_delete(repo, branch, row.base_ref.as_deref()) {
                BranchCustody::Merged => {}
                BranchCustody::Kept { reference, sha } => println!("[WorktreeManager] ramo {branch} non unito: custodia {reference} -> {sha}"),
                BranchCustody::Refuse { reason } => {
                    eprintln!("[WorktreeManager] ramo {branch} conservato: {reason}");
                    return;
                }
            }
        }
        if let Err(error) = run(repo, &["branch", "-D", branch]) {
            eprintln!("[WorktreeManager] branch {branch} not deleted: {error}");
        }
    }

    /// `restoreArchivedCheckout`: puts back the checkout of an archived row, at `reference`
    /// (`refs/heads/...` or a commit).
    pub fn restore_archived_checkout(&self, row: &Worktree, reference: &str) -> Result<(), LifecycleError> {
        let turn = self.turn(&row.project_id);
        turn.wait();
        let project = self.host.project(&row.project_id).map_err(LifecycleError::Store)?;
        let project = project.ok_or_else(|| LifecycleError::Refused("The project checkout is unavailable.".into()))?;
        let (repo, path) = (Path::new(&project.path), Path::new(&row.abs_path));
        let branch = reference.strip_prefix("refs/heads/");
        if path.exists() {
            let key = path_key(path);
            let entry = list_repo_worktrees(repo).unwrap_or_default().into_iter().skip(1).find(|w| path_key(Path::new(&w.path)) == key);
            let same = entry.filter(|_| worktree_admin_dir(path).is_some()).is_some_and(|e| {
                !e.prunable && if branch.is_some() { e.branch.as_deref() == branch } else { e.detached && e.head.as_deref() == Some(reference) }
            });
            if !same {
                return Err(LifecycleError::Refused("The original worktree path is occupied.".into()));
            }
        } else {
            if branch.is_some() && !git(repo, &["show-ref", "--verify", reference]).ok() {
                return Err(LifecycleError::Refused("The original worktree branch is unavailable.".into()));
            }
            match branch {
                Some(branch) => add_worktree(repo, path, &["--", &row.abs_path, branch])?,
                None => add_worktree(repo, path, &["--detach", "--", &row.abs_path, reference])?,
            }
        }
        mark_owned(repo, path, row);
        Ok(())
    }
}

fn prune(repo: &Path) {
    if let Err(error) = run(repo, &["worktree", "prune"]) {
        eprintln!("[WorktreeManager] git worktree prune failed for {}: {error}", repo.display());
    }
}

/// `git worktree add`. With git-crypt in the repository its key is copied into the
/// worktree's own git folder before the checkout, or the smudge filter fails.
fn add_worktree(project: &Path, path: &Path, args: &[&str]) -> Result<(), LifecycleError> {
    let common = run(project, &["rev-parse", "--git-common-dir"]).ok();
    let crypt = common.map(|out| paths::resolve(paths::resolve(project).join(out.stdout.trim())).join("git-crypt")).filter(|dir| dir.exists());
    let add = |extra: &[&str]| {
        let all: Vec<&str> = ["worktree", "add"].iter().chain(extra).chain(args).copied().collect();
        checked("worktree", run_git(project, &worktree_args(&all), Vec::new(), LONG))
    };
    let Some(crypt) = crypt else { return add(&[]).map(drop) };
    add(&["--no-checkout"])?;
    let check_out = || {
        let dir = run(path, &["rev-parse", "--git-dir"])?;
        let own = paths::resolve(path.join(dir.stdout.trim())).join("git-crypt");
        // Copied, never linked: on Windows removing the worktree would follow the link.
        if !own.exists() {
            copy_dir(&crypt, &own).map_err(|e| failed("git-crypt key not copied".into(), e.to_string()))?;
        }
        run(path, &["reset", "--hard", "--quiet"]).map(drop)
    };
    check_out().inspect_err(|_| {
        let _ = run(project, &["worktree", "remove", "--force", &path.to_string_lossy()]);
        let _ = run(project, &["worktree", "prune"]);
        // The branch just made by `-b` too, or the next attempt finds it there.
        if let ["-b", branch, ..] = args {
            let _ = run(project, &["branch", "-D", branch]);
        }
    })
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
