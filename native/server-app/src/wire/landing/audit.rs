//! The timers of the landing (`boot/delivery-audit.ts` and `onAutoLand` of
//! `boot/tasks-router.ts`), but the check of the production checkout. A pass
//! that lacks a neighbour stays off and is named once. Each pass is one loop of
//! its own, so it never runs over itself.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Once};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, Connection, OptionalExtension};
use topics_server_landing::api::{CommitStatus, LandingState};
use topics_server_landing::history::delivery_ref_keep::{prune_delivery_refs, DeliveryRefLife, DELIVERY_REF_RETENTION_DAYS};
use topics_server_landing::history::delivery_branch_ref::DeliveryBranchDeps;
use topics_server_landing::history::land_carry::{prune_land_carry_refs, LAND_CARRY_RETENTION_DAYS};
use topics_server_landing::history::landing_audit_pass::{audit_one_landing, run_landing_audit, AuditWiring};
use topics_server_landing::history::landing_candidates::list_landing_audit_candidates;
use topics_server_landing::history::Git;
use topics_server_landing::ports::history::{AuditBoard, AuditCard, LandText, ProjectPaths, RepoReads};
use topics_server_landing::ports::flow::{FlowCards, FlowNote};
use topics_server_landing::records::boot::{ref_retention_days, timers, Pass, REPO_PAUSE};
use topics_server_shared::api::Env;
use topics_server_shared::server::{boot_timer_delay::boot_timer_delay, quiet_mode::quiet_skip};
use topics_server_tasks::ports::Clock;
use topics_server_usage::projects::project_id_for_path;
use topics_server_worktrees::api as worktrees;

use super::super::review::on_board;
use super::super::tasks::Board;
use super::flow_host::PushRepo;
use super::{cards, LandingDesk, LandingHost};

const AUTO_LAND_FIRST: Duration = Duration::from_secs(90);
const AUTO_LAND_EVERY: Duration = Duration::from_secs(600);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Sweep {
    Audit,
    UnpushedLands,
    AutoLand,
}

#[derive(Clone, Copy, Debug)]
struct Planned {
    sweep: Sweep,
    first: Duration,
    every: Duration,
    every_from_first: bool,
}

/// The timers Bun arms, of the passes wired here.
fn plan(env: &Env) -> Vec<Planned> {
    let skip = |what: &str| quiet_skip(what, env);
    let delay = |d: Duration| Duration::from_millis(boot_timer_delay(d.as_millis() as f64, env) as u64);
    let mut out: Vec<Planned> = timers(&skip, &delay)
        .into_iter()
        .filter_map(|t| {
            let sweep = match t.pass {
                Pass::LandingAudit => Sweep::Audit,
                Pass::UnpushedLands => Sweep::UnpushedLands,
                Pass::MergedPullRequests => {
                    static SAID: Once = Once::new();
                    SAID.call_once(|| eprintln!("[merged-pr] not armed: not wired: server-tasks::ports::CardPorts::github_repo (Board)"));
                    return None;
                }
                Pass::ProductionCheckout => return None,
            };
            Some(Planned { sweep, first: t.first, every: t.every, every_from_first: t.every_from_first })
        })
        .collect();
    if !skip("auto-land sweep") {
        out.push(Planned { sweep: Sweep::AutoLand, first: delay(AUTO_LAND_FIRST), every: AUTO_LAND_EVERY, every_from_first: false });
    }
    out
}

/// The neighbour a pass cannot run without.
fn lacking(desk: &LandingDesk, sweep: Sweep) -> Option<String> {
    let board = desk.host.find::<Board>("server-tasks::TaskService (no board)").err();
    match sweep {
        Sweep::AutoLand => desk.missing().or(board),
        Sweep::Audit => board,
        Sweep::UnpushedLands => board.or_else(|| cards::missing(&desk.host)),
    }
}

