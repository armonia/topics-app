//! The runs against GitHub: the measure of a batch of cards on main
//! (`server-system-around::integrations::integration_measure` over the CI wait of
//! `server-review`), the queue around it (`server-capacity`), the CI of main and
//! the CI phase that watches it.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_capacity::ports::IntegrationBoard;
use topics_server_landing::history::delivery_branch_ref::DeliveryBranchDeps;
use topics_server_capacity::queues::integration::{Guilty, IntegrationMeasure, IntegrationQueue};
use topics_server_review::api::ci::{self as ci_api, Spawn, Spawned};
use topics_server_review::ports::ci;
use topics_server_system_around::integrations::integration_measure::{measure_integration, IntegrationCard};
use topics_server_system_around::integrations::ports as system;
use tokio::runtime::Handle;

use super::{not_wired, rounds, ReviewHost, RunnerSpawn};
use crate::wire::landing::LandingDesk;

/// `INTEGRATION_BRANCH_PREFIX` of `services/own-commits.ts`.
const BRANCH_PREFIX: &str = "topics/integrazione-"; // allow-italian: the branch names of the board
/// `SPAWN_TIMEOUT.write` of `scripts/lib/git/bounded-spawn.ts`.
const GIT_MS: u64 = 120_000;

/// The worktree root. Found in the registry, else the one of `server-projects`.
pub(crate) struct WorktreeRoot(pub PathBuf);

impl ReviewHost {
    /// `spawnCapped`: every `gh` call with its deadline and its process group.
    pub(super) fn capped(&self) -> Arc<dyn ci_api::Spawn> {
        // A test that fakes `gh` for the landing fakes it here too.
        #[cfg(test)]
        if let Some(desk) = self.find::<LandingDesk>().filter(|desk| desk.runner().is_faked()) {
            return Arc::new(super::RunnerSpawn(desk.runner().clone()));
        }
        Arc::new(ci_api::Capped { priority: Arc::new(self.clone()) })
    }

    pub(crate) fn github(&self) -> Arc<ci_api::Gh> {
        Arc::new(ci_api::Gh { spawn: self.capped(), home: self.0.root.to_string_lossy().into_owned() })
    }

    /// `{worktree root}/_scratch/integrazione`, made.
    fn scratch_root(&self) -> Result<PathBuf, String> {
        let root = match self.find::<WorktreeRoot>() {
            Some(given) => given.0.clone(),
            None => {
                let projects = self.find::<topics_server_projects::Env>().ok_or_else(|| super::not_wired("server-projects::Env (no worktree root)"))?;
                PathBuf::from(self.read_now(|db| Ok(topics_server_projects::worktree_root(&projects, db)))?)
            }
        };
        let dir = root.join("_scratch").join("integrazione"); // allow-italian: the folder Bun makes
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(dir)
    }
}

/// The host of one integration measure. Blocking: it lives on a blocking thread
/// and waits there for the CI.
struct Measuring {
    host: ReviewHost,
    runtime: Handle,
}

