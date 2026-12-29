//! The card reconciler (`boot/reconciler.ts`). Off on every board until a person
//! switches it: `shadow` reads and records, `on` also acts. `facts` turns the
//! board, git and GitHub into what the core decides on, `effects` does what it says.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use topics_server_core::js;
use topics_server_core::reconciler_mode::is_reconciler_on;
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle as Dispatcher;
use topics_server_dispatcher::ports::HostPorts;
use topics_server_landing::api::LandingPhase;
use topics_server_landing::history::carried::{carried_by_main, commit_outside_main};
use topics_server_landing::history::delivery_branch_ref::DeliveryBranchDeps;
use topics_server_landing::ports::{Command, Output, Runner};
use topics_server_review::checks::gate::ChecksGate;
use topics_server_shared::api::process_env;
use topics_server_shared::server::boot_timer_delay::boot_timer_delay;
use topics_server_shared::server::provider_hold::ProviderHolds;
use topics_server_shared::server::quiet_mode::quiet_skip;
use topics_server_tasks::reconciler::{ReconcilerPass, READ_TIMEOUT_MS};
use topics_server_tasks::side::cards::workflow::read_workflow_rules;

use super::Board;
use crate::wire::capacity::ResourceBlock;
use crate::wire::dispatcher::DispatcherHost;
use crate::wire::landing::LandingDesk;
use crate::wire::review::reconciler_reviews::TopicsReviews;
use crate::App;

mod ci;
mod effects;
mod facts;
mod nocode;
mod pulls;
mod standing;

#[cfg(test)]
pub(super) use ci::MachineRed;
pub(super) use facts::{Deps, TopicsFacts};
use effects::TopicsEffects;

/// The pace of today's own review sweep: each pass may ask GitHub once per card in review.
const EVERY: Duration = Duration::from_secs(10 * 60);
const FIRST_MS: f64 = 2.0 * 60_000.0;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

/// A git or gh command: exit code, stdout, stderr.
pub(super) type Run = Box<dyn Fn(&[&str], &str) -> (i32, String, String) + Send + Sync>;

/// `git diff --quiet` and `merge-base --is-ancestor` say "different" and "no" with
/// 1 and nothing else: a 1 that comes with words is git failing, never an answer.
fn proof(argv: &[&str], ran: (i32, String, String)) -> Output {
    let (code, stdout, stderr) = ran;
    let failed = code == 1 && argv.first() == Some(&"git") && matches!(argv.get(1), Some(&("diff" | "merge-base"))) && !stderr.trim().is_empty();
    Output { code: if failed { 127 } else { code }, stdout, stderr }
}

fn main_ref(repo: &str) -> String {
    topics_server_worktrees::api::published_main_ref(Path::new(repo))
}

