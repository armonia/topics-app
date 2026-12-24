//! `ports::ci`: the measure of a batch of cards merged on top of main.
//!
//! The queue that asks for it is `create_integration_queue` of `server-review`.

use tokio::runtime::Handle;
use topics_server_review::api::ci::{
    await_ci_evidence, close_ci_draft, github_gate, is_github_call, rerun_failed, AwaitCi, Capped, CiInput, CiStep, Gh, Lane, OnFault, RateGate,
};
use topics_server_system_around::integrations::integration_measure::{measure_integration, IntegrationCard};
use topics_server_system_around::integrations::ports as around;

use super::*;

/// `SPAWN_TIMEOUT.write`.
const GIT_WRITE: Duration = Duration::from_secs(120);
/// `INTEGRATION_BRANCH_PREFIX` of `services/own-commits.ts`.
const BRANCH_PREFIX: &str = "topics/integrazione-"; // allow-italian: the branch names of the board
/// The folder of these checkouts under the worktree root (`worktree-scratch.ts`).
const SCRATCH: [&str; 2] = ["_scratch", "integrazione"]; // allow-italian: the folder Bun sweeps
/// The message of `ChecksInterruptedError`.
const INTERRUPTED: &str = "pre-review checks interrupted by the server shutdown: no verdict recorded";

fn unmeasured(why: String) -> ci::Measure {
    ci::Measure { verdict: "unmeasured".into(), why: Some(why), ..ci::Measure::default() }
}

impl ci::Integration for ReviewHost {
    asynk!(fn measure<'a, 'b, 'c>(&'z self, repo: &'a str, cards: &'b [(String, String)], checks: &'c [ci::ReviewCheck]) -> ci::Measure {
        match BatchHost::new(self) {
            Ok(host) => host.measure(repo, cards, checks).await,
            Err(why) => unmeasured(why),
        }
    });
}

/// What one measure runs on. Its methods block: they run on a blocking thread
/// and hand the async half to the runtime.
struct BatchHost {
    host: ReviewHost,
    runtime: Handle,
    /// git and `gh` of the CI port.
    spawn: Arc<dyn Spawn>,
    /// The one queue of the calls that reach GitHub.
    gate: RateGate,
    stopping: Arc<dyn Fn() -> bool + Send + Sync>,
    /// `None`: the worktree root of the settings.
    worktrees: Option<PathBuf>,
}

impl BatchHost {
    fn new(host: &ReviewHost) -> Result<Self, String> {
        let asked = host.clone();
        Ok(Self {
            host: host.clone(),
            runtime: Handle::try_current().map_err(|e| e.to_string())?,
            spawn: Arc::new(Capped { priority: Arc::new(host.clone()) }),
            gate: github_gate().clone(),
            // `reviewChecksStopping`. Without `Brakes` in the registry only a server
            // already gone stops the wait.
            stopping: Arc::new(move || asked.0.app.strong_count() == 0 || asked.find::<checks_api::Brakes>().is_some_and(|b| b.stopping())),
            worktrees: None,
        })
    }

    async fn measure(self, repo: &str, cards: &[(String, String)], checks: &[ci::ReviewCheck]) -> ci::Measure {
        // Bun reads "every row is green" on an empty list as a pass.
        if checks.is_empty() {
            return unmeasured("la board non dichiara nessuna riga della CI".into()); // allow-italian: card text
        }
        let repo = repo.to_string();
        let cards: Vec<IntegrationCard> = cards.iter().map(|(task_id, commit)| IntegrationCard { task_id: task_id.clone(), commit: commit.clone() }).collect();
        let checks: Result<Vec<Value>, String> = reshape!(checks);
        let checks = match checks {
            Ok(checks) => checks,
            Err(why) => return unmeasured(why),
        };
        let done = tokio::task::spawn_blocking(move || measure_integration(&self, &repo, &cards, &checks)).await;
        match done {
            Ok(Ok(out)) => ci::Measure {
                measured: out.measured,
                conflicts: out.conflicts.into_iter().map(|c| ci::Conflict { task_id: c.task_id, why: c.why }).collect(),
                verdict: out.verdict.into(),
                // Absent (nothing merged) and null (no commit built) read the same to the queue.
                commit: out.commit.flatten(),
                why: out.why,
                fault: out.fault,
            },
            Ok(Err(why)) => unmeasured(why),
            Err(stopped) => unmeasured(stopped.to_string()),
        }
    }

    fn gh(&self) -> Gh {
        Gh { spawn: self.spawn.clone(), home: self.host.0.root.to_string_lossy().into_owned() }
    }

    fn worktree_root(&self) -> Result<PathBuf, String> {
        if let Some(root) = &self.worktrees {
            return Ok(root.clone());
        }
        let env = self.host.find::<topics_server_projects::Env>().ok_or_else(|| not_wired("server-projects::Env (worktree root)"))?;
        self.host.read_now(|db| Ok(topics_server_projects::worktree_root(&env, db))).map(PathBuf::from)
    }
}