impl system::Git for Measuring {
    fn git(&self, cwd: &str, args: &[&str], env: &[(&str, &str)]) -> Result<system::GitOut, String> {
        let mut all = vec![("GIT_TERMINAL_PROMPT".to_string(), "0".to_string())];
        all.extend(env.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        let out = topics_server_worktrees::api::run_git(Path::new(cwd), args, all, Duration::from_millis(GIT_MS));
        Ok(system::GitOut { code: out.code, stdout: out.stdout, stderr: out.stderr })
    }
}

impl system::IntegrationHost for Measuring {
    fn integration_branch_prefix(&self) -> String {
        BRANCH_PREFIX.to_string()
    }
    fn scratch_root(&self) -> Result<PathBuf, String> {
        self.host.scratch_root()
    }
    fn await_ci(&self, cwd: &str, sha: &str, task_id: &str, checks: &[Value]) -> Result<(Vec<Value>, Option<(String, String)>), String> {
        let checks: Vec<ci::ReviewCheck> = checks.iter().map(|c| serde_json::from_value(c.clone())).collect::<Result<_, _>>().map_err(|e| e.to_string())?;
        let fault = Arc::new(std::sync::Mutex::new(None));
        let heard = fault.clone();
        let input = ci_api::CiInput {
            cwd: cwd.into(),
            sha: sha.into(),
            task_id: task_id.into(),
            checks,
            branch: None,
            on_fault: Some(Arc::new(move |step: ci_api::CiStep, error: &str| *super::lock(&heard) = Some((step.name().to_string(), error.to_string())))),
        };
        // No checks brakes run in this server, so nothing stops the wait.
        let wait = ci_api::AwaitCi::new(self.host.github(), Arc::new(self.host.clone()), Arc::new(|| false));
        let runs = self.runtime.block_on(ci_api::await_ci_evidence(&input, &wait)).map_err(|_| "the checks were stopped with the server".to_string())?;
        let fault = super::lock(&fault).take();
        Ok((rounds::run_values(&runs), fault))
    }
    fn close_draft(&self, cwd: &str, branch: &str, reason: &str) -> Result<(), String> {
        let gh = self.host.github();
        let done = self.runtime.block_on(ci_api::close_ci_draft(&*gh, cwd, branch, reason, true, false));
        done.problems.iter().for_each(|p| eprintln!("[integration] {p}"));
        Ok(())
    }
    fn rerun_failed(&self, cwd: &str, sha: &str) -> Result<bool, String> {
        let spawn = self.host.capped();
        Ok(self.runtime.block_on(ci_api::rerun_failed(&*spawn, cwd, sha)))
    }
    fn describe_red(&self, runs: &[Value], commit: &str) -> String {
        let runs: Vec<ci::CheckRun> = runs.iter().filter_map(|r| serde_json::from_value(r.clone()).ok()).collect();
        self.host.comment_of(&runs, Some(commit))
    }
    fn log(&self, line: &str) {
        eprintln!("{line}");
    }
}

fn unmeasured(why: String) -> ci::Measure {
    ci::Measure { verdict: "unmeasured".into(), why: Some(why), ..ci::Measure::default() }
}

/// `measureIntegration`, off the async threads.
pub(super) async fn measure(host: ReviewHost, repo: &str, cards: &[(String, String)], checks: &[ci::ReviewCheck]) -> ci::Measure {
    let repo = repo.to_string();
    let cards: Vec<IntegrationCard> = cards.iter().map(|(task_id, commit)| IntegrationCard { task_id: task_id.clone(), commit: commit.clone() }).collect();
    let checks: Vec<Value> = checks.iter().map(|c| json!({ "name": c.name, "cmd": c.cmd })).collect();
    // A commit is an argument of git: one that reads as an option is not merged.
    if cards.iter().any(|c| c.commit.starts_with('-')) {
        return unmeasured("a delivery commit is not a commit".into());
    }
    let runtime = Handle::current();
    let measured = tokio::task::spawn_blocking(move || {
        let measuring = Measuring { host, runtime };
        measure_integration(&measuring, &repo, &cards, &checks)
    })
    .await;
    match measured {
        Ok(Ok(found)) => reshape!(found).unwrap_or_else(unmeasured),
        Ok(Err(why)) => unmeasured(why),
        Err(error) => unmeasured(error.to_string()),
    }
}

// ---- the queue ----

/// The hooks of the CI phase as the board of the queue of `server-capacity`.
struct Lane(Arc<dyn ci::QueueHooks>);

/// The queue asks some things synchronously, from its own task.
fn now<T>(answer: impl Future<Output = T>) -> T {
    tokio::task::block_in_place(|| Handle::current().block_on(answer))
}

impl IntegrationBoard for Lane {
    async fn measure(&self, project_id: &str, task_ids: &[String]) -> Result<IntegrationMeasure, String> {
        reshape!(self.0.measure(project_id, task_ids).await?)
    }
    async fn land(&self, project_id: &str, task_id: &str) -> Result<(), String> {
        self.0.land(project_id, task_id).await
    }
    async fn bounce(&self, project_id: &str, task_id: &str, why: &str) -> Result<(), String> {
        self.0.bounce(project_id, task_id, why).await
    }
    fn still_wanted(&self, project_id: &str, task_id: &str) -> Result<bool, String> {
        Ok(now(self.0.still_wanted(project_id, task_id)))
    }
    fn solo(&self, project_id: &str, task_id: &str) -> Result<bool, String> {
        Ok(now(self.0.solo(project_id, task_id)))
    }
    fn give_up(&self, project_id: &str, task_id: &str, why: &str) -> Option<Result<(), String>> {
        now(self.0.give_up(project_id, task_id, why));
        Some(Ok(()))
    }
    /// Only the queue of the landed cards closes marks, and only it asks.
    fn abandons(&self) -> bool {
        self.0.landed()
    }
    fn abandon(&self, project_id: &str, task_id: &str, why: &str) -> Result<(), String> {
        now(self.0.abandon(project_id, task_id, why)).unwrap_or_else(|| Err("this queue closes no mark".into()))
    }
    fn dropped(&self, project_id: &str, task_id: &str) {
        now(self.0.dropped(project_id, task_id));
    }
    fn note(&self, task_id: &str, text: &str) {
        now(self.0.note(task_id, text));
    }
    fn on_green(&self, task_id: &str) {
        now(self.0.on_green(task_id));
    }
    fn log(&self, line: &str) {
        eprintln!("{line}");
    }
    async fn via_merge_queue(&self, project_id: &str, task_id: &str) -> Result<bool, String> {
        Ok(self.0.via_merge_queue(project_id, task_id).await)
    }
    async fn already_merged(&self, project_id: &str, task_id: &str) -> Result<bool, String> {
        Ok(self.0.already_merged(project_id, task_id).await)
    }
    fn landed(&self) -> bool {
        self.0.landed()
    }
    async fn bisect(&self, project_id: &str, task_ids: &[String], _why: &str) -> Result<Option<Guilty>, String> {
        match self.0.bisect(project_id, task_ids).await {
            Some(found) => reshape!(found).map(Some),
            None => Ok(None),
        }
    }
}

struct Queue(IntegrationQueue<Lane>);

impl ci::IntegrationQueue for Queue {
    fn request(&self, project_id: &str, task_id: &str) {
        self.0.request(project_id, task_id);
    }
    fn pending(&self, project_id: &str) -> Vec<String> {
        self.0.pending(project_id)
    }
    asynk!(fn idle<'a>(&'z self, project_id: &'a str) -> () {
        self.0.idle(project_id).await;
    });
}

