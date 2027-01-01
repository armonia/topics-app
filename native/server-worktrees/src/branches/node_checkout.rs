//! `server/services/node-check-worktree.ts`: throwaway checkouts where a node's
//! delivery is measured. One per repository stays warm for a while after its use.

use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use topics_server_files::exec::WRITE;

use super::support::{head_of, unique};
use super::{commit_is_ancestor, resolve_commit};
use topics_server_core::worktree_birth;
use crate::api::run_git;
use crate::ports::BranchPorts;

pub const IDLE_CHECKOUTS_PER_REPO: usize = 1;
pub const IDLE_CHECKOUT_TTL: Duration = Duration::from_secs(30 * 60);

/// `ASIDE_MARK` of `server/lib/worktree-discard.ts`: a copy moved aside to be deleted.
const ASIDE_MARK: &str = ".discarded-";
const DEPENDENCY_FILES: [&str; 6] = ["package.json", "bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"];

/// The branch tip when it has moved past the delivery, else the delivery.
fn checkout_target(repo: &Path, branch: &str, delivery: &str) -> String {
    match resolve_commit(repo, branch) {
        Some(tip) if tip != delivery && commit_is_ancestor(repo, delivery, &tip) == Some(true) => tip,
        _ => delivery.to_owned(),
    }
}

pub fn node_check_root(ports: &dyn BranchPorts) -> PathBuf {
    ports.scratch_dir("node-checks")
}

/// Equal when the installed dependencies are still the right ones. Only compared
/// within this process.
fn deps_fingerprint(path: &Path) -> u64 {
    let mut hash = DefaultHasher::new();
    for dir in ["", "client"] {
        for name in DEPENDENCY_FILES {
            if let Ok(bytes) = std::fs::read(path.join(dir).join(name)) {
                (dir, name, bytes).hash(&mut hash);
            }
        }
    }
    hash.finish()
}

fn git_ok(cwd: &Path, args: &[&str]) -> bool {
    run_git(cwd, args, Vec::new(), WRITE).ok()
}

struct Idle {
    path: PathBuf,
    repo: PathBuf,
    fingerprint: u64,
    until: Instant,
}

#[derive(Default)]
struct State {
    /// Every checkout in use or warm: the sweep leaves them alone.
    leased: HashSet<PathBuf>,
    idle: Vec<Idle>,
    /// A thread is waiting for the idle ones to expire.
    expiring: bool,
}

struct Pool {
    ports: Arc<dyn BranchPorts>,
    root: PathBuf,
    max_idle: usize,
    idle_ttl: Duration,
    state: Mutex<State>,
    sweeping: Mutex<()>,
}

/// The folders found under a root, with the moment each was made.
#[derive(Default)]
pub struct LeftBehind(BTreeMap<String, Option<SystemTime>>);

/// Where the disk does not say it, the last change: then a folder in use reads as another one.
fn born(path: &Path) -> Option<SystemTime> {
    let meta = std::fs::metadata(path).ok()?;
    meta.created().or_else(|_| meta.modified()).ok()
}

/// The checkouts of one root.
#[derive(Clone)]
pub struct NodeCheckouts(Arc<Pool>);

/// A checkout in use. It goes back with [`NodeCheckout::release`].
#[must_use = "a checkout that is not released is never deleted"]
pub struct NodeCheckout {
    pool: Arc<Pool>,
    repo: PathBuf,
    cwd: PathBuf,
    fingerprint: u64,
}

impl NodeCheckout {
    pub fn cwd(&self) -> &Path {
        &self.cwd
    }

    pub fn head(&self) -> Option<String> {
        resolve_commit(&self.cwd, "HEAD")
    }

    pub fn reattach(&self, commit: &str) -> bool {
        git_ok(&self.cwd, &["checkout", "--detach", commit])
    }