impl around::Git for BatchHost {
    /// `runGit`: every failure is an exit code, never an error.
    fn git(&self, cwd: &str, args: &[&str], env: &[(&str, &str)]) -> Result<around::GitOut, String> {
        let argv: Vec<String> = std::iter::once("git").chain(args.iter().copied()).map(str::to_string).collect();
        if is_github_call(&argv) {
            if let Err(stderr) = self.runtime.block_on(self.gate.acquire(Lane::High)) {
                return Ok(around::GitOut { code: 1, stdout: String::new(), stderr });
            }
        }
        let env = std::iter::once(("GIT_TERMINAL_PROMPT", "0")).chain(env.iter().copied()).map(|(k, v)| (k.to_string(), v.to_string())).collect();
        let out = topics_server_worktrees::api::run_git(Path::new(cwd), args, env, GIT_WRITE);
        Ok(around::GitOut { code: out.code, stdout: out.stdout, stderr: out.stderr })
    }
}

impl around::IntegrationHost for BatchHost {
    fn integration_branch_prefix(&self) -> String {
        BRANCH_PREFIX.into()
    }

    fn scratch_root(&self) -> Result<PathBuf, String> {
        let dir = SCRATCH.iter().fold(self.worktree_root()?, |dir, name| dir.join(name));
        std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        Ok(dir)
    }

    fn await_ci(&self, cwd: &str, sha: &str, task_id: &str, checks: &[Value]) -> Result<(Vec<Value>, Option<(String, String)>), String> {
        let checks: Vec<ci::ReviewCheck> = reshape!(checks)?;
        let fault: Arc<Mutex<Option<(String, String)>>> = Arc::default();
        let heard = fault.clone();
        let on_fault: Arc<OnFault> = Arc::new(move |step: CiStep, error: &str| {
            *heard.lock().unwrap_or_else(|p| p.into_inner()) = Some((step.name().to_string(), error.to_string()));
        });
        let deps = AwaitCi::new(Arc::new(self.gh()), Arc::new(self.host.clone()), self.stopping.clone());
        let input = CiInput { cwd: cwd.into(), sha: sha.into(), task_id: task_id.into(), checks, branch: None, on_fault: Some(on_fault) };
        let runs = self.runtime.block_on(await_ci_evidence(&input, &deps)).map_err(|_| INTERRUPTED.to_string())?;
        let runs: Vec<Value> = reshape!(runs)?;
        let fault = fault.lock().unwrap_or_else(|p| p.into_inner()).take();
        Ok((runs, fault))
    }

    /// Housekeeping: what it could not do is not the verdict's business, as in Bun.
    fn close_draft(&self, cwd: &str, branch: &str, reason: &str) -> Result<(), String> {
        self.runtime.block_on(close_ci_draft(&self.gh(), cwd, branch, reason, true));
        Ok(())
    }

    fn rerun_failed(&self, cwd: &str, sha: &str) -> Result<bool, String> {
        Ok(self.runtime.block_on(rerun_failed(&*self.spawn, cwd, sha)))
    }

    fn describe_red(&self, runs: &[Value], commit: &str) -> String {
        let runs: Result<Vec<cp::CheckRun>, String> = reshape!(runs);
        match runs {
            Ok(runs) => checks_api::format_checks_comment(&self.host, &runs, Some(commit)),
            Err(e) => format!("la CI di `{commit}` è rossa ({e})"), // allow-italian: card text
        }
    }

    fn log(&self, line: &str) {
        eprintln!("{line}");
    }
}

