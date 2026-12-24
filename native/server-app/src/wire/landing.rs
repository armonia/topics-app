//! `native/server-landing` in the server without Bun.
//!
//! One [`LandingHost`] implements the ports of the automatic merge. A method
//! either calls the public service of the crate that owns it, or answers
//! `not wired: <crate>::<function>`. An error always stops a land: it never
//! merges and never deletes.
//!
//! In the registry: [`LandingDesk`], what the rest of the server asks about lands.
//! [`records`] is what the other wirings call for the landing columns of a card.
//!
//! No route: `POST|GET /api/boards/:projectId/tasks/:taskId/land` are in
//! `server-tasks-api`. The timers are in [`audit`], but for the check of the
//! production checkout.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use axum::Router;
use topics_server_core::rusqlite::{Connection, OptionalExtension};
use topics_server_core::{dirs, Ctx};
use topics_server_fleet::api::processes::{run_bounded, SpawnOptions};
use topics_server_landing::api::{CommitStatus, Flow, FlowPorts, LandRunOpts, LandingTicket};
use topics_server_landing::auto_merge::{
    BuildOutcome, MergePorts, ProjectScripts, RealignOutcome, RunnerGit, SigningRunner, TaskAutoMerge, TaskMergeTarget,
};
use topics_server_landing::github::merge_queue::MergeQueue;
use topics_server_landing::history::delivery_branch_ref::{self as branch_ref, resolve_delivery_branch, DeliveryBranchDeps, DeliveryBranchRef};
use topics_server_landing::history::merged_pr_proof::{fetch_merged_pull_requests, PullRequestState};
use topics_server_landing::history::Git;
use topics_server_landing::ports::*;
use topics_server_landing::records::boot::{check_production_checkout, timers, Pass, Timer};
use topics_server_landing::records::path::{last_approval_at, last_forced_approval_at};
use topics_server_landing::records::queue::LandingQueue;
use topics_server_review::api::ci::{github_gate, github_lane, is_github_call, repo_from_remote, QUEUE_FULL_CODE};
use topics_server_shared::server::{boot_timer_delay::boot_timer_delay, project_scripts, quiet_mode::quiet_skip};
use topics_server_shared::shared::spec_duplicate_ids as spec;

use super::tasks::Board;
use crate::App;

/// A shape of one crate as the shape of another: same names in JSON.
macro_rules! reshape {
    ($value:expr => $shape:ty) => {
        serde_json::to_value(&$value).and_then(serde_json::from_value::<$shape>).map_err(|e| e.to_string())
    };
    ($value:expr) => {
        serde_json::to_value(&$value).and_then(serde_json::from_value).map_err(|e| e.to_string())
    };
}

mod audit;
mod cards;
mod flow_host;
mod merge;
pub(super) mod records;
mod review_ports;

fn not_wired(what: &str) -> String {
    format!("not wired: {what}")
}

fn refuse<T>(what: &str) -> Answer<T> {
    Err(Thrown(not_wired(what)))
}

// ---- the runner ----

/// `lib/bounded-spawn.ts` for the blocking code of the landing: the fleet's
/// bounded spawn (deadline, process group) behind the GitHub gate of review.
#[derive(Default)]
pub(crate) struct BoundedRunner {
    /// Added to every program's environment. Empty outside the tests.
    extra: Mutex<Vec<(String, String)>>,
}

impl BoundedRunner {
    fn extra(&self) -> Vec<(String, String)> {
        self.extra.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    #[cfg(test)]
    pub(crate) fn set_env(&self, name: &str, value: &str) {
        self.extra.lock().unwrap_or_else(|p| p.into_inner()).push((name.into(), value.into()));
    }

    /// Where `bin` is on the `PATH` the programs are started with.
    fn which(&self, bin: &str) -> Option<String> {
        let added = self.extra().into_iter().rev().find(|(k, _)| k == "PATH").map(|(_, v)| v);
        let path = added.map(Into::into).or_else(|| std::env::var_os("PATH"))?;
        std::env::split_paths(&path).map(|dir| dir.join(bin)).find(|p| p.is_file()).map(|p| p.to_string_lossy().into_owned())
    }
}

/// The fleet's spawn is async and the landing blocks: its own small runtime,
/// entered from a thread of its own, so a call works from any caller.
fn spawner() -> Option<&'static tokio::runtime::Runtime> {
    static RUNTIME: OnceLock<Option<tokio::runtime::Runtime>> = OnceLock::new();
    RUNTIME.get_or_init(|| tokio::runtime::Builder::new_multi_thread().worker_threads(1).thread_name("landing-spawn").enable_all().build().ok()).as_ref()
}