pub(super) fn arm(desk: &Arc<LandingDesk>, env: &Env) {
    for planned in plan(env) {
        if let Some(why) = lacking(desk, planned.sweep) {
            eprintln!("[landing] {:?} sweep not armed: {why}", planned.sweep);
            continue;
        }
        let (desk, env) = (desk.clone(), env.clone());
        tokio::spawn(async move {
            let start = tokio::time::Instant::now();
            tokio::time::sleep(planned.first).await;
            // Bun's two shapes: `setInterval` from boot, or started by the first run.
            let next = if planned.every_from_first { tokio::time::Instant::now() } else { start } + planned.every;
            run(&desk, &env, planned.sweep).await;
            let mut ticks = tokio::time::interval_at(next, planned.every);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticks.tick().await;
                run(&desk, &env, planned.sweep).await;
            }
        });
    }
}

async fn run(desk: &Arc<LandingDesk>, env: &Env, sweep: Sweep) {
    let (desk, env) = (desk.clone(), env.clone());
    let done = tokio::task::spawn_blocking(move || match sweep {
        Sweep::Audit => audit_pass(&desk.host, &env),
        Sweep::UnpushedLands => unpushed_pass(&desk.host),
        Sweep::AutoLand => desk.flow().sweep_auto_land().map(drop),
    })
    .await;
    match done {
        Ok(Ok(())) => {}
        Ok(Err(why)) => eprintln!("[landing] {sweep:?} sweep failed: {why}"),
        Err(error) => eprintln!("[landing] {sweep:?} sweep stopped: {error}"),
    }
}

// ---- the audit ----

fn registered_projects(host: &LandingHost) -> Result<Vec<String>, String> {
    let read = |db: &Connection| {
        let mut read = db.prepare("SELECT path FROM projects WHERE archived = 0")?;
        let rows = read.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
    };
    let mut paths = host.ctx.db.read_blocking(read).map_err(|e| e.to_string())?;
    let mut seen = HashSet::new();
    paths.retain(|p| !p.is_empty() && seen.insert(p.clone()) && Path::new(p).exists());
    Ok(paths)
}

struct Reads(LandingHost);

impl RepoReads for Reads {
    fn own_commits(&self, repo: &str, branch: &str, main_ref: &str) -> Option<Vec<String>> {
        let options = worktrees::OwnCommitsOptions { main_ref, ..Default::default() };
        worktrees::list_own_commits(Path::new(repo), branch, &options)
    }
    fn commit_is_ancestor(&self, repo: &str, commit: &str, main_ref: &str) -> Option<bool> {
        worktrees::commit_is_ancestor(Path::new(repo), commit, main_ref)
    }
    fn commit_status(&self, repo: &str, commit: &str, main_ref: &str) -> CommitStatus {
        match worktrees::commit_status_from_repo(Path::new(repo), Some(commit), main_ref) {
            Ok(worktrees::CommitStatus::Merged) => CommitStatus::Merged,
            Ok(worktrees::CommitStatus::Unmerged) => CommitStatus::Unmerged,
            Ok(worktrees::CommitStatus::Reverted) => CommitStatus::Reverted,
            Ok(worktrees::CommitStatus::Gone) => CommitStatus::Gone,
            // Git could not say: neither confirms nor denies, the branch is asked.
            Ok(worktrees::CommitStatus::Empty) | Err(_) => CommitStatus::Empty,
        }
    }
    fn branch_is_merged(&self, repo: &str, branch: &str) -> bool {
        matches!(worktrees::branch_status_from_repo(Path::new(repo), Some(branch), "main"), Ok(worktrees::BranchState::Merged))
    }
    fn branch_exists(&self, repo: &str, branch: &str) -> bool {
        worktrees::branch_exists_in_repo(Path::new(repo), Some(branch)).unwrap_or(false)
    }
    fn published_main_ref(&self, repo: &str) -> String {
        worktrees::published_main_ref(Path::new(repo)).unwrap_or_else(|_| worktrees::integration_branch(Path::new(repo)))
    }
    fn change_undone_on(&self, repo: &str, base: &str, tip: &str, main_ref: &str) -> Option<bool> {
        worktrees::change_undone_on(Path::new(repo), base, tip, main_ref).ok().flatten()
    }
    fn landed_merge_range(&self, repo: &str, task_id: &str, main_ref: &str) -> Option<String> {
        let board = self.0.find::<Board>("server-tasks::TaskService (no board)").ok()?;
        topics_server_tasks::side::runs::diff_range::landed_merge_range(&*board, repo, task_id, Some(main_ref)).map(|m| m.range)
    }
    fn branch_content_is_on_main(&self, repo: &str, branch: &str, main_ref: &str) -> bool {
        worktrees::branch_content_is_on_main(Path::new(repo), branch, main_ref)
    }
    fn is_own_git_root(&self, dir: &str) -> bool {
        let out = Git::query(self.0.runner.as_ref()).run(dir, &["rev-parse", "--show-toplevel"]);
        out.code == 0 && std::fs::canonicalize(out.stdout.trim()).ok().zip(std::fs::canonicalize(dir).ok()).is_some_and(|(a, b)| a == b)
    }
    fn unique_source_files(&self, paths: &[String]) -> Vec<String> {
        worktrees::filter_unique_source_files(paths.iter().map(String::as_str))
    }
    fn exclude_stdin(&self, refs: &[String]) -> String {
        worktrees::exclude_stdin(refs)
    }
}

