//! The visual proof of a card a node delivered: this machine lends the card a
//! throwaway worktree of the planted branch, runs the review preparation of a
//! local card, moves the branch to the proof commit and removes the worktree.
//!
//! One proof at a time. The floor (memory, disk) is read before any checkout
//! exists; the checkout is detached, so it never claims the branch; the repo's
//! `node_modules` are linked, never installed; past the deadline the run is
//! aborted and only once it is dead the checkout goes.

use std::collections::HashMap;
use std::hash::{BuildHasher, RandomState};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use super::slots::Slots;
use super::text::{head, trim};
#[cfg(windows)]
use crate::ports::Command;
use crate::ports::{timeouts, Output, Runner};

/// What the preview manager needs to know about a worktree.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreviewWorktree {
    pub id: String,
    pub abs_path: PathBuf,
    pub branch_name: String,
    pub project_id: String,
}

/// The abort of one preparation. Two clones are the same run.
#[derive(Clone, Debug, Default)]
pub struct Abort(Arc<AtomicBool>);

impl Abort {
    pub fn is_aborted(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
    pub fn is_same_run(&self, other: &Abort) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

/// The preview manager, the board and the worktree helpers: other cards.
pub trait ProofPorts: Send + Sync {
    /// The checkout the branch was planted in.
    fn repo_path(&self, task_id: &str) -> Option<String>;
    /// Why one more server must not start now, in words. Reads memory and disk.
    fn floor_block(&self) -> Option<String>;
    /// Does the branch touch a file that needs a proof? Answered from the repo.
    fn touches_ui(&self, task_id: &str, repo: &str, branch: &str) -> bool;
    /// Boots, photographs, writes and commits the proof. `abort` is set at the deadline.
    fn prepare(&self, task_id: &str, abort: &Abort) -> Result<(), String>;
    /// Returns once everything the aborted run started is dead.
    fn abort_settled(&self, abort: &Abort) -> Result<(), String>;
    fn stop_preview(&self, task_id: &str) -> Result<(), String>;
    /// The server is gone: the card must not keep its address.
    fn close_card(&self, task_id: &str) -> Result<(), String>;
    fn note(&self, task_id: &str, text: &str);
    fn log(&self, line: &str, error: &str);
    /// `discardWorktree` of `lib/worktree-discard.ts`.
    fn discard(&self, repo: &str, path: &Path) -> Result<(), String>;
}

#[derive(Clone, Copy, Debug)]
pub struct ProofLimits {
    /// Boot, shots and proof commit together.
    pub prove: Duration,
    /// How long a closed floor is waited out.
    pub floor_wait: Duration,
    pub floor_poll: Duration,
}

impl Default for ProofLimits {
    fn default() -> Self {
        Self {
            prove: Duration::from_secs(6 * 60),
            floor_wait: Duration::from_secs(4 * 60),
            floor_poll: Duration::from_secs(15),
        }
    }
}

/// What a person reads when the proof could not be written.
pub const NODE_PROOF_NOTE_PREFIX: &str = "Prova visiva D20: non scritta (consegna dal nodo)."; // allow-italian: note on the card

/// The worktrees lent to cards that have none of their own.
#[derive(Clone, Default)]
pub struct WorktreeLending(Arc<Mutex<HashMap<String, (u64, PreviewWorktree)>>>);

/// A loan: over when dropped.
pub struct Loan {
    lending: WorktreeLending,
    task_id: String,
    number: u64,
}

impl WorktreeLending {
    fn lent(&self) -> MutexGuard<'_, HashMap<String, (u64, PreviewWorktree)>> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn lend(&self, task_id: &str, worktree: PreviewWorktree) -> Loan {
        let mut lent = self.lent();
        let number = lent.get(task_id).map_or(0, |(n, _)| n + 1);
        lent.insert(task_id.into(), (number, worktree));
        Loan {
            lending: self.clone(),
            task_id: task_id.into(),
            number,
        }
    }

    /// The card's own worktree first, the lent one only when it has none.
    pub fn resolve(&self, task_id: &str, own: Option<PreviewWorktree>) -> Option<PreviewWorktree> {
        own.or_else(|| self.lent().get(task_id).map(|(_, wt)| wt.clone()))
    }
}

impl Drop for Loan {
    fn drop(&mut self) {
        let mut lent = self.lending.lent();
        if lent
            .get(&self.task_id)
            .is_some_and(|(n, _)| *n == self.number)
        {
            lent.remove(&self.task_id);
        }
    }
}

pub struct NodeProver {
    ports: Arc<dyn ProofPorts>,
    runner: Arc<dyn Runner>,
    lending: WorktreeLending,
    /// `scratchDir("node-proofs")`.
    root: PathBuf,
    limits: ProofLimits,
    one: Slots,
}

#[derive(Clone, Copy, Debug)]
pub struct ProofRequest<'a> {
    pub task_id: &'a str,
    pub project_id: &'a str,
    pub branch: &'a str,
}