impl Runner for BoundedRunner {
    fn run(&self, command: &Command<'_>) -> Output {
        let failed = |why: &str| Output { code: 1, stdout: String::new(), stderr: why.to_string() };
        let Some(runtime) = spawner() else { return failed("no runtime to start a program") };
        let argv: Vec<String> = command.argv.iter().map(|a| a.to_string()).collect();
        let extra = self.extra();
        let added = !extra.is_empty() || !command.env.is_empty();
        let env = added.then(|| {
            let own = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)));
            own.chain(extra).chain(command.env.iter().map(|(k, v)| (k.to_string(), v.to_string()))).collect()
        });
        let options = SpawnOptions {
            cwd: command.cwd.map(PathBuf::from),
            env,
            stdin_data: command.stdin.map(|s| s.as_bytes().to_vec()),
            timeout: if command.timeout.is_zero() { timeouts::QUERY } else { command.timeout },
            grace: None,
        };
        let run = async {
            if is_github_call(&argv) {
                if let Err(why) = github_gate().acquire(github_lane(&argv)).await {
                    return Output { code: QUEUE_FULL_CODE as i32, stdout: String::new(), stderr: why };
                }
            }
            let result = run_bounded(&argv, options).await;
            if result.spawn_failed {
                return failed(result.spawn_error.as_deref().unwrap_or("the program could not start"));
            }
            let code = if result.timed_out { 124 } else { result.exit_code.unwrap_or(1) };
            Output { code, stdout: result.stdout, stderr: result.stderr }
        };
        std::thread::scope(|scope| scope.spawn(|| runtime.block_on(run)).join()).unwrap_or_else(|_| failed("the run stopped"))
    }
}

// ---- the ports of the automatic merge ----

#[derive(Clone)]
pub(crate) struct LandingHost {
    ctx: Ctx,
    /// Weak: the desk holding this host lives in the registry of the app.
    app: Weak<App>,
    runner: Arc<BoundedRunner>,
    /// The server's runtime: the lands run on plain threads, which have none.
    runtime: Option<tokio::runtime::Handle>,
}

impl LandingHost {
    /// A neighbour, asked when it is needed; the error names it.
    pub(super) fn find<T: std::any::Any + Send + Sync>(&self, what: &str) -> Result<Arc<T>, String> {
        self.app.upgrade().and_then(|app| app.services.find::<T>()).ok_or_else(|| not_wired(what))
    }

    /// Runs `work` where `Handle::current()` answers: the board's writer needs it.
    pub(super) fn within<T>(&self, work: impl FnOnce() -> T) -> T {
        let _inside = self.runtime.as_ref().map(|r| r.enter());
        work()
    }

    /// Waits for a future of a neighbour, from any thread.
    pub(super) fn wait<F>(&self, future: F) -> Result<F::Output, String>
    where
        F: std::future::Future + Send,
        F::Output: Send,
    {
        let runtime = self.runtime.clone().ok_or("no runtime to wait on")?;
        std::thread::scope(|scope| scope.spawn(move || runtime.block_on(future)).join().map_err(|_| "the work stopped".to_string()))
    }
}

// ---- the desk ----

/// `<state dir>/.state/merge-queue.json`.
struct QueueFile(PathBuf);