    /// Kept warm when there is room, deleted otherwise.
    pub fn release(self) {
        let pool = self.pool;
        let mut state = pool.lock();
        let warm = state.idle.iter().filter(|e| e.repo == self.repo).count();
        if warm >= pool.max_idle || !self.cwd.join(".git").exists() {
            drop(state);
            pool.discard(&self.repo, &self.cwd);
            return;
        }
        state.idle.push(Idle { path: self.cwd, repo: self.repo, fingerprint: self.fingerprint, until: Instant::now() + pool.idle_ttl });
        if !std::mem::replace(&mut state.expiring, true) {
            let pool = Arc::clone(&pool);
            std::thread::spawn(move || pool.expire());
        }
    }
}

impl Pool {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn discard(&self, repo: &Path, path: &Path) {
        self.ports.discard_worktree(Some(repo), path);
        self.lock().leased.remove(path);
    }

    /// Deletes the idle checkouts as they expire, and ends when none is left.
    fn expire(&self) {
        loop {
            let now = Instant::now();
            let (gone, next) = {
                let mut state = self.lock();
                let (gone, kept): (Vec<Idle>, Vec<Idle>) = std::mem::take(&mut state.idle).into_iter().partition(|e| e.until <= now);
                state.idle = kept;
                let next = state.idle.iter().map(|e| e.until).min();
                state.expiring = next.is_some();
                (gone, next)
            };
            for entry in gone {
                self.discard(&entry.repo, &entry.path);
            }
            match next {
                Some(until) => std::thread::sleep(until.saturating_duration_since(Instant::now())),
                None => return,
            }
        }
    }

    fn install(&self, path: &Path) {
        if let Err(error) = self.ports.install_deps(path) {
            self.ports.log(&format!("[node-check-worktree] deps not installed in {}: {error}", path.display()));
        }
    }

    /// The warm checkout of the repository, cleaned and moved to `commit`.
    fn reuse(&self, repo: &Path, commit: &str, branch: Option<&str>) -> Option<Idle> {
        let mut entry = {
            let mut state = self.lock();
            let at = state.idle.iter().position(|e| e.repo == repo)?;
            state.idle.remove(at)
        };
        // Without its `.git`, `reset --hard` and `clean` would hit a repository above.
        let ok = |args: &[&str]| entry.path.join(".git").exists() && git_ok(&entry.path, args);
        let moved_to = |target: &str| ok(&["checkout", "--detach", "-f", "-q", target]);
        let ready = ok(&["reset", "--hard", "-q"])
            && ok(&["clean", "-ffdxq", "-e", "node_modules"])
            && (moved_to(commit) || branch.is_some_and(moved_to));
        if !ready {
            self.discard(repo, &entry.path);
            return None;
        }
        let fingerprint = deps_fingerprint(&entry.path);
        if fingerprint != entry.fingerprint {
            self.install(&entry.path);
            entry.fingerprint = deps_fingerprint(&entry.path);
        }
        Some(entry)
    }

    fn create(&self, repo: &Path, commit: &str, branch: Option<&str>, path: &Path) -> bool {
        let target = path.to_string_lossy();
        let added = [Some(commit), branch].into_iter().flatten().any(|reference| {
            // Also after a failed try: half a checkout may be left there.
            self.ports.discard_worktree(Some(repo), path);
            let add = ["--detach", &target, reference];
            match worktree_birth::by_turn_host(repo, path, &add) {
                Some(born) => born.code == 0,
                None => git_ok(repo, &["worktree", "add", "--detach", &target, reference]),
            }
        });
        if !added {
            self.discard(repo, path);
        }
        added
    }
}

impl NodeCheckouts {
    /// `max_idle` = warm checkouts per repository; `0` keeps none.
    pub fn new(ports: Arc<dyn BranchPorts>, root: PathBuf, max_idle: usize, idle_ttl: Duration) -> NodeCheckouts {
        NodeCheckouts(Arc::new(Pool { ports, root, max_idle, idle_ttl, state: Mutex::default(), sweeping: Mutex::default() }))
    }