fn topics_deps(app: &Arc<App>) -> Deps {
    let a = || app.clone();
    let board = app.services.get::<Board>();
    let run = |app: Arc<App>| {
        move |argv: &[&str], cwd: &str| match app.services.find::<LandingDesk>() {
            Some(desk) => {
                let env = [("GIT_TERMINAL_PROMPT", "0"), ("GH_PROMPT_DISABLED", "1")];
                let out = desk.runner().run(&Command { argv, cwd: Some(cwd), env: &env, timeout: COMMAND_TIMEOUT, ..Command::default() });
                (out.code, out.stdout, out.stderr)
            }
            None => (127, String::new(), "not wired: server-landing (no runner)".to_string()),
        }
    };
    let exists = run(a());
    let (carry, outside) = (run(a()), run(a()));
    let ci: Run = Box::new(run(a()));
    Deps {
        board,
        review_required: {
            let app = a();
            Box::new(move |project| {
                let project = project.to_string();
                app.ctx
                    .db
                    // "On" reviews every delivery (KANBAN-RECON-05); otherwise the board's own pace says.
                    .read_blocking(move |db| Ok(read_workflow_rules(db, &project).map(|r| r.scheduled_review_minutes > 0 || is_reconciler_on(db, &project))))
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.message)
            })
        },
        turn_alive: {
            let app = a();
            Box::new(move |task| {
                let checking = app.services.find::<ChecksGate>().is_some_and(|gate| gate.is_running(task));
                // Without a dispatcher nothing is launched by this process.
                Some(checking || app.services.find::<Dispatcher>().is_some_and(|d| d.is_in_flight(task)))
            })
        },
        machine_block: {
            let app = a();
            Box::new(move || {
                let gauge = app.services.find::<ResourceBlock>()?;
                Some(gauge.verdict(&ResourceBlock::preview_hold()).reason)
            })
        },
        quota_spent_until: {
            let app = a();
            Box::new(move || {
                let holds = app.services.find::<ProviderHolds>()?;
                holds.provider_hold(holds.now(), None).map(|h| h.until_ms as i64)
            })
        },
        land_pending: {
            let app = a();
            Box::new(move |task| {
                // An automatic land that waits for open turns is in progress too: asking again would count as a retry.
                app.services.find::<LandingDesk>().is_some_and(|desk| {
                    desk.status(task).is_some_and(|t| matches!(t.phase, LandingPhase::Queued | LandingPhase::Running)) || desk.auto_land_is_waiting(task)
                })
            })
        },
        repo_of: {
            let app = a();
            Box::new(move |task, project| {
                let desk = app.services.find::<LandingDesk>()?;
                desk.delivery_ref(task).map(|found| found.repo_path).or_else(|| desk.host.board_repo_path(project))
            })
        },
        branch_exists: Box::new(move |repo, branch| {
            for reference in [format!("refs/heads/{branch}"), format!("refs/remotes/origin/{branch}")] {
                let (code, _, err) = exists(&["git", "rev-parse", "--verify", "--quiet", &reference], repo);
                match code {
                    0 => return Some(true),
                    // A git that never started says why: it must not read as "no such branch".
                    1 if err.trim().is_empty() => {}
                    _ => return None,
                }
            }
            Some(false)
        }),
        on_main: Box::new(|repo, commit| {
            topics_server_worktrees::api::commit_is_ancestor(Path::new(repo), commit, &main_ref(repo))
        }),
        carried: Box::new(move |repo, commit, branch| {
            let call = |argv: &[&str], cwd: &str| proof(argv, carry(argv, cwd));
            carried_by_main(&call, repo, commit, branch, &main_ref(repo))
        }),
        taken_back: Box::new(|repo, commit| {
            use topics_server_worktrees::api::{work_on_published_main, WorkOnMain};
            work_on_published_main(Path::new(repo), commit) != WorkOnMain::There
        }),
        outside_main: Box::new(move |repo, branch, commit| {
            let call = |argv: &[&str], cwd: &str| proof(argv, outside(argv, cwd));
            let main = main_ref(repo);
            commit_outside_main(&call, repo, branch, commit, &main, Some(&|sha| carried_by_main(&call, repo, sha, branch, &main)))
        }),
        machine_red: Box::new(move |repo, head| ci::read_machine_red(&ci, repo, head)),
        board_repo: {
            let app = a();
            Box::new(move |project| app.services.find::<LandingDesk>()?.host.board_repo_path(project))
        },
        land_failure: {
            let app = a();
            Box::new(move |task| app.services.find::<LandingDesk>()?.status(task).and_then(|t| t.reason.or(t.error)))
        },
        review_fact: {
            let app = a();
            Box::new(move |task, commit| app.services.find::<TopicsReviews>()?.fact(task, commit))
        },
        review_hold: {
            let app = a();
            Box::new(move |task, commit| app.services.find::<TopicsReviews>()?.hold(task, commit))
        },
        run: Box::new(run(a())),
    }
}

/// The pass over this server's own board, git, GitHub and doors. `run` it off the
/// async threads, on a blocking thread of the runtime.
pub(crate) fn pass_of(app: &Arc<App>) -> ReconcilerPass {
    let host = DispatcherHost { app: app.clone() };
    let deps = Arc::new(topics_deps(app));
    ReconcilerPass {
        db: app.ctx.db.clone(),
        facts: Arc::new(TopicsFacts::new(deps.clone())),
        effects: Some(Arc::new(TopicsEffects { app: app.clone(), deps })),
        // Only the primary server reconciles: the same answer the dispatcher acts on.
        is_active: Box::new(move || HostPorts::is_active(&host)),
        now: Box::new(js::now_ms),
        log: Box::new(|line| eprintln!("{line}")),
        read_timeout_ms: READ_TIMEOUT_MS,
        running: Mutex::default(),
    }
}

/// `startReconciler`.
pub(super) fn start(app: &Arc<App>) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
    // It asks `gh` about pull requests: quiet mode arms no timer.
    if quiet_skip("card reconciler", &process_env()) {
        return;
    }
    let pass = Arc::new(pass_of(app));
    let reviews = app.clone();
    let first = Duration::from_millis(boot_timer_delay(FIRST_MS, &process_env()) as u64);
    let beat = move |pass: Arc<ReconcilerPass>| {
        let app = reviews.clone();
        async move {
            let round = move || {
                // The pump also takes up the reviews a restart cut.
                if let Some(reviews) = app.services.find::<TopicsReviews>() {
                    reviews.pump();
                }
                pass.run();
            };
            if let Err(error) = tokio::task::spawn_blocking(round).await {
                eprintln!("[reconciler] pass failed: {error}");
            }
        }
    };
    let (once, run_once) = (pass.clone(), beat.clone());
    runtime.spawn(async move {
        tokio::time::sleep(first).await;
        run_once(once).await;
    });
    runtime.spawn(async move {
        let mut every = tokio::time::interval(EVERY);
        every.tick().await;
        loop {
            every.tick().await;
            beat(pass.clone()).await;
        }
    });
}