struct Text;

impl LandText for Text {
    fn card_tag(&self, task_id: &str) -> String {
        topics_server_review::api::ci::card_tag(task_id)
    }
    fn conflicted_files(&self, stdout: &str) -> Vec<String> {
        topics_server_metering::review::api::conflicted_files(stdout)
    }
}

struct Cards {
    host: LandingHost,
    board: Arc<Board>,
}

impl AuditBoard for Cards {
    fn get(&self, task_id: &str) -> Option<AuditCard> {
        let id = task_id.to_string();
        let found = self.board.read(move |svc| svc.get(&id, None)).map_err(|e| eprintln!("[landing-audit] card: {e}")).ok()??;
        let frame = serde_json::to_value(found.task).ok()?;
        let text = |k: &str| frame[k].as_str().map(str::to_string);
        Some(AuditCard {
            project_id: text("projectId")?,
            status: text("status")?,
            landing_state: serde_json::from_value(frame["landingState"].clone()).ok(),
            delivery_branch: text("deliveryBranch"),
            delivery_commit: text("deliveryCommit"),
            frame,
        })
    }
    fn record_landing_state(&self, task_id: &str, state: LandingState, checked_at: &str) -> Result<(), String> {
        let word = serde_json::to_value(state).ok().and_then(|v| v.as_str().map(str::to_string)).ok_or("unknown landing state")?;
        let (id, at) = (task_id.to_string(), checked_at.to_string());
        on_board(self.board.clone(), move |svc| svc.record_landing_state(&id, &word, &at, false))
    }
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        say(&self.host, task_id, content)
    }
    fn broadcast(&self, frame: Value) {
        self.host.ctx.events.publish(frame);
    }
    fn backfill(&self) -> Result<(), String> {
        static SAID: Once = Once::new();
        SAID.call_once(|| eprintln!("[landing-audit] no backfill: not wired: server-landing::DeliverySources"));
        Ok(())
    }
    fn now(&self) -> String {
        self.board.now()
    }
    fn log(&self, line: &str) {
        println!("{line}");
    }
    fn warn(&self, line: &str) {
        eprintln!("{line}");
    }
}

fn say(host: &LandingHost, task_id: &str, content: &str) -> Result<(), String> {
    let note = FlowNote { task_id, author: "system", kind: Some("service"), content, ..FlowNote::default() };
    cards::CardPorts::new(host.clone()).add_comment(&note)
}

/// Registered projects only: the cards of other folders stay unjudged.
struct Projects(LandingHost);

impl ProjectPaths for Projects {
    fn candidates(&self) -> Box<dyn Fn(&str) -> Option<String> + '_> {
        Box::new(|board| self.0.board_repo_path(board))
    }
}