impl QueueStateFile for QueueFile {
    fn read(&self) -> Result<Option<serde_json::Value>, String> {
        match std::fs::read(&self.0) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| e.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    fn write(&self, json: &str) -> Result<(), String> {
        if let Some(folder) = self.0.parent() {
            std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
        }
        topics_server_shared::server::atomic_write::write_file_atomic(&self.0, json.as_bytes(), None).map_err(|e| e.to_string())
    }
}

/// What the rest of the server asks about lands. Every method but the lanes'
/// reads runs git or `gh`: call it off the async threads.
pub(crate) struct LandingDesk {
    pub(crate) host: LandingHost,
    /// The lanes of the lands: nothing enters them until `enqueueLand` exists.
    pub(crate) queue: LandingQueue,
    merge_queue: MergeQueue,
    auto_merge: Arc<TaskAutoMerge>,
    /// Built at the first use, when every neighbour is in the registry.
    flow: OnceLock<Arc<Flow>>,
}

// `enqueue_land`, `try_merge`, `realign` and `build_client` are for
// `server-tasks-api` and `server-dispatcher`, which are not wired yet.
#[allow(dead_code)]
impl LandingDesk {
    fn new(ctx: Ctx, app: Weak<App>, state_dir: &Path) -> Self {
        let runner = Arc::new(BoundedRunner::default());
        let host = LandingHost { ctx, app, runner: runner.clone(), runtime: tokio::runtime::Handle::try_current().ok() };
        let shared = Arc::new(host.clone());
        let signing: Arc<dyn Runner> = Arc::new(SigningRunner { runner: runner.clone(), identity: shared.clone() });
        let auto_merge = TaskAutoMerge::new(MergePorts {
            git: Arc::new(RunnerGit(signing)),
            card: shared.clone(),
            checkouts: shared.clone(),
            commits: shared.clone(),
            spec_ids: shared.clone(),
            scripts: Arc::new(ProjectScripts { runner: runner.clone(), tools: shared.clone() }),
            messages: shared.clone(),
            pulls: shared.clone(),
            steps: shared,
            log: Arc::new(|line, thrown| eprintln!("{line} {}", thrown.map_or("", |t| t.0.as_str()))),
        });
        let merge_queue = MergeQueue::new(runner, Arc::new(QueueFile(state_dir.join(".state").join("merge-queue.json"))));
        Self { host, queue: LandingQueue::default(), merge_queue, auto_merge: Arc::new(auto_merge), flow: OnceLock::new() }
    }

    /// The request flows (land, checks round, sweeps).
    pub(crate) fn flow(&self) -> &Arc<Flow> {
        self.flow.get_or_init(|| {
            let cards = Arc::new(cards::CardPorts::new(self.host.clone()));
            let review = Arc::new(review_ports::ReviewPorts::new(self.host.clone()));
            let host = Arc::new(flow_host::HostPorts::new(self.host.clone()));
            let ports = FlowPorts {
                store: cards.clone(),
                cards: cards.clone(),
                attempts: cards.clone(),
                dispatcher: cards::dispatcher(&self.host),
                host: host.clone(),
                ci: review.clone(),
                review: review.clone(),
                scheduled: review.clone(),
                thread_rules: cards,
                gate: review.clone(),
                checks: review,
                router: host,
            };
            self.host.within(|| Flow::new(ports, flow_host::options(), self.queue.clone()))
        })
    }

    /// What a land needs and this server lacks. A land is refused before it is
    /// queued: a port with no error to give would otherwise have to guess.
    fn missing(&self) -> Option<String> {
        cards::missing(&self.host).or_else(|| review_ports::missing(&self.host)).or_else(|| flow_host::missing(&self.host)).map(|what| not_wired(&what))
    }

    fn landable(&self) -> Result<&Arc<Flow>, String> {
        self.missing().map_or_else(|| Ok(self.flow()), Err)
    }

    /// `enqueueLand`. An error is a land that was not queued.
    pub(crate) fn enqueue_land(&self, project_id: &str, task_id: &str, force: bool, signer: &str) -> Result<LandingTicket, String> {
        let opts = LandRunOpts { force, signer: Some(signer.to_string()).filter(|s| !s.is_empty()), ..LandRunOpts::default() };
        let flow = self.landable()?;
        Ok(self.host.within(|| flow.enqueue_land(project_id, task_id, opts)))
    }

    /// The land behind the CI phase: only that phase calls it.
    pub(crate) fn land_direct(&self, project_id: &str, task_id: &str, opts: LandRunOpts) -> Result<LandingTicket, String> {
        let flow = self.landable()?;
        Ok(self.host.within(|| flow.land_direct(project_id, task_id, opts)))
    }

    /// A card dragged into Done: `None` when the board does not merge by itself.
    pub(crate) fn enqueue_land_on_done(&self, project_id: &str, task_id: &str, branch: &str) -> Result<Option<LandingTicket>, String> {
        let flow = self.landable()?;
        Ok(self.host.within(|| flow.enqueue_land_on_done(project_id, task_id, branch)))
    }