    /// A checkout of `commit`, or of `branch` when the commit is not here.
    pub fn open(&self, repo: &Path, commit: &str, branch: Option<&str>, task_id: &str) -> Option<NodeCheckout> {
        let pool = &self.0;
        let branch = branch.filter(|b| !b.is_empty());
        let lease = |cwd: PathBuf, fingerprint| NodeCheckout { pool: Arc::clone(pool), repo: repo.to_path_buf(), cwd, fingerprint };
        if let Some(entry) = pool.reuse(repo, commit, branch) {
            return Some(lease(entry.path, entry.fingerprint));
        }
        let path = pool.root.join(format!("{}-{}", head_of(task_id, 8), unique()));
        pool.lock().leased.insert(path.clone());
        // A sweep that has already started does not know this path.
        drop(pool.sweeping.lock().unwrap_or_else(PoisonError::into_inner));
        if !pool.create(repo, commit, branch, &path) {
            return None;
        }
        pool.install(&path);
        let fingerprint = deps_fingerprint(&path);
        Some(lease(path, fingerprint))
    }

    /// The checkout of a delivery, on the branch tip when that has moved past it.
    pub fn open_delivery(&self, repo: &Path, branch: &str, commit: &str, task_id: &str) -> Option<NodeCheckout> {
        let lease = self.open(repo, commit, Some(branch), task_id)?;
        let target = checkout_target(repo, branch, commit);
        if target != commit {
            lease.reattach(&target);
        }
        Some(lease)
    }

    /// Deletes what an earlier process left under the root, and says which paths.
    pub fn sweep(&self) -> Vec<PathBuf> {
        self.sweep_in_turns(&self.left_behind(), &|| ())
    }

    /// What is under the root now. Asked at the start, before this process makes any: the
    /// reviewers keep their checkouts here too, and the pool does not know them.
    pub fn left_behind(&self) -> LeftBehind {
        let Ok(entries) = std::fs::read_dir(&self.0.root) else { return LeftBehind::default() };
        LeftBehind(entries.flatten().map(|e| (e.file_name().to_string_lossy().into_owned(), born(&e.path()))).collect())
    }

    /// The same for what was `left`, with what `turn` gives held for one checkout at a time: each is tens of
    /// thousands of files, and between two of them others may go first.
    pub fn sweep_in_turns<T>(&self, left: &LeftBehind, turn: &dyn Fn() -> T) -> Vec<PathBuf> {
        let pool = &self.0;
        let names: Vec<&str> = left.0.keys().map(String::as_str).collect();
        // An empty name would be the root itself.
        let cards: BTreeSet<&str> = names.iter().filter_map(|n| n.split(ASIDE_MARK).next()).filter(|c| !c.is_empty()).collect();
        let mut gone = Vec::new();
        let mut repos = BTreeSet::new();
        for card in cards {
            let path = pool.root.join(card);
            let _turn = turn();
            // Only for this checkout: one that is being opened waits for it, not for the sweep.
            let _sweeping = pool.sweeping.lock().unwrap_or_else(PoisonError::into_inner);
            // A review cut by the restart starts again in a folder of the same name.
            let remade = path.exists() && left.0.get(card).is_none_or(|was| *was != born(&path));
            if remade || pool.lock().leased.contains(&path) {
                continue;
            }
            let aside = format!("{card}{ASIDE_MARK}");
            let copies = names.iter().copied().filter(|n| n.starts_with(&aside));
            let repo = std::iter::once(card).chain(copies).find_map(|n| pool.ports.worktree_repo_of(&pool.root.join(n)));
            pool.ports.discard_worktree(repo.as_deref(), &path);
            gone.push(path);
            repos.extend(repo);
        }
        // A folder without `.git` names no repository, but a sibling's does.
        for repo in &repos {
            for path in &gone {
                pool.ports.drop_registrations_of(repo, path);
            }
        }
        gone
    }
}