/// The checkout of one proof. Everything it borrowed goes back when it is dropped, in the order
/// that keeps the repo safe.
struct Checkout<'a> {
    prover: &'a NodeProver,
    task_id: &'a str,
    repo: &'a str,
    path: PathBuf,
    links: Vec<PathBuf>,
    loan: Option<Loan>,
}

impl Drop for Checkout<'_> {
    fn drop(&mut self) {
        let NodeProver { ports, .. } = self.prover;
        let task_id = self.task_id;
        let prepared = self.loan.take().is_some();
        if let Err(error) = ports.stop_preview(task_id) {
            ports.log(&format!("[node-proof] stop preview {task_id}"), &error);
        }
        if prepared {
            if let Err(error) = ports.close_card(task_id) {
                ports.log(&format!("[node-proof] close card {task_id}"), &error);
            }
        }
        // A link is removed first: a recursive delete must never walk into the repo's `node_modules`.
        for link in &self.links {
            if let Err(error) = unlink(link) {
                ports.log(
                    &format!("[node-proof] unlink {}", link.display()),
                    &error.to_string(),
                );
            }
        }
        if let Err(error) = ports.discard(self.repo, &self.path) {
            ports.log(
                &format!("[node-proof] discard {}", self.path.display()),
                &error,
            );
        }
    }
}

#[cfg(windows)]
fn unlink(link: &Path) -> std::io::Result<()> {
    std::fs::remove_dir(link)
}

#[cfg(not(windows))]
fn unlink(link: &Path) -> std::io::Result<()> {
    std::fs::remove_file(link)
}

/// The dependency folders of the repo.
fn dependency_folders() -> [PathBuf; 2] {
    [
        PathBuf::from("node_modules"),
        Path::new("client").join("node_modules"),
    ]
}

impl NodeProver {
    pub fn new(
        ports: Arc<dyn ProofPorts>,
        runner: Arc<dyn Runner>,
        lending: WorktreeLending,
        root: PathBuf,
        limits: ProofLimits,
    ) -> Self {
        Self {
            ports,
            runner,
            lending,
            root,
            limits,
            one: Slots::new(1),
        }
    }

    /// The branch tip after the proof commit, or `None` when nothing was written: nothing to
    /// prove, or the reason went to a note.
    pub fn prove(&self, request: ProofRequest<'_>) -> Option<String> {
        let _turn = self.one.take();
        self.run(request)
    }

    fn git(&self, cwd: &str, args: &[&str], timeout: Duration) -> Output {
        self.runner.git(cwd, args, timeout)
    }

    /// `None` = open, else the last sentence it said.
    fn wait_for_floor(&self) -> Option<String> {
        let mut waited = Duration::ZERO;
        loop {
            let blocked = self.ports.floor_block().filter(|b| !b.is_empty())?;
            if waited >= self.limits.floor_wait {
                return Some(blocked);
            }
            std::thread::sleep(self.limits.floor_poll);
            waited += self.limits.floor_poll;
        }
    }

    #[cfg(not(windows))]
    fn link(&self, source: &Path, target: &Path) -> Result<(), String> {
        std::os::unix::fs::symlink(source, target).map_err(|e| e.to_string())
    }

    /// A junction: a symbolic link needs a privilege there.
    #[cfg(windows)]
    fn link(&self, source: &Path, target: &Path) -> Result<(), String> {
        let (source, target) = (source.to_string_lossy(), target.to_string_lossy());
        let argv = [
            "cmd",
            "/c",
            "mklink",
            "/J",
            target.as_ref(),
            source.as_ref(),
        ];
        let out = self.runner.run(&Command {
            argv: &argv,
            timeout: timeouts::QUERY,
            ..Command::default()
        });
        if out.code == 0 {
            Ok(())
        } else {
            Err(out.stderr)
        }
    }

    fn link_dependencies(&self, repo: &Path, path: &Path) -> Vec<PathBuf> {
        let mut links = Vec::new();
        for folder in dependency_folders() {
            let (source, target) = (repo.join(&folder), path.join(&folder));
            if !source.exists() || target.exists() || !target.parent().is_some_and(Path::exists) {
                continue;
            }
            match self.link(&source, &target) {
                Ok(()) => links.push(target),
                Err(error) => self
                    .ports
                    .log(&format!("[node-proof] link {}", folder.display()), &error),
            }
        }
        links
    }