    /// `true`: the card stays in review, its CI said nothing yet.
    pub(crate) fn hold_done_for_silent_ci(&self, project_id: &str, task_id: &str) -> Result<bool, String> {
        let flow = self.landable()?;
        Ok(self.host.within(|| flow.hold_done_for_silent_ci(project_id, task_id)))
    }

    /// One automatic land asked by the CI phase or the sweep.
    pub(crate) fn try_auto_land(&self, project_id: &str, task_id: &str) -> Result<(), String> {
        let flow = self.landable()?;
        let lander = flow.auto_lander().ok_or("no automatic lander")?;
        self.host.within(|| lander.try_land(project_id, task_id, true)).map(|_| ()).map_err(|t| t.0)
    }

    /// The last ticket of the card; `None` when no land was ever queued for it.
    pub(crate) fn status(&self, task_id: &str) -> Option<LandingTicket> {
        self.queue.status(task_id)
    }

    pub(crate) fn realign(&self, task_id: &str) -> Result<RealignOutcome, String> {
        self.auto_merge.realign(task_id).map_err(|t| t.0)
    }

    /// `bun run build:client` (or the project's manager), and a look at `public/`.
    pub(crate) fn build_client(&self, repo: &str) -> Result<BuildOutcome, String> {
        self.auto_merge.build_client(repo).map_err(|t| t.0)
    }

    pub(crate) fn delivery_ref(&self, task_id: &str) -> Option<DeliveryBranchRef> {
        resolve_delivery_branch(&self.host, task_id)
    }

    /// Is `main` of the card's repository behind GitHub's merge queue.
    pub(crate) fn merge_queue_mode(&self, task_id: &str) -> QueueMode {
        let Some(found) = self.delivery_ref(task_id) else { return QueueMode::Unknown };
        match self.host.repo(&found.repo_path) {
            Ok(Ok(repo)) => self.merge_queue.fresh_mode(&found.repo_path, &repo),
            _ => QueueMode::Unknown,
        }
    }

    pub(crate) fn landed_by_pull_request(&self, task_id: &str, commit: &str) -> Result<bool, String> {
        self.auto_merge.landed_pull_request_proof(task_id, commit).map(|branch| branch.is_some()).map_err(|t| t.0)
    }

    pub(crate) fn runner(&self) -> &Arc<BoundedRunner> {
        &self.host.runner
    }
}

// ---- wiring ----

pub fn install(app: &Arc<App>) {
    app.services.put(Arc::new(LandingDesk::new(app.ctx.clone(), Arc::downgrade(app), &dirs::state_dir(&app.root))));
}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub fn start(app: &Arc<App>) {
    let env = topics_server_shared::api::process_env();
    if let Some(desk) = app.services.find::<LandingDesk>() {
        // Bun builds its router before any round can run.
        desk.flow();
        audit::arm(&desk, &env);
    }
    arm_production_check(app, &env);
}

/// Bun's timer of the production check; `None` in quiet mode.
fn production_timer(env: &topics_server_shared::api::Env) -> Option<Timer> {
    let delay = |d: Duration| Duration::from_millis(boot_timer_delay(d.as_millis() as f64, env) as u64);
    timers(&|what| quiet_skip(what, env), &delay).into_iter().find(|t| t.pass == Pass::ProductionCheckout)
}

/// `TOPICS_LIVE_CHECKOUT`, else the checkout the server runs from.
fn live_checkout(runner: &dyn Runner, root: &Path, env: &topics_server_shared::api::Env) -> Option<String> {
    if let Some(named) = env.get("TOPICS_LIVE_CHECKOUT").filter(|v| !v.is_empty()) {
        return Some(named.clone());
    }
    let out = runner.git(&root.to_string_lossy(), &["rev-parse", "--show-toplevel"], timeouts::QUERY);
    (out.code == 0).then(|| out.stdout.trim().to_string()).filter(|s| !s.is_empty())
}

fn arm_production_check(app: &Arc<App>, env: &topics_server_shared::api::Env) -> Option<tokio::task::JoinHandle<()>> {
    let timer = production_timer(env)?;
    let desk = app.services.find::<LandingDesk>()?;
    let script = app.root.join("scripts").join("live-checkout-check.sh").to_string_lossy().into_owned();
    let (root, env) = (app.root.clone(), env.clone());
    Some(tokio::spawn(async move {
        let runner = desk.runner().clone();
        let found = runner.clone();
        let Ok(Some(live)) = tokio::task::spawn_blocking(move || live_checkout(found.as_ref(), &root, &env)).await else { return };
        tokio::time::sleep(timer.first).await;
        loop {
            let (runner, script, live) = (runner.clone(), script.clone(), live.clone());
            if tokio::task::spawn_blocking(move || check_production_checkout(runner.as_ref(), &script, Some(&live))).await.is_err() {
                eprintln!("[live-checkout] controllo fallito"); // allow-italian: the line Bun logs
            }
            // The interval counts from the first run.
            tokio::time::sleep(timer.every).await;
        }
    }))
}


// Unix only: fake `gh` scripts and their modes.
#[cfg(all(test, unix))]
mod tests {
    use std::process::Command as Program;
    use std::sync::atomic::{AtomicU32, Ordering};

