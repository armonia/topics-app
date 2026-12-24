//! `ports::ci`: the land, the dispatcher, the models and the rerun store.

use topics_server_dispatcher::api::{Dispatch, Resume};
use topics_server_dispatcher::engine::Handle;
use topics_server_landing::api::LandRunOpts;
use topics_server_landing::history::delivery_branch_ref::DeliveryBranchDeps;
use topics_server_tasks_api::{own_changes_between, Forward, PortError};

use super::*;

const DISPATCHER: &str = "server-dispatcher::engine::Handle (no dispatcher in this server)";
/// `SPAWN_TIMEOUT.write`.
const GIT_WRITE_MS: u64 = 120_000;

/// `landing-path.ts`.
pub(super) const STALL_MINUTES: i64 = 60;

/// `commit_ci_green` of review on the landing's runner.
pub(super) struct RunnerSpawn(pub(super) Arc<BoundedRunner>);

impl Spawn for RunnerSpawn {
    fn run<'a, 'b, 'c, 'future>(&'a self, argv: &'b [String], cwd: &'c str, cap_ms: u64) -> Pin<Box<dyn Future<Output = Spawned> + Send + 'future>>
    where
        'a: 'future,
        'b: 'future,
        'c: 'future,
        Self: 'future,
    {
        let (runner, argv, cwd) = (self.0.clone(), argv.to_vec(), cwd.to_string());
        Box::pin(async move {
            let ran = tokio::task::spawn_blocking(move || {
                let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
                runner.run(&landing::Command { argv: &argv, cwd: Some(&cwd), timeout: Duration::from_millis(cap_ms), ..Default::default() })
            });
            match ran.await {
                Ok(out) => Spawned { code: i64::from(out.code), out: out.stdout, err: out.stderr },
                Err(e) => Spawned { code: 1, out: String::new(), err: e.to_string() },
            }
        })
    }
}

const RECHECK: &str = "server-landing::AutoLander::recheck (private: the last look of an automatic land behind the CI phase)";

/// `realMainCiPort` on the repository of the board.
impl ci_api::MainCi for ReviewHost {
    asynk!(fn port<'a>(&'z self, project_id: &'a str) -> Option<Arc<dyn ci_api::MainCiPort>> {
        let project = project_id.to_string();
        let repo = self.desk(move |desk| desk.host.board_repo_path(&project)).await.ok().flatten()?;
        let spawn = self.spawner();
        let github = Arc::new(ci_api::Gh { spawn: spawn.clone(), home: self.0.root.to_string_lossy().into_owned() });
        Some(Arc::new(ci_api::RealMainCi::new(&repo, Arc::new(self.clone()), github, spawn)) as Arc<dyn ci_api::MainCiPort>)
    });
}

impl ReviewHost {
    /// `spawnCapped`: git and `gh`, at low priority and through the one GitHub queue.
    pub(super) fn spawner(&self) -> Arc<dyn Spawn> {
        Arc::new(ci_api::Capped { priority: Arc::new(self.clone()) })
    }

    fn dispatcher(&self) -> Option<Arc<Handle>> {
        self.find::<Handle>()
    }
}

/// `ownChangesBetween`, on git alone.
fn own_changes(db: Db, runner: Arc<BoundedRunner>, repo: &str, from: &str, to: &str) -> Option<Vec<String>> {
    let call = move |name: &str, args: Vec<Value>| match name {
        "constants" => Ok(json!({ "SPAWN_TIMEOUT": { "write": GIT_WRITE_MS } })),
        "run_git" => {
            let cwd = args.first().and_then(Value::as_str).unwrap_or_default();
            let words = args.get(1).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str);
            let argv: Vec<&str> = std::iter::once("git").chain(words).collect();
            let out = runner.run(&landing::Command { argv: &argv, cwd: Some(cwd), timeout: Duration::from_millis(GIT_WRITE_MS), ..Default::default() });
            Ok(json!({ "code": out.code, "stdout": out.stdout, "stderr": out.stderr }))
        }
        other => Err(PortError::new(format!("own_changes_between asked for {other}"))),
    };
    own_changes_between(&Forward { call, db }, repo, from, to).unwrap_or_else(|e| {
        eprintln!("[review] own changes between two deliveries: {e}");
        None
    })
}