/// `createIntegrationQueue` on the hooks of the phase.
pub(super) fn make_queue() -> ci_api::MakeQueue {
    Arc::new(|hooks| {
        let collect = hooks.collect_ms();
        Arc::new(Queue(IntegrationQueue::new(Lane(hooks), None, collect)))
    })
}

// ---- the CI of main ----

impl ci_api::MainCi for ReviewHost {
    // Only a registered project is found, as in the landing's own lookup.
    asynk!(fn port<'a>(&'z self, project_id: &'a str) -> Option<Arc<dyn ci_api::MainCiPort>> {
        let desk = self.find::<LandingDesk>()?;
        let project = project_id.to_string();
        let repo = tokio::task::spawn_blocking(move || desk.host.board_repo_path(&project)).await.ok().flatten()?;
        let port = ci_api::RealMainCi::new(&repo, Arc::new(self.clone()), self.github(), self.capped());
        Some(Arc::new(port) as Arc<dyn ci_api::MainCiPort>)
    });
}

/// The landing's runner, looked up at each run: the host is built before it.
struct Late(ReviewHost);

impl Spawn for Late {
    fn run<'a, 'b, 'c, 'future>(&'a self, argv: &'b [String], cwd: &'c str, cap_ms: u64) -> Pin<Box<dyn Future<Output = Spawned> + Send + 'future>>
    where
        'a: 'future,
        'b: 'future,
        'c: 'future,
        Self: 'future,
    {
        let Some(desk) = self.0.find::<LandingDesk>() else {
            let said = Spawned { code: 1, out: String::new(), err: not_wired("server-landing::LandingDesk") };
            return Box::pin(async move { said });
        };
        let (runner, argv, cwd) = (RunnerSpawn(desk.runner().clone()), argv.to_vec(), cwd.to_string());
        Box::pin(async move { runner.run(&argv, &cwd, cap_ms).await })
    }
}

/// `attachCardEvidence` over this host: the pictures go under `~/.topics/media`.
pub(crate) fn card_pictures(host: &ReviewHost) -> ci_api::CardPictures {
    let shared = Arc::new(host.clone());
    let topics = std::env::var_os("TOPICS_HOME").filter(|v| !v.is_empty()).map_or_else(|| host.0.ctx.home.join(".topics"), Into::into);
    ci_api::CardPictures { board: shared.clone(), pictures: shared, spawn: Arc::new(Late(host.clone())), media: topics.join("media") }
}

/// The CI phase over this host: the watch of main and the send-back of a red card.
/// The one in the registry also takes the lands of a board with a phase
/// (`landing::flow`).
pub(super) fn ci_phase(host: &ReviewHost) -> ci_api::CiPhase {
    ci_phase_on(host, Arc::new(host.clone()))
}

/// The same phase, reading main through `main_ci`.
pub(super) fn ci_phase_on(host: &ReviewHost, main_ci: Arc<dyn ci_api::MainCi>) -> ci_api::CiPhase {
    let shared = Arc::new(host.clone());
    let events = host.0.ctx.events.clone();
    ci_api::CiPhase::new(ci_api::CiPhaseDeps {
        db: host.db().clone(),
        board: shared.clone(),
        rounds: shared.clone(),
        claims: shared.clone(),
        path: shared.clone(),
        lands: shared.clone(),
        integration: shared.clone(),
        contract: shared.clone(),
        models: shared.clone(),
        main_ci,
        pictures: Some(Arc::new(card_pictures(host))),
        publish: Arc::new(move |frame| events.publish(frame)),
        queue: make_queue(),
        collect_ms: None,
    })
}