    use topics_server_landing::auto_merge::LandSkipCode;
    use topics_server_landing::records::queue::LandResult;
    use topics_server_review::ports::checks::ReviewDesk;
    use topics_server_review::ports::ci::{LandingPath, Lands};
    use topics_server_review::ports::evidence::DeliveryFiles;

    use super::super::review::ReviewHost;
    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            // Not the temporary folder: a worktree root in there is refused, and the real one of the user would be used.
            let base = std::env::current_exe().unwrap().parent().unwrap().to_path_buf();
            let path = base.join(format!("wire-landing-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
            std::fs::create_dir_all(&path).unwrap();
            Self(topics_server_core::paths::real(&path).unwrap())
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// An app on a database with the real schema.
    fn app(folder: &Folder) -> Arc<App> {
        let data = folder.0.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let file = topics_server_db::database_file_path(&data, false);
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(file), [topics_server_core::SOLE_WRITER.to_string()]),
            home: folder.0.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        App::build(ctx, folder.0.clone(), 1)
    }

    fn sql(app: &Arc<App>, statements: String) {
        let db = Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
        db.busy_timeout(Duration::from_secs(10)).unwrap();
        db.execute_batch(&format!("PRAGMA foreign_keys = OFF; {statements}")).unwrap();
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Program::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(dir).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim_end().to_owned()
    }

    fn commit(dir: &Path, file: &str, text: &str) {
        std::fs::write(dir.join(file), text).unwrap();
        git(dir, &["add", file]);
        git(dir, &["commit", "-qm", file]);
    }

    /// `main` with one commit, and `topics/card` that adds `card.txt`; the
    /// checkout stays on `main`.
    fn repository(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        git(dir, &["init", "-q", "-b", "main"]);
        git(dir, &["config", "user.name", "t"]);
        git(dir, &["config", "user.email", "t@example.invalid"]);
        commit(dir, "work.txt", "one\n");
        git(dir, &["switch", "-qc", "topics/card"]);
        commit(dir, "card.txt", "card\n");
        git(dir, &["switch", "-q", "main"]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_landed_merge_is_found_in_the_history() {
        let folder = Folder::new("landed-merge");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        let desk = app.services.get::<LandingDesk>();
        let dir = repo.to_string_lossy().into_owned();
        let found = |id: &'static str| {
            let (desk, dir) = (desk.clone(), dir.clone());
            tokio::task::spawn_blocking(move || CommitFacts::landed_merge_exists(&desk.host, &dir, id, "main").map_err(|t| t.0))
        };
        assert_eq!(found("abcdef12-0000").await.unwrap(), Ok(false));
        git(&repo, &["merge", "--no-ff", "-qm", "merge task abcdef12-0000: A card", "topics/card"]);
        assert_eq!(found("abcdef12-0000").await.unwrap(), Ok(true));
    }

    fn unsaved(dir: &Path) {
        std::fs::write(dir.join("work.txt"), "unsaved\n").unwrap();
        std::fs::write(dir.join("new.txt"), "untracked\n").unwrap();
    }

    fn unsaved_work_is_there(dir: &Path) {
        assert_eq!(std::fs::read_to_string(dir.join("work.txt")).unwrap(), "unsaved\n");
        assert_eq!(std::fs::read_to_string(dir.join("new.txt")).unwrap(), "untracked\n");
    }

    /// A card of the registered repository `repo`, delivered on `topics/card`.
    fn delivered_card(app: &Arc<App>, repo: &Path) {
        let path = repo.to_string_lossy();
        let board = topics_server_usage::projects::project_id_for_path(&path);
        sql(
            app,
            format!(
                "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p1','r','r','{path}','x','x');
                 INSERT INTO tasks (id, project_id, text, created_at, updated_at, delivery_branch, delivery_commit, status)
                   VALUES ('t1','{board}','x','x','x','topics/card','{}','review');",
                git(repo, &["rev-parse", "topics/card"])
            ),
        );
    }

    fn program(dir: &Path, name: &str, script: &str) {
        std::fs::create_dir_all(dir).unwrap();
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    }

    /// The fake programs of `bin` first on the `PATH` of the landing's runner.
    fn fake_path(desk: &LandingDesk, bin: &Path) {
        desk.runner().set_env("PATH", &format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()));
    }

    fn desk(app: &Arc<App>) -> Arc<LandingDesk> {
        app.services.get::<LandingDesk>()
    }

    /// The throwaway checkouts of a land go inside the folder of the test.
    fn worktrees_in(app: &Arc<App>, folder: &Folder) {
        let root = folder.0.join("worktrees");
        sql(app, format!("INSERT OR IGNORE INTO app_settings (id) VALUES (1); UPDATE app_settings SET worktree_root = '{}' WHERE id = 1;", root.display()));
        assert!(PathBuf::from(desk(app).host.scratch_dir("land").unwrap()).starts_with(&root), "never the real root of the user");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_land_over_a_merge_a_person_is_resolving_touches_nothing() {
        let folder = Folder::new("refused");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivered_card(&app, &repo);
        worktrees_in(&app, &folder);
        // A merge a person is resolving in the checkout.
        git(&repo, &["switch", "-qc", "other"]);
        commit(&repo, "work.txt", "theirs\n");
        git(&repo, &["switch", "-q", "main"]);
        commit(&repo, "work.txt", "ours\n");
        assert!(!Program::new("git").args(["merge", "other"]).current_dir(&repo).output().unwrap().status.success());
        std::fs::write(repo.join("work.txt"), "resolved by hand\n").unwrap();
        let (desk, head) = (desk(&app), git(&repo, &["rev-parse", "HEAD"]));

        let card = git(&repo, &["rev-parse", "topics/card"]);

        let merging = desk.clone();
        let got = tokio::task::spawn_blocking(move || merging.auto_merge.try_merge("t1", "title", None).map_err(|t| t.0)).await.unwrap();
        assert!(!Program::new("git").args(["merge-base", "--is-ancestor", &card, "main"]).current_dir(&repo).status().unwrap().success(), "{got:?}");
        // Nothing was queued: no ticket.
        assert_eq!(desk.status("t1"), None);
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(std::fs::read_to_string(repo.join("work.txt")).unwrap(), "resolved by hand\n");
        assert!(repo.join(".git/MERGE_HEAD").exists());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_realign_of_a_card_whose_folder_is_gone_deletes_nothing() {
        let folder = Folder::new("worktree");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        delivered_card(&app, &repo);
        sql(
            &app,
            "INSERT INTO worktrees (id, project_id, name, branch_name, mode, abs_path, status, created_at, updated_at)
               VALUES ('w1','p1','one','topics/card','branch','/nowhere','ready','x','x');
             INSERT INTO task_attempts (id, task_id, idx, worktree_id, state, created_at) VALUES ('a1','t1',0,'w1','done','x');"
                .into(),
        );
        worktrees_in(&app, &folder);
        let (desk, before) = (desk(&app), git(&repo, &["for-each-ref", "refs/heads"]));
        let realigning = desk.clone();
        let got = tokio::task::spawn_blocking(move || realigning.realign("t1")).await.unwrap();
        // `main` is already in the branch: nothing to bring, no ref moves.
        assert_eq!(git(&repo, &["for-each-ref", "refs/heads"]), before, "{got:?}");
        assert!(desk.host.discard("repo", repo.to_str().unwrap()).unwrap_err().0.starts_with("not a throwaway checkout"));
        assert!(repo.join("work.txt").exists());
        let found = desk.delivery_ref("t1").unwrap();
        assert_eq!((found.branch.as_str(), found.worktree_path.as_deref()), ("topics/card", Some("/nowhere")));
    }

    #[tokio::test]
    async fn the_live_checkout_advances_over_unsaved_work_and_goes_back_without_losing_it() {
        let folder = Folder::new("advance");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        let desk = desk(&app);
        let cwd = repo.to_string_lossy().into_owned();
        let (before, card) = (git(&repo, &["rev-parse", "main"]), git(&repo, &["rev-parse", "topics/card"]));
        unsaved(&repo);

        assert!(desk.host.precheck_live_checkout(&cwd, &card).unwrap().ok);
        assert!(desk.host.advance_live_checkout(&cwd, &card).unwrap().ok);
        assert_eq!(git(&repo, &["rev-parse", "main"]), card);
        unsaved_work_is_there(&repo);

        let undo = LandMerge { cwd: &cwd, branch: "main", default_branch: "topics/card", before: &before, live: true };
        assert_eq!(desk.host.undo_merge(undo).unwrap(), None);
        assert_eq!(git(&repo, &["rev-parse", "main"]), before);
        unsaved_work_is_there(&repo);
    }

    #[tokio::test]
    async fn an_untracked_file_in_the_way_stops_the_advance() {
        let folder = Folder::new("collision");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        std::fs::write(repo.join("card.txt"), "mine, never committed\n").unwrap();
        let (cwd, main) = (repo.to_string_lossy().into_owned(), git(&repo, &["rev-parse", "main"]));
        let got = desk(&app).host.advance_live_checkout(&cwd, "topics/card").unwrap();
        assert_eq!((got.ok, got.code), (false, Some(LandSkipCode::UntrackedCollision)));
        assert_eq!(git(&repo, &["rev-parse", "main"]), main);
        assert_eq!(std::fs::read_to_string(repo.join("card.txt")).unwrap(), "mine, never committed\n");
    }

    #[tokio::test]
    async fn review_reads_the_delivery_the_queue_mode_and_github_through_a_fake_gh() {
        let folder = Folder::new("review");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        repository(&repo);
        git(&repo, &["remote", "add", "origin", "git@github.com:owner/name.git"]);
        delivered_card(&app, &repo);
        let (desk, host) = (desk(&app), app.services.get::<ReviewHost>());
        let bin = folder.0.join("bin");
        program(
            &bin,
            "gh",
            r#"case "$1 $2" in
  "api graphql") echo '{"data":{"repository":{"mergeQueue":{"url":"u"}}}}' ;;
  "pr list") echo '[{"mergeable":"CONFLICTING"}]' ;;
  "run list") echo 'completed:success' ;;
  *) exit 1 ;;
esac"#,
        );
        fake_path(&desk, &bin);