impl ci::Lands for ReviewHost {
    /// The dispatcher is a door only once its engine runs in this server.
    fn offers(&self) -> ci::Offers {
        ci::Offers {
            integration_repo: true,
            merge_queue_mode: true,
            landed_by_pull_request: true,
            main_ci: true,
            files_between: true,
            dispatcher: self.dispatcher().is_some(),
        }
    }
    // True when it cannot be told: a card whose turn cannot be read is left alone.
    asynk!(fn turn_is_live<'a>(&'z self, task: &'a ci::Task) -> bool {
        let card = task.0.clone();
        self.desk(move |desk| desk.flow().card_turn_is_live(&card)).await.unwrap_or_else(|e| {
            eprintln!("[review] live turn not read: {e}");
            true
        })
    });
    asynk!(fn land_direct<'a, 'b, 'c>(&'z self, project_id: &'a str, task_id: &'b str, options: &'c ci::LandOptions) -> Value {
        if options.recheck {
            // Without its last look an automatic land would merge what nobody read again.
            return json!({ "error": not_wired(RECHECK) });
        }
        let (project, task, opts) = (project_id.to_string(), task_id.to_string(), LandRunOpts { force: options.force, ..LandRunOpts::default() });
        let ticket = match self.desk(move |desk| desk.land_direct(&project, &task, opts)).await {
            Ok(Ok(ticket)) => serde_json::to_value(ticket).map_err(|e| e.to_string()),
            Ok(Err(why)) | Err(why) => Err(why),
        };
        ticket.unwrap_or_else(|why| {
            eprintln!("[review] {task_id} not landed: {why}");
            json!({ "error": why })
        })
    });
    asynk!(fn mark_land_pending<'a>(&'z self, task_id: &'a str) -> () {
        let id = task_id.to_string();
        if let Err(error) = self.write_card(move |svc| svc.record_landing_state(&id, "unlanded", &svc.ports.now(), false)).await {
            eprintln!("[review] land pending {task_id}: {error}");
        }
    });
    asynk!(fn when_landed<'a>(&'z self, task_id: &'a str) -> Option<ci::Got<Value>> {
        let task_id = task_id.to_string();
        match self.desk(move |desk| desk.queue.when_settled(&task_id)).await {
            Ok(ticket) => ticket.map(|t| serde_json::to_value(t).map_err(|e| e.to_string())),
            Err(e) => Some(Err(e)),
        }
    });
    asynk!(fn land_status<'a>(&'z self, task_id: &'a str) -> Option<ci::LandStatus> {
        let ticket = self.find::<LandingDesk>()?.status(task_id)?;
        let word = |v: Value| v.as_str().map(str::to_string);
        let phase = serde_json::to_value(ticket.phase).ok().and_then(word)?;
        Some(ci::LandStatus { phase, outcome: ticket.outcome.and_then(|o| serde_json::to_value(o).ok()).and_then(word) })
    });
    asynk!(fn try_auto_land<'a, 'b>(&'z self, project_id: &'a str, task_id: &'b str) -> ci::Got<()> {
        let (project, task) = (project_id.to_string(), task_id.to_string());
        self.desk(move |desk| desk.try_auto_land(&project, &task)).await?
    });
    asynk!(fn integration_repo<'a>(&'z self, task_id: &'a str) -> Option<String> {
        let task_id = task_id.to_string();
        self.desk(move |desk| desk.delivery_ref(&task_id).map(|found| found.repo_path)).await.ok().flatten()
    });
    asynk!(fn merge_queue_mode<'a>(&'z self, task_id: &'a str) -> ci::Got<String> {
        let task_id = task_id.to_string();
        let mode = self.desk(move |desk| desk.merge_queue_mode(&task_id)).await?;
        Ok(match mode {
            landing::QueueMode::On => "on",
            landing::QueueMode::Off => "off",
            landing::QueueMode::Unknown => "unknown",
        }
        .into())
    });
    asynk!(fn landed_by_pull_request<'a, 'b>(&'z self, task_id: &'a str, commit: &'b str) -> ci::Got<bool> {
        let (task_id, commit) = (task_id.to_string(), commit.to_string());
        self.desk(move |desk| desk.landed_by_pull_request(&task_id, &commit)).await?
    });
    asynk!(fn files_between<'a, 'b, 'c>(&'z self, task_id: &'a str, from: &'b str, to: &'c str) -> Option<Vec<String>> {
        let (task, from, to, db) = (task_id.to_string(), from.to_string(), to.to_string(), self.db().clone());
        self.desk(move |desk| own_changes(db, desk.runner().clone(), &desk.delivery_ref(&task)?.repo_path, &from, &to)).await.ok().flatten()
    });
    asynk!(fn resume<'a, 'b>(&'z self, task_id: &'a str, message: &'b str) -> ci::Got<()> {
        let Some(dispatcher) = self.dispatcher() else { return refuse(DISPATCHER) };
        dispatcher.resume(task_id, message, Resume::default()).await;
        Ok(())
    });
    asynk!(fn enter_todo<'a, 'b>(&'z self, project_id: &'a str, task_id: &'b str) -> () {
        match self.dispatcher() {
            Some(dispatcher) => dispatcher.on_enter_todo(project_id, task_id),
            None => eprintln!("[review] enter todo {task_id}: {}", not_wired(DISPATCHER)),
        }
    });
}

impl ci::Models for ReviewHost {
    fn newest(&self, family: &str) -> String {
        topics_server_native_agent::access::newest_claude_id(family)
    }
}

impl ci::RerunStore for ReviewHost {
    asynk!(fn get<'a>(&'z self, task_id: &'a str) -> Option<ci::RerunRecord> {
        let id = task_id.to_string();
        match self.read(move |db| retry_ceiling::get(db, &RERUN_COLUMNS, &id)).await {
            Ok(found) => found.map(|r| ci::RerunRecord { commit: r.commit, at: r.at, tries: r.tries }),
            Err(e) => {
                eprintln!("[review] rerun record of {task_id} unreadable: {e}");
                None
            }
        }
    });
    asynk!(fn set<'a>(&'z self, task_id: &'a str, record: ci::RerunRecord) -> () {
        let id = task_id.to_string();
        let record = RetryRecord { commit: record.commit, at: record.at, tries: record.tries };
        if let Err(e) = self.db().write(move |db| retry_ceiling::set(db, &RERUN_COLUMNS, &id, &record)).await {
            eprintln!("[review] rerun record of {task_id} not written: {e}");
        }
    });
}