fn with_wiring<T>(host: &LandingHost, work: impl FnOnce(&AuditWiring<'_>) -> T) -> Result<T, String> {
    let board = host.find::<Board>("server-tasks::TaskService (no board)")?;
    let (repos, board, projects) = (Reads(host.clone()), Cards { host: host.clone(), board }, Projects(host.clone()));
    let wiring = AuditWiring { runner: host.runner.as_ref(), repos: &repos, text: &Text, board: &board, projects: &projects };
    Ok(work(&wiring))
}

/// The deduced verdict on one card, for a land that did not see the outcome.
pub(super) fn audit_one(host: &LandingHost, task_id: &str) -> Result<(), String> {
    with_wiring(host, |wiring| audit_one_landing(wiring, task_id))
}

/// The audit, then what writes into the repositories. Quiet mode keeps the audit.
fn audit_pass(host: &LandingHost, env: &Env) -> Result<(), String> {
    let now = topics_server_core::js::iso_time(topics_server_core::js::now_ms());
    let list = || -> Result<_, String> { host.ctx.db.read_blocking(|db| Ok(list_landing_audit_candidates(db, &now))).map_err(|e| e.to_string())? };
    with_wiring(host, |wiring| {
        run_landing_audit(wiring, &list);
    })?;
    if !quiet_skip("delivery and land-carry refs pruned in project repos", env) {
        prune(host, env)?;
    }
    if !quiet_skip("finished branches removed from origin", env) {
        static SAID: Once = Once::new();
        SAID.call_once(|| eprintln!("[origin-branches] not armed: not wired: server-landing::sweepFinishedBranchesAcross"));
    }
    Ok(())
}

fn prune(host: &LandingHost, env: &Env) -> Result<(), String> {
    let git = Git::query(host.runner.as_ref());
    let days = ref_retention_days(env.get("TOPICS_DELIVERY_REF_RETENTION_DAYS").map(String::as_str), DELIVERY_REF_RETENTION_DAYS as f64);
    let now = topics_server_core::js::now_ms();
    for repo in registered_projects(host)? {
        if let Some(days) = days {
            // A card nobody can read is "unknown", which keeps its ref.
            let life = |task: &str| {
                let found = host.ctx.db.read_blocking(|db| {
                    db.query_row("SELECT status, completed_at FROM tasks WHERE id = ?1", [task], |r| {
                        Ok(DeliveryRefLife { status: r.get(0)?, completed_at: r.get(1)? })
                    })
                    .optional()
                });
                found.ok().flatten().unwrap_or_default()
            };
            if let Some(done) = prune_delivery_refs(git, &repo, &life, now, days as i64).filter(|d| !d.dropped.is_empty()) {
                println!("[delivery-refs] {} refs dropped in {repo}", done.dropped.len());
            }
        }
        if let Some(expired) = prune_land_carry_refs(git, &repo, now, LAND_CARRY_RETENTION_DAYS).filter(|e| !e.is_empty()) {
            println!("[land-carry] {} expired photographs dropped in {repo}", expired.len());
        }
    }
    Ok(())
}

// ---- lands left behind ----

impl topics_server_attention::ports::LandedState for LandedHost {
    fn published_main_ref(&self, repo: &Path) -> String {
        Reads(self.0.clone()).published_main_ref(&repo.to_string_lossy())
    }
    fn commit_is_ancestor(&self, repo: &Path, commit: &str, main_ref: &str) -> Option<bool> {
        worktrees::commit_is_ancestor(repo, commit, main_ref)
    }
    fn has_landed_merge(&self, repo: &Path, task_id: &str, main_ref: &str) -> bool {
        Reads(self.0.clone()).landed_merge_range(&repo.to_string_lossy(), task_id, main_ref).is_some()
    }
}

/// What `is_on_published_main` asks of a repository.
struct LandedHost(LandingHost);

/// Every registered repository pushes what stayed behind (fast-forward only),
/// then each waiting card is judged against the main that is now on origin.
fn unpushed_pass(host: &LandingHost) -> Result<(), String> {
    let repos = registered_projects(host)?;
    let waiting = host
        .ctx
        .db
        .read_blocking(|db| {
            let mut read = db.prepare("SELECT id, project_id, delivery_commit FROM tasks WHERE landing_state = 'unpushed' AND archived = 0")?;
            let rows = read.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?)))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })
        .map_err(|e| e.to_string())?;
    let mut pushed: Vec<(String, u64)> = Vec::new();
    let outcome =
        topics_server_agents_around::api::sweep_unpushed_mains(&PushRepo(host), &repos, |repo, n| pushed.push((repo.to_string(), n)), REPO_PAUSE);
    let board = host.find::<Board>("server-tasks::TaskService (no board)")?;
    for (repo, commits) in pushed {
        if commits > 0 {
            println!("[land-push] {commits} commits of main pushed to origin {{ repo: {repo} }}");
        }
        let project = project_id_for_path(&repo);
        let cards: Vec<_> = waiting
            .iter()
            .filter(|w| w.1 == project)
            .map(|w| topics_server_attention::api::UnpushedCard { id: w.0.clone(), delivery_commit: w.2.clone() })
            .collect();
        let mut settle = |card: &topics_server_attention::api::UnpushedCard, landed: bool| {
            if let Err(error) = settle_card(host, &board, &card.id, &project, landed) {
                eprintln!("[land-push] card {} not settled: {error}", card.id);
            }
        };
        topics_server_attention::api::settle_unpushed_cards(&LandedHost(host.clone()), Path::new(&repo), &cards, &mut settle);
    }
    log_refusals(outcome);
    Ok(())
}