        assert_eq!(Lands::integration_repo(&*host, "t1").await.as_deref(), repo.to_str());
        assert_eq!(Lands::merge_queue_mode(&*host, "t1").await.unwrap(), "on");
        assert_eq!(Lands::merge_queue_mode(&*host, "gone").await.unwrap(), "unknown");
        assert!(dirs::state_dir(&app.root).join(".state/merge-queue.json").exists());
        assert_eq!(ReviewDesk::review_pr_mergeable(&*host, "t1", "topics/card").await.as_deref(), Some("CONFLICTING"));
        let task = topics_server_review::ports::checks::SweepTask { id: "t1".into(), delivery_commit: Some("abc".into()), ..Default::default() };
        assert!(ReviewDesk::github_ci_green(&*host, &task).await);
        let card = git(&repo, &["rev-parse", "topics/card"]);
        assert_eq!(DeliveryFiles::files(&*host, "t1", &card).await.unwrap(), Some(vec!["card.txt".to_string()]));
        assert_eq!(DeliveryFiles::files(&*host, "gone", &card).await.unwrap(), None);

        // `gh` that fails is no answer.
        program(&bin, "gh", "exit 1");
        assert!(!ReviewDesk::github_ci_green(&*host, &task).await);
        assert_eq!(ReviewDesk::review_pr_mergeable(&*host, "t1", "topics/card").await, None);
    }