#[cfg(test)]
mod tests {
    use topics_server_tasks::pure::board_contract::UNIT_CI_CHECK;

    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("wire-integration-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(topics_server_core::paths::real(&path).unwrap())
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A machine without `gh`, whose origin reads as a GitHub repository. Any
    /// other git call goes to the real git, whose origin is a local folder.
    #[derive(Default)]
    struct NoGh {
        asked_gh: Mutex<usize>,
    }

    impl Spawn for NoGh {
        fn run<'a, 'b, 'c, 'future>(&'a self, argv: &'b [String], cwd: &'c str, _cap_ms: u64) -> Pin<Box<dyn Future<Output = Spawned> + Send + 'future>>
        where
            'a: 'future,
            'b: 'future,
            'c: 'future,
            Self: 'future,
        {
            Box::pin(async move {
                if argv[0] == "gh" {
                    *self.asked_gh.lock().unwrap() += 1;
                    return Spawned { code: 127, out: String::new(), err: "spawn gh ENOENT".into() };
                }
                if argv[1..] == ["remote", "get-url", "origin"] {
                    return Spawned { code: 0, out: "https://github.com/acme/app.git\n".into(), err: String::new() };
                }
                let out = Command::new(&argv[0]).args(&argv[1..]).current_dir(cwd).output().unwrap();
                Spawned {
                    code: out.status.code().map_or(1, i64::from),
                    out: String::from_utf8_lossy(&out.stdout).into_owned(),
                    err: String::from_utf8_lossy(&out.stderr).into_owned(),
                }
            })
        }
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git").args(args).current_dir(dir).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    /// `main`, on a local origin too, and one branch off it per `(name, text)`:
    /// each writes its own text in the same file.
    fn repository(folder: &Folder, branches: &[(&str, &str)]) -> (String, Vec<(String, String)>) {
        let (repo, origin) = (folder.0.join("repo"), folder.0.join("origin.git"));
        for dir in [&repo, &origin] {
            std::fs::create_dir_all(dir).unwrap();
        }
        git(&origin, &["init", "-q", "--bare", "-b", "main"]);
        git(&repo, &["init", "-q", "-b", "main"]);
        for (key, value) in [("user.name", "t"), ("user.email", "t@example.invalid"), ("commit.gpgsign", "false"), ("core.hooksPath", "/dev/null")] {
            git(&repo, &["config", key, value]);
        }
        let commit = |text: &str| {
            std::fs::write(repo.join("work.txt"), text).unwrap();
            git(&repo, &["add", "work.txt"]);
            git(&repo, &["commit", "-qm", "work"]);
            git(&repo, &["rev-parse", "HEAD"])
        };
        commit("base\n");
        git(&repo, &["remote", "add", "origin", &origin.to_string_lossy()]);
        git(&repo, &["push", "-q", "origin", "main"]);
        let mut cards = Vec::new();
        for (name, text) in branches {
            git(&repo, &["switch", "-qc", name, "main"]);
            cards.push((name.to_string(), commit(text)));
        }
        git(&repo, &["switch", "-q", "main"]);
        (repo.to_string_lossy().into_owned(), cards)
    }

    fn batch(folder: &Folder, spawn: Arc<NoGh>) -> BatchHost {
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: Db::new(None, Vec::<String>::new()),
            home: folder.0.join("home"),
            data_dir: folder.0.join("data"),
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        let inner = Inner { app: Weak::new(), ctx, root: folder.0.clone(), runs: Mutex::default(), stale_checks: Default::default(), peaks: OnceLock::new() };
        BatchHost {
            host: ReviewHost(Arc::new(inner)),
            runtime: Handle::current(),
            spawn,
            // Its own gate: the timer of the shared one dies with the runtime of another test.
            gate: RateGate::new(1_000.0, 1_000.0, None),
            stopping: Arc::new(|| false),
            worktrees: Some(folder.0.join("worktrees")),
        }
    }

    fn unit() -> Vec<ci::ReviewCheck> {
        vec![ci::ReviewCheck { name: "unit".into(), cmd: UNIT_CI_CHECK.1.to_string() }]
    }

    fn nothing_is_left(folder: &Folder, repo: &str) {
        let repo = Path::new(repo);
        assert_eq!(git(repo, &["worktree", "list", "--porcelain"]).matches("worktree ").count(), 1);
        assert_eq!(git(repo, &["for-each-ref", "--format=%(refname)", &format!("refs/heads/{BRANCH_PREFIX}*")]), "");
        let scratch = SCRATCH.iter().fold(folder.0.join("worktrees"), |dir, name| dir.join(name));
        assert_eq!(std::fs::read_dir(scratch).unwrap().count(), 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_second_of_two_cards_on_the_same_line_is_a_conflict() {
        let folder = Folder::new("conflict");
        let (repo, cards) = repository(&folder, &[("card-one", "one\n"), ("card-two", "two\n")]);
        let out = batch(&folder, Arc::default()).measure(&repo, &cards, &unit()).await;
        assert_eq!(out.measured, ["card-one"]);
        assert_eq!(out.conflicts.len(), 1);
        assert_eq!(out.conflicts[0].task_id, "card-two");
        assert!(out.conflicts[0].why.contains("work.txt"), "{}", out.conflicts[0].why);
        assert_eq!(out.verdict, "unmeasured");
        assert!(out.commit.is_some());
        nothing_is_left(&folder, &repo);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn without_gh_a_clean_batch_is_never_a_pass() {
        let folder = Folder::new("no-gh");
        let (repo, cards) = repository(&folder, &[("card-one", "one\n")]);
        let spawn = Arc::new(NoGh::default());
        let out = batch(&folder, spawn.clone()).measure(&repo, &cards, &unit()).await;
        assert!(*spawn.asked_gh.lock().unwrap() > 0, "the measure never reached gh: {out:?}");
        assert_eq!((out.verdict.as_str(), out.measured.as_slice()), ("unmeasured", &["card-one".to_string()][..]));
        assert!(out.why.is_some_and(|why| !why.is_empty()));
        nothing_is_left(&folder, &repo);

        let out = batch(&folder, spawn).measure(&repo, &cards, &[]).await;
        assert_eq!(out.verdict, "unmeasured");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_folder_that_is_no_repository_is_unmeasured_with_a_reason() {
        let folder = Folder::new("no-repository");
        let missing = folder.0.join("missing").to_string_lossy().into_owned();
        let out = batch(&folder, Arc::default()).measure(&missing, &[("card".into(), "abc".into())], &unit()).await;
        assert_eq!(out.verdict, "unmeasured");
        assert!(out.why.is_some_and(|why| !why.is_empty()));
    }
}