fn settle_card(host: &LandingHost, board: &Arc<Board>, task_id: &str, project_id: &str, landed: bool) -> Result<(), String> {
    let (id, state) = (task_id.to_string(), if landed { "landed" } else { "unlanded" });
    host.within(|| on_board(board.clone(), move |svc| svc.record_landing_state(&id, state, &svc.ports.now(), landed)))?;
    let content = if landed {
        host.within(|| cards::CardPorts::new(host.clone()).settle_landed(task_id, "landed: the merge is on origin/main"))?;
        "Main portato su origin: il land ora è anche su GitHub." // allow-italian: thread note a person reads
    } else {
        "Main è su origin, ma il merge di questa card non c'è: il lavoro non è su main. La card resta aperta." // allow-italian: thread note a person reads
    };
    say(host, task_id, content)?;
    let id = task_id.to_string();
    if let Ok(Some(found)) = board.read(move |svc| svc.get(&id, None)) {
        host.ctx.events.publish(json!({ "type": "task:updated", "projectId": project_id, "task": found.task }));
    }
    Ok(())
}

/// A hook that refuses on purpose says the same thing every ten minutes: once.
fn log_refusals(outcome: Vec<(String, topics_server_agents_around::api::MainPush)>) {
    static SAID: std::sync::Mutex<Option<HashMap<String, String>>> = std::sync::Mutex::new(None);
    let mut said = SAID.lock().unwrap_or_else(|p| p.into_inner());
    let said = said.get_or_insert_with(HashMap::new);
    for (repo, result) in outcome {
        match result {
            topics_server_agents_around::api::MainPush::Failed { reason } if !reason.is_empty() => {
                if said.get(&repo) != Some(&reason) {
                    eprintln!("[land-push] {repo}: {reason}");
                }
                said.insert(repo, reason);
            }
            _ => {
                said.remove(&repo);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quiet_mode_arms_only_the_audit_as_bun_does() {
        let env = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<Env>();
        let sweeps = |e: &Env| plan(e).iter().map(|p| p.sweep).collect::<Vec<_>>();
        assert_eq!(sweeps(&env(&[("TOPICS_QUIET", "1")])), [Sweep::Audit]);
        assert_eq!(sweeps(&env(&[])), [Sweep::Audit, Sweep::UnpushedLands, Sweep::AutoLand]);
        let auto = plan(&env(&[])).pop().unwrap();
        assert_eq!((auto.first, auto.every), (AUTO_LAND_FIRST, AUTO_LAND_EVERY));
    }
}