    #[tokio::test]
    async fn review_sees_the_tickets_of_the_queue_and_the_stalled_cards() {
        let folder = Folder::new("queue");
        let app = app(&folder);
        let (desk, host) = (desk(&app), app.services.get::<ReviewHost>());
        desk.queue.enqueue("repo", "t1", || Ok(Some(LandResult { outcome: Some(topics_server_landing::api::LandOutcome::Waiting), reason: None })));
        let settled = Lands::when_landed(&*host, "t1").await.unwrap().unwrap();
        assert_eq!((settled["phase"].as_str(), settled["outcome"].as_str()), (Some("settled"), Some("waiting")));
        let status = Lands::land_status(&*host, "t1").await.unwrap();
        assert_eq!((status.phase.as_str(), status.outcome.as_deref()), ("settled", Some("waiting")));

        sql(&app, "INSERT INTO tasks (id, project_id, text, created_at, updated_at, stage, land_intent, land_intent_at) VALUES ('t2','p','x','x','x','ci','human','2000-01-01T00:00:00.000Z');".into());
        let stalled = LandingPath::stalled(&*host, topics_server_core::js::now_ms(), &[]).await.unwrap();
        assert_eq!(stalled.iter().map(|c| c.task_id.as_str()).collect::<Vec<_>>(), ["t2"]);
        assert_eq!(LandingPath::stall_minutes(&*host), 60);
    }