    fn run(&self, request: ProofRequest<'_>) -> Option<String> {
        let ProofRequest {
            task_id,
            project_id,
            branch,
        } = request;
        let repo = self.ports.repo_path(task_id).filter(|r| !r.is_empty())?;
        let note = |text: String| {
            self.ports
                .note(task_id, &format!("{NODE_PROOF_NOTE_PREFIX} {text}"))
        };
        let reference = format!("refs/heads/{branch}");
        let before = self.git(
            &repo,
            &["rev-parse", "--verify", &reference],
            timeouts::QUERY,
        );
        if before.code != 0 {
            return None;
        }
        let delivered = trim(&before.stdout).to_string();
        // Nothing to prove: no checkout, no floor read, no server.
        if !self.ports.touches_ui(task_id, &repo, branch) {
            return None;
        }

        // Without them the preview would run a full install inside the scratch checkout.
        let home = Path::new(&repo);
        let missing = if !home.join("node_modules").exists() {
            Some("node_modules")
        } else if home.join("client").join("package.json").exists()
            && !home.join("client").join("node_modules").exists()
        {
            Some("client/node_modules")
        } else {
            None
        };
        if let Some(missing) = missing {
            note(format!("Dipendenze non installate nel checkout principale ({missing}): nessuna prova, nessun checkout creato. Installale e rimanda la card al nodo (todo).")); // allow-italian: note on the card
            return None;
        }
        if let Some(blocked) = self.wait_for_floor() {
            note(format!("{blocked} Nessun server di anteprima avviato, quindi nessuna prova: la card resta senza e il passo delle PR resta rosso. Per uscirne libera memoria o disco su questa macchina e rimanda la card al nodo (todo): la consegna rifà la prova.")); // allow-italian: note on the card
            return None;
        }

        let random = RandomState::new().hash_one(task_id) as u32;
        let path = self.root.join(format!("{}-{random:08x}", head(task_id, 8)));
        let folder = path.to_string_lossy().into_owned();
        let mut checkout = Checkout {
            prover: self,
            task_id,
            repo: &repo,
            path,
            links: Vec::new(),
            loan: None,
        };
        // Detached on the delivered COMMIT: never claims the branch.
        let added = self.git(
            &repo,
            &["worktree", "add", "--detach", &folder, &delivered],
            timeouts::LONG,
        );
        if added.code != 0 {
            let why = trim(&added.stderr);
            note(format!(
                "Non riesco a creare il checkout del ramo `{branch}`: {}.",
                if why.is_empty() {
                    "git non risponde"
                } else {
                    why
                }
            )); // allow-italian: note on the card
            return None;
        }
        checkout.links = self.link_dependencies(home, &checkout.path);
        checkout.loan = Some(self.lending.lend(
            task_id,
            PreviewWorktree {
                id: format!("node-proof-{task_id}"),
                abs_path: checkout.path.clone(),
                branch_name: branch.into(),
                project_id: project_id.into(),
            },
        ));

        match self.prepare(task_id) {
            Prepared::Done => {}
            Prepared::Late => {
                let minutes = (self.limits.prove.as_secs_f64() / 60.0 + 0.5).floor();
                note(format!("La preparazione dell'anteprima ha superato {minutes} minuti: server chiuso, checkout rimosso. Rimanda la card al nodo (todo) per riprovare.")); // allow-italian: note on the card
                return None;
            }
            Prepared::Failed(error) => {
                self.ports.log(&format!("[node-proof] {task_id}"), &error);
                note(format!("{error}."));
                return None;
            }
        }

        // The proof commit sits on the detached HEAD: the branch moves to it only if it is still
        // where it was delivered.
        let tip = self.git(&folder, &["rev-parse", "HEAD"], timeouts::QUERY);
        let tip = if tip.code == 0 {
            trim(&tip.stdout).to_string()
        } else {
            String::new()
        };
        if tip.is_empty() || tip == delivered {
            return None;
        }
        if self
            .git(
                &repo,
                &["update-ref", &reference, &tip, &delivered],
                timeouts::QUERY,
            )
            .code
            != 0
        {
            note(format!("Il ramo `{branch}` è avanzato mentre scrivevo la prova: non la sovrascrivo. Rimanda la card al nodo (todo) per rifarla.")); // allow-italian: note on the card
            return None;
        }
        Some(tip)
    }

    /// Runs the preparation up to its deadline. Past it the run is aborted and this returns only
    /// once what it started is dead: the caller removes the checkout under it.
    fn prepare(&self, task_id: &str) -> Prepared {
        let abort = Abort::default();
        let (done, outcome) = channel();
        let (ports, id, signal) = (self.ports.clone(), task_id.to_string(), abort.clone());
        std::thread::spawn(move || {
            let _ = done.send(ports.prepare(&id, &signal));
        });
        match outcome.recv_timeout(self.limits.prove) {
            Ok(Ok(())) => Prepared::Done,
            Ok(Err(error)) => Prepared::Failed(error),
            Err(RecvTimeoutError::Disconnected) => {
                Prepared::Failed("the preparation stopped".into())
            }
            Err(RecvTimeoutError::Timeout) => {
                abort.0.store(true, Ordering::SeqCst);
                if let Err(error) = self.ports.abort_settled(&abort) {
                    self.ports
                        .log(&format!("[node-proof] abort {task_id}"), &error);
                }
                Prepared::Late
            }
        }
    }
}

enum Prepared {
    Done,
    Late,
    Failed(String),
}

#[cfg(test)]
#[path = "node_delivery_proof_tests.rs"]
mod tests;