    #[tokio::test]
    async fn a_build_that_leaves_no_bundle_is_not_a_success() {
        let folder = Folder::new("build");
        let app = app(&folder);
        let repo = folder.0.join("repo");
        std::fs::create_dir_all(repo.join("public")).unwrap();
        std::fs::write(repo.join("bun.lock"), "").unwrap();
        let (desk, bin) = (desk(&app), folder.0.join("bin"));
        program(&bin, "bun", "echo \"$@\" >> ran");
        fake_path(&desk, &bin);
        let out = desk.build_client(repo.to_str().unwrap()).unwrap();
        assert_eq!(out.code, 2);
        assert!(out.artifact.is_some(), "{out:?}");
        assert_eq!(std::fs::read_to_string(repo.join("ran")).unwrap(), "run build:client\nrun build:client\n");
    }

    #[tokio::test]
    async fn the_runner_passes_stdin_and_environment_and_kills_what_runs_too_long() {
        let runner = BoundedRunner::default();
        let run = |script: &str, timeout| runner.run(&Command { argv: &["sh", "-c", script], env: &[("WORD", "set")], stdin: Some("in"), timeout, cwd: None });
        let out = run("echo $WORD; cat", Duration::from_secs(20));
        assert_eq!((out.code, out.stdout.as_str()), (0, "set\nin"));
        assert_eq!(run("sleep 30", Duration::from_millis(200)).code, 124);
        assert_eq!(runner.run(&Command { argv: &["no-such-program-here"], ..Default::default() }).code, 1);
    }

    #[tokio::test]
    async fn the_pure_ports_answer_from_their_owners() {
        let folder = Folder::new("pure");
        let app = app(&folder);
        let desk = desk(&app);
        let text = "### Requirement: AB-01 — one\n### Requirement: AB-01 — two\n";
        let plans = desk.host.plan_duplicate_ids(text, Some("### Requirement: AB-01 — one\n")).unwrap();
        assert!(matches!(plans.as_slice(), [DuplicatePlan::Renumber { id, new_id, .. }] if id == "AB-01" && new_id == "AB-02"), "{plans:?}");
        assert_eq!(desk.host.approved_at("t1").unwrap(), None);
        assert!(desk.host.commit_status("/r", "a", "main").is_err());
        assert!(desk.host.refused("/r", "a", "m").is_err());
    }

    #[tokio::test]
    async fn the_production_check_is_timed_as_in_bun_and_quiet_mode_arms_nothing() {
        let env = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<topics_server_shared::api::Env>();
        let timer = production_timer(&env(&[])).unwrap();
        assert_eq!((timer.first, timer.every), (Duration::from_secs(540), Duration::from_secs(600)));

        let folder = Folder::new("production");
        let app = app(&folder);
        let live = folder.0.join("live");
        std::fs::create_dir_all(&live).unwrap();
        program(&app.root.join("scripts"), "live-checkout-check.sh", "echo \"$1\" >> \"$1/asked\"");
        let named = live.to_string_lossy().into_owned();
        assert!(arm_production_check(&app, &env(&[("TOPICS_QUIET", "1"), ("TOPICS_LIVE_CHECKOUT", &named)])).is_none());

        let task = arm_production_check(&app, &env(&[("TOPICS_LIVE_CHECKOUT", &named), ("TOPICS_TEST_BOOT_TIMER_MS", "10")])).unwrap();
        for _ in 0..200 {
            if live.join("asked").exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        task.abort();
        assert_eq!(std::fs::read_to_string(live.join("asked")).unwrap(), format!("{named}\n"));
    }
}
