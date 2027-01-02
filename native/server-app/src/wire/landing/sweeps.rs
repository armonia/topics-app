//! `boot/delivery-audit.ts`, its landing half: the production checkout check, the
//! landing audit, the cards whose pull request entered main and the lands whose
//! push failed. The passes are `server-landing`'s; here are their ports and
//! their timers.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use topics_server_agents_around::ports::{GitOutput, MainPushRepo, QueueMode as PushQueueMode};
use topics_server_agents_around::services::main_on_origin::{sweep_unpushed_mains, MainPush};
use topics_server_attention::api::{is_on_published_main, UnpushedCard};
use topics_server_attention::ports::LandedState;
use topics_server_core::js;
use topics_server_core::rusqlite::Connection;
use topics_server_landing::history::audit_memory::AuditMemory;
use topics_server_landing::history::carried::OutsideMain;
use topics_server_landing::api::LandingState;
use topics_server_landing::history::delivery_ref_keep::{keep_delivery_commit, prune_delivery_refs, DeliveryRefLife};
use topics_server_landing::history::land_carry::prune_land_carry_refs;
use topics_server_landing::history::landing_audit_pass::{audit_one_landing, run_landing_audit, AuditWiring};
use topics_server_landing::history::landing_candidates::list_landing_audit_candidates;
use topics_server_landing::history::publish_delivery_branch::MergedTip;
use topics_server_landing::history::merged_pr_settle::{close_card_merged_on_github, merged_pr_is_cards, settle_merged_pull_requests, MergedPrCandidate};
use topics_server_landing::history::Git;
use topics_server_landing::ports::history::{AuditBoard, AuditCard, CardPullRequest, CardPullRequests, LandedCards, ProjectPaths};
use topics_server_landing::ports::{
    timeouts, BootPasses, CardLife, Command, DeliveredBranch, DeliverySources, DiffStat, MergedCard, OnPushed, OwnCommit, QueueMode, Runner, UnpushedCardAsked, UnpushedVerdict,
};
use topics_server_landing::records::boot::{check_production_checkout, ref_retention_days, timers, Pass, Refusals, Timer};
use topics_server_shared::api::Env;
use topics_server_shared::server::{boot_timer_delay::boot_timer_delay, quiet_mode::quiet_skip};
use topics_server_shared::services::project_path_resolver::is_selectable_project_dir;
use topics_server_tasks::ports::Clock;
use topics_server_core::work_branch;
use topics_server_tasks::side::cards::pull_request::parse_card_pull_request;
use topics_server_tasks::AddCommentArgs;
use topics_server_worktrees::api as trees;

use super::super::review::on_board;
use super::super::tasks::Board;
use super::{column, records, LandingDesk};
use crate::App;

/// `DELIVERY_REF_RETENTION_DAYS` and `LAND_CARRY_RETENTION_DAYS`.
const DELIVERY_REF_RETENTION_DAYS: f64 = 90.0;
const LAND_CARRY_RETENTION_DAYS: i64 = 14;

/// The query of `services/card-pull-request.ts`, which `server-tasks` keeps private.
const PULL_REQUEST_QUERY: &str = "query($o:String!,$n:String!,$b:String!){repository(owner:$o,name:$n){defaultBranchRef{name} pullRequests(headRefName:$b,first:1,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number state mergedAt baseRefName headRefOid mergeQueueEntry{state position} mergeCommit{oid} timelineItems(last:20,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT,HEAD_REF_FORCE_PUSHED_EVENT,PULL_REQUEST_COMMIT]){nodes{__typename ... on RemovedFromMergeQueueEvent{reason createdAt}}}}}}}";

/// What one pass works with.
pub(super) struct Sweeps {
    app: Arc<App>,
    desk: Arc<LandingDesk>,
    board: Arc<Board>,
    judged: AuditMemory,
}

impl Sweeps {
    /// `None` until the board and the desk are installed.
    pub(super) fn of(app: &Arc<App>) -> Option<Arc<Self>> {
        let judged = AuditMemory::at(topics_server_core::dirs::state_dir(&app.root).join(".state/landing-audit.json"));
        Some(Arc::new(Self { app: app.clone(), desk: app.services.find::<LandingDesk>()?, board: app.services.find::<Board>()?, judged }))
    }

    /// One pass, on the calling thread. Blocks.
    pub(super) fn run(&self, pass: Pass, env: &Env, refusals: &Mutex<Refusals>) {
        let done = match pass {
            Pass::LandingAudit => {
                let days = ref_retention_days(env.get("TOPICS_DELIVERY_REF_RETENTION_DAYS").map(String::as_str), DELIVERY_REF_RETENTION_DAYS);
                records::run_on(&self.board, &records::own_readers(&self.board), |r| {
                    r.run_landing_audit(self, days, &|what| quiet_skip(what, env));
                    Ok(())
                })
            }
            Pass::MergedPullRequests => records::run_on(&self.board, &records::own_readers(&self.board), |r| r.sweep_merged_pull_requests(self)),
            Pass::UnpushedLands => {
                let mut said = refusals.lock().unwrap_or_else(|p| p.into_inner());
                records::run_on(&self.board, &records::own_readers(&self.board), |r| r.sweep_unpushed_lands(self, &mut said))
            }
            // Armed on its own: it asks git alone.
            Pass::ProductionCheckout => Ok(()),
        };
        if let Err(error) = done {
            eprintln!("[landing] {pass:?} fallito {error}"); // allow-italian: the line Bun logs
        }
    }

    fn wiring(&self) -> AuditWiring<'_> {
        AuditWiring { runner: self.desk.runner().as_ref(), repos: &self.desk.host, text: &self.desk.host, board: self, projects: self, memory: &self.judged }
    }

    /// The cards already in review at boot cross no column any more, so nothing would give back a preview they lost. Blocks.
    fn cover_review_cards(&self) {
        match records::run_on(&self.board, &records::own_readers(&self.board), |r| Ok(r.sweep_review_previews())) {
            Ok(0) => {}
            Ok(covered) => eprintln!("[landing] {covered} card(s) in review have a preview again"),
            Err(error) => eprintln!("[landing] previews of the cards in review: {error}"),
        }
    }

    /// The verdict on one card, for a land that did not see its own outcome. Blocks.
    pub(super) fn audit_card(&self, task_id: &str) {
        audit_one_landing(&self.wiring(), task_id);
    }

    fn read<T>(&self, query: impl FnOnce(&Connection) -> topics_server_core::rusqlite::Result<T>) -> Option<T> {
        self.app.ctx.db.read_blocking(query).map_err(|e| eprintln!("[landing] database read: {e}")).ok()
    }

    fn comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        let args = AddCommentArgs { task_id: task_id.into(), author: "system".into(), kind: Some("service".into()), content: content.into(), ..Default::default() };
        on_board(self.board.clone(), move |svc| svc.add_comment(&args).map(drop))
    }

    fn landing_state(&self, task_id: &str, state: LandingState, checked_at: &str, witnessed: bool) -> Result<(), String> {
        let name = serde_json::to_value(state).ok().and_then(|v| v.as_str().map(str::to_string)).ok_or("unknown landing state")?;
        let (id, at) = (task_id.to_string(), checked_at.to_string());
        on_board(self.board.clone(), move |svc| svc.record_landing_state(&id, &name, &at, witnessed))
    }

    fn pull_request(&self, cwd: &str, branch: &str) -> Result<Option<CardPullRequest>, String> {
        let name = branch.strip_prefix("origin/").unwrap_or(branch).trim();
        if name.is_empty() {
            return Ok(None);
        }
        let slug = self.desk.host.repo(cwd).map_err(|thrown| thrown.0)??;
        let (owner, repo) = slug.split_once('/').ok_or("origin is not a GitHub repository")?;
        let (query, owner, repo, name) = (format!("query={PULL_REQUEST_QUERY}"), format!("o={owner}"), format!("n={repo}"), format!("b={name}"));
        let argv = ["gh", "api", "graphql", "-f", &query, "-f", &owner, "-f", &repo, "-f", &name];
        let out = self.desk.runner().run(&Command { argv: &argv, cwd: Some(cwd), timeout: timeouts::QUERY, ..Command::default() });
        if out.code != 0 {
            let said = if out.stderr.is_empty() { &out.stdout } else { &out.stderr };
            return Err(format!("gh api graphql exited {}: {}", out.code, said.trim().chars().take(300).collect::<String>()));
        }
        let parsed: Value = serde_json::from_str(&out.stdout).map_err(|e| format!("gh api graphql: unreadable answer ({e})"))?;
        let repository = &parsed["data"]["repository"];
        let Some(nodes) = repository["pullRequests"]["nodes"].as_array() else { return Err("gh api graphql: no pull requests in the answer".into()) };
        let found = nodes.first().and_then(|n| parse_card_pull_request(n, work_branch::pull_request_base(Path::new(cwd), repository["defaultBranchRef"]["name"].as_str()).as_deref()));
        Ok(found.map(|pr| {
            // A merge commit is told only for a merge into the default branch.
            let merged = pr.state == "MERGED" && pr.into_default != Some(false);
            CardPullRequest { number: pr.number, merged_at: pr.merged_at, merge_commit: pr.merge_commit.filter(|_| merged), head_ref_oid: pr.head_ref_oid }
        }))
    }
}

impl AuditBoard for Sweeps {
    fn get(&self, task_id: &str) -> Option<AuditCard> {
        let found = self.board.read(|svc| svc.get(task_id, None)).map_err(|e| eprintln!("[landing-audit] card: {e}")).ok()??;
        let frame = serde_json::to_value(found.task).ok()?;
        let text = |field: &str| frame[field].as_str().map(str::to_string);
        Some(AuditCard {
            project_id: text("projectId").unwrap_or_default(),
            status: text("status").unwrap_or_default(),
            landing_state: serde_json::from_value(frame["landingState"].clone()).ok(),
            delivery_branch: text("deliveryBranch"),
            delivery_commit: text("deliveryCommit"),
            frame,
        })
    }
    fn landing_state_of(&self, task_id: &str) -> Option<LandingState> {
        let written: Option<String> = self.read(|db| db.query_row("SELECT landing_state FROM tasks WHERE id = ?", [task_id], |r| r.get(0)))?;
        serde_json::from_value(Value::String(written?)).ok()
    }
    fn record_landing_state(&self, task_id: &str, state: LandingState, checked_at: &str) -> Result<(), String> {
        self.landing_state(task_id, state, checked_at, false)
    }
    fn add_service_comment(&self, task_id: &str, content: &str) -> Result<(), String> {
        self.comment(task_id, content)
    }
    fn broadcast(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }
    fn backfill(&self) -> Result<(), String> {
        records::run_on(&self.board, &records::own_readers(&self.board), |r| r.backfill_deliveries(self))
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

impl DeliverySources for Sweeps {
    fn delivered_branch(&self, task: &str) -> Option<DeliveredBranch> {
        self.desk.delivery_ref(task).map(|found| DeliveredBranch { repo: found.repo_path, branch: found.branch })
    }
    fn main_ref(&self, repo: &str) -> Option<String> {
        Some(trees::resolve_main_ref(Path::new(repo)))
    }
    fn own_commit(&self, repo: &str, branch: &str, main_ref: &str) -> Option<OwnCommit> {
        let options = trees::OwnCommitsOptions { main_ref, ..Default::default() };
        trees::delivery_pointer(Path::new(repo), branch, &options).map(|p| OwnCommit { branch: p.branch, commit: p.commit })
    }
    fn diff_stat(&self, repo: &str, branch: &str) -> Option<DiffStat> {
        let found = trees::worktree_diff_stat(Path::new(repo), Some(branch), &work_branch::of(Path::new(repo)))?;
        let count = |n: u64| i64::try_from(n).ok();
        Some(DiffStat { files: count(found.files_changed)?, insertions: count(found.insertions)?, deletions: count(found.deletions)? })
    }
    fn keep_commit(&self, repo: &str, task: &str, commit: &str) {
        // Best effort: a ref never blocks a backfill.
        keep_delivery_commit(Git::query(self.desk.runner().as_ref()), repo, task, commit);
    }
}

impl ProjectPaths for Sweeps {
    fn candidates(&self) -> Box<dyn Fn(&str) -> Option<String> + '_> {
        let all = self.desk.host.candidates().map_err(|e| eprintln!("[landing-audit] projects: {}", e.0)).unwrap_or_default();
        Box::new(move |id| self.desk.host.board_path(&all, id))
    }
}

impl LandedState for Sweeps {
    fn published_main_ref(&self, repo: &Path) -> String {
        trees::published_main_ref(repo)
    }
    fn commit_is_ancestor(&self, repo: &Path, commit: &str, main_ref: &str) -> Option<bool> {
        trees::commit_is_ancestor(repo, commit, main_ref)
    }
    fn has_landed_merge(&self, repo: &Path, task_id: &str, main_ref: &str) -> bool {
        topics_server_tasks::side::runs::diff_range::landed_merge_range(&*self.board, &repo.to_string_lossy(), task_id, Some(main_ref)).is_some()
    }
}

impl MainPushRepo for Sweeps {
    /// Bounded, without prompts; a push gets longer.
    fn git(&self, cwd: &str, args: &[&str]) -> Result<GitOutput, String> {
        let mut argv = vec!["git", "-C", cwd];
        argv.extend_from_slice(args);
        let timeout = if args.first() == Some(&"push") { timeouts::WRITE } else { timeouts::QUERY };
        let out = self.desk.runner().run(&Command { argv: &argv, env: &[("GIT_TERMINAL_PROMPT", "0")], timeout, ..Command::default() });
        Ok(GitOutput { code: out.code, stdout: out.stdout, stderr: out.stderr })
    }
    fn integration_branch(&self, repo: &str) -> Result<String, String> {
        Ok(trees::integration_branch(Path::new(repo)))
    }
    fn publish_main_disabled(&self, repo: &str) -> Result<bool, String> {
        Ok(trees::publish_main_disabled(Path::new(repo)))
    }
    fn queue_mode(&self, repo: &str) -> Result<PushQueueMode, String> {
        Ok(match self.desk.queue_of(repo) {
            QueueMode::On => PushQueueMode::On,
            QueueMode::Off => PushQueueMode::Off,
            QueueMode::Unknown => PushQueueMode::Unknown,
        })
    }
}

impl LandedCards for Sweeps {
    fn settle_landed(&self, task_id: &str, by: &str, reason: &str) -> Option<String> {
        let settled = records::run_on(&self.board, &records::own_readers(&self.board), |r| r.settle_landed(task_id, Some(by), reason));
        let card = settled.map_err(|e| eprintln!("[landing] card not closed: {e}")).ok()??;
        card["status"].as_str().map(str::to_string)
    }
    fn witness_landed(&self, task_id: &str, checked_at: &str) {
        if let Err(error) = self.landing_state(task_id, LandingState::Landed, checked_at, true) {
            eprintln!("[landing] landing not recorded: {error}");
        }
    }
    fn add_service_comment(&self, task_id: &str, content: &str) {
        if let Err(error) = self.comment(task_id, content) {
            eprintln!("[landing] comment not written: {error}");
        }
    }
}

impl CardPullRequests for Sweeps {
    fn newest(&self, cwd: &str, branch: &str) -> Result<Option<CardPullRequest>, String> {
        self.pull_request(cwd, branch)
    }
    fn merged_commit(&self, pull_request: &CardPullRequest) -> Option<String> {
        pull_request.merge_commit.clone()
    }
}

impl BootPasses for Sweeps {
    fn audit(&self) {
        let list = || {
            let now = js::iso_time(js::now_ms());
            self.app.ctx.db.read_blocking(|db| Ok(list_landing_audit_candidates(db, &now))).map_err(|e| e.to_string())?
        };
        run_landing_audit(&self.wiring(), &list);
    }
    fn projects(&self) -> Vec<String> {
        self.read(|db| column(db, "SELECT path FROM projects WHERE archived = 0")).unwrap_or_default()
    }
    fn selectable_projects(&self) -> Vec<String> {
        let workspace = crate::wire::capacity::peaks::app_data_dir(&self.app).join("workspace").to_string_lossy().into_owned();
        let home = self.app.ctx.home.to_string_lossy().into_owned();
        let all = self.desk.host.candidates().map_err(|e| eprintln!("[landing] projects: {}", e.0)).unwrap_or_default();
        all.into_iter().map(|c| c.path).filter(|p| is_selectable_project_dir(p, &workspace, &home, None)).collect()
    }
    fn project_id_for_path(&self, path: &str) -> String {
        topics_server_usage::projects::project_id_for_path(path)
    }
    fn prune_delivery_refs(&self, repo: &str, days: f64, life: &dyn Fn(&str) -> Result<CardLife, String>) -> Result<Option<(usize, usize)>, String> {
        // A card that cannot be read reads as unknown, and its ref is kept.
        let life_of = |task: &str| {
            let found = life(task).unwrap_or_default();
            DeliveryRefLife { status: found.status, completed_at: found.completed_at }
        };
        let git = Git::query(self.desk.runner().as_ref());
        // Whole days, rounded up: never dropped earlier than asked.
        let summary = prune_delivery_refs(git, repo, &life_of, js::now_ms(), days.ceil() as i64);
        Ok(summary.map(|s| (s.dropped.len(), s.kept)))
    }
    fn prune_carry_refs(&self, repo: &str) -> Result<usize, String> {
        let git = Git::query(self.desk.runner().as_ref());
        Ok(prune_land_carry_refs(git, repo, js::now_ms(), LAND_CARRY_RETENTION_DAYS).map_or(0, |gone| gone.len()))
    }
    fn sweep_finished_branches(&self, repos: &[String], pause: Duration) {
        let repos: Vec<PathBuf> = repos.iter().map(PathBuf::from).collect();
        let lives = || self.app.ctx.db.read_blocking(trees::read_branch_lives).map_err(|e| e.to_string());
        trees::sweep_finished_branches_across(&self.desk.host, &repos, &lives, pause, &mut |path, done| match done {
            Err(error) => eprintln!("[origin-branches] spazzata fallita {error}"), // allow-italian: the line Bun logs
            Ok(None) => {}
            Ok(Some(done)) => {
                if !done.deleted.is_empty() {
                    println!("[origin-branches] {} rami di card chiuse tolti da origin, {} tenuti come tag archive/ {{ repo: {} }}", done.deleted.len(), done.archived.len(), path.display()); // allow-italian: the line Bun logs
                }
                if !done.problems.is_empty() {
                    eprintln!("[origin-branches] {}: {}", path.display(), done.problems.iter().take(5).cloned().collect::<Vec<_>>().join("; "));
                }
            }
        });
    }
    fn push_unpushed_mains(&self, repos: &[String], pause: Duration, on_pushed: OnPushed<'_>) -> Vec<(String, Result<(), String>)> {
        let pushed = sweep_unpushed_mains(self, repos, |repo, commits| on_pushed(repo, usize::try_from(commits).unwrap_or(usize::MAX)), pause);
        pushed
            .into_iter()
            .map(|(repo, result)| match result {
                MainPush::Ok { .. } => (repo, Ok(())),
                MainPush::Failed { reason } => (repo, Err(reason)),
            })
            .collect()
    }
    fn judge_unpushed(&self, repo: &str, cards: &[UnpushedCardAsked]) -> Result<Vec<UnpushedVerdict>, String> {
        let repo = Path::new(repo);
        let main_ref = trees::published_main_ref(repo);
        let judge = |(id, commit, open_branch): &UnpushedCardAsked| {
            let card = UnpushedCard { id: id.clone(), delivery_commit: commit.clone() };
            match is_on_published_main(self, repo, &card, &main_ref) {
                Some(true) => match open_branch.as_deref().map(|branch| self.desk.outside_published_main(&repo.to_string_lossy(), branch, commit.as_deref())) {
                    None | Some(OutsideMain::Nothing) => UnpushedVerdict::OnMain,
                    Some(OutsideMain::Commit(sha)) => UnpushedVerdict::MoreOnBranch(sha),
                    Some(OutsideMain::Unknown) => UnpushedVerdict::Unknown,
                },
                Some(false) => UnpushedVerdict::NotOnMain,
                None => UnpushedVerdict::Unknown,
            }
        };
        Ok(cards.iter().map(judge).collect())
    }
    fn settle_merged(&self, cards: &[MergedCard], closed: &mut dyn FnMut(&MergedCard)) {
        let asked: Vec<MergedPrCandidate> = cards
            .iter()
            .map(|c| MergedPrCandidate {
                id: c.id.clone(),
                status: c.status.clone(),
                landing_state: c.landing_state.clone(),
                branch: c.branch.clone(),
                repo_path: c.repo_path.clone(),
                project_id: Some(c.project_id.clone()),
                delivery_commit: c.delivery_commit.clone(),
                reopened_at: c.reopened_at.clone(),
            })
            .collect();
        let outside = |card: &MergedPrCandidate| self.desk.outside_main(&card.repo_path, &card.branch, card.delivery_commit.as_deref());
        settle_merged_pull_requests(&asked, self, &outside, &mut |card, pull_request, commit| {
            // A merged pull request says the work arrived, not that it is still there.
            let delivered = card.delivery_commit.as_deref().filter(|c| !c.is_empty());
            if delivered.is_some_and(|c| trees::work_on_published_main(Path::new(&card.repo_path), c) != trees::WorkOnMain::There) {
                return;
            }
            close_card_merged_on_github(self, card, pull_request, commit, &|| self.board.now());
            if let Some(original) = cards.iter().find(|c| c.id == card.id) {
                closed(original);
            }
        });
    }
    fn broadcast(&self, frame: Value) {
        self.app.ctx.events.publish(frame);
    }
}

// ---- a delivery that is already on main ----

impl LandingDesk {
    /// `createPublishCardBranch`, its merged case: a card going to review whose
    /// branch a merged pull request already carries is closed. `Some` is what the
    /// delivering agent is told; `None` leaves the delivery to go on.
    pub(crate) fn close_merged_delivery(&self, task_id: &str, branch: &str, repo_path: &str, merged: &MergedTip) -> Option<String> {
        let sweeps = Sweeps::of(&self.host.app.upgrade()?)?;
        let id = task_id.to_string();
        let card = sweeps.board.read(move |svc| svc.get(&id, None)).map_err(|e| eprintln!("[publish-delivery] {task_id}: {e}")).ok()??.task;
        // Open steps keep it open too: closing would refuse, and clear the chip of the agent still delivering.
        if card.subtask_count > card.subtask_done_count {
            return None;
        }
        let merge_commit = merged.merge_commit.as_deref().filter(|c| !c.is_empty())?;
        let candidate = MergedPrCandidate {
            id: task_id.into(),
            status: card.status.to_string(),
            landing_state: card.landing_state.clone(),
            branch: branch.into(),
            repo_path: repo_path.into(),
            project_id: Some(card.project_id.clone()),
            delivery_commit: Some(merged.head_ref_oid.clone()),
            reopened_at: card.reopened_at.clone(),
        };
        let pull_request = CardPullRequest {
            number: Some(merged.number),
            merged_at: merged.merged_at.clone(),
            merge_commit: merged.merge_commit.clone(),
            head_ref_oid: Some(merged.head_ref_oid.clone()),
        };
        if !merged_pr_is_cards(&candidate, &pull_request) {
            return None;
        }
        let closed = close_card_merged_on_github(sweeps.as_ref(), &candidate, &pull_request, merge_commit, &|| sweeps.board.now());
        let id = task_id.to_string();
        if let Ok(Some(found)) = sweeps.board.read(move |svc| svc.get(&id, None)) {
            BootPasses::broadcast(sweeps.as_ref(), serde_json::json!({ "type": "task:updated", "projectId": found.task.project_id, "task": found.task }));
        }
        (closed.as_deref() == Some("done")).then(|| {
            format!("the work of `{branch}` is already on main through {}: the card is closed as done, there is nothing to deliver. do not set status='review' again", merged.url)
        })
    }
}

// ---- the timers ----

fn timer_list(env: &Env) -> Vec<Timer> {
    let delay = |d: Duration| Duration::from_millis(boot_timer_delay(d.as_millis() as f64, env) as u64);
    timers(&|what| quiet_skip(what, env), &delay)
}

pub(super) fn production_timer(env: &Env) -> Option<Timer> {
    timer_list(env).into_iter().find(|t| t.pass == Pass::ProductionCheckout)
}

/// `TOPICS_LIVE_CHECKOUT`, else the checkout the server runs from.
fn live_checkout(runner: &dyn Runner, root: &Path, env: &Env) -> Option<String> {
    if let Some(named) = env.get("TOPICS_LIVE_CHECKOUT").filter(|v| !v.is_empty()) {
        return Some(named.clone());
    }
    let out = runner.git(&root.to_string_lossy(), &["rev-parse", "--show-toplevel"], timeouts::QUERY);
    (out.code == 0).then(|| out.stdout.trim().to_string()).filter(|s| !s.is_empty())
}

/// Bun's timer of the production check; `None` in quiet mode.
pub(super) fn arm_production_check(app: &Arc<App>, env: &Env) -> Option<tokio::task::JoinHandle<()>> {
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

/// Once, a little after boot.
const REVIEW_PREVIEWS_MS: f64 = 8_000.0;

/// The passes over cards and repositories: the audit, the merged pull requests
/// and the unpushed lands, each on its own timer.
pub(super) fn arm_passes(app: &Arc<App>, env: &Env) -> Vec<tokio::task::JoinHandle<()>> {
    let Some(sweeps) = Sweeps::of(app) else {
        eprintln!("[landing] not armed: landing audit, merged pull requests, unpushed lands (not wired: server-tasks, no board)");
        return Vec::new();
    };
    let refusals = Arc::new(Mutex::new(Refusals::default()));
    let previews = (!quiet_skip("review previews sweep (builds and dev servers)", env)).then(|| {
        let (sweeps, first) = (sweeps.clone(), Duration::from_millis(boot_timer_delay(REVIEW_PREVIEWS_MS, env) as u64));
        tokio::spawn(async move {
            tokio::time::sleep(first).await;
            if tokio::task::spawn_blocking(move || sweeps.cover_review_cards()).await.is_err() {
                eprintln!("[landing] the previews of the cards in review were not read again");
            }
        })
    });
    timer_list(env)
        .into_iter()
        .filter(|t| t.pass != Pass::ProductionCheckout)
        .map(|timer| {
            let (sweeps, env, refusals) = (sweeps.clone(), env.clone(), refusals.clone());
            tokio::spawn(async move {
                let booted = tokio::time::Instant::now();
                tokio::time::sleep(timer.first).await;
                let mut next = booted;
                loop {
                    let (sweeps, env, refusals) = (sweeps.clone(), env.clone(), refusals.clone());
                    let round = move || {
                        // The audit asks git about every delivery: not beside the cleanup of the checkouts.
                        let _turn = (timer.pass == Pass::LandingAudit).then(topics_server_core::background::turn);
                        sweeps.run(timer.pass, &env, &refusals);
                    };
                    if tokio::task::spawn_blocking(round).await.is_err() {
                        eprintln!("[landing] {:?} fallito", timer.pass); // allow-italian: the line Bun logs
                    }
                    if timer.every_from_first {
                        tokio::time::sleep(timer.every).await;
                    } else {
                        // Counted from boot, as `setInterval` beside the first `setTimeout`.
                        next += timer.every;
                        while next <= tokio::time::Instant::now() {
                            next += timer.every;
                        }
                        tokio::time::sleep_until(next).await;
                    }
                }
            })
        })
        .chain(previews)
        .collect()
}

/// The timers of `onAutoLand` in `server/boot/tasks-router.ts`: a wait for zero
/// turns lives in memory and a reload loses it, so the verdict is asked again at
/// boot and every ten minutes.
const AUTO_LAND_FIRST: Duration = Duration::from_secs(90);
const AUTO_LAND_EVERY: Duration = Duration::from_secs(600);

/// `None` in quiet mode: the sweep lands and pushes.
pub(super) fn auto_land_timer(env: &Env) -> Option<(Duration, Duration)> {
    let delay = |d: Duration| Duration::from_millis(boot_timer_delay(d.as_millis() as f64, env) as u64);
    (!quiet_skip("auto-land sweep", env)).then(|| (delay(AUTO_LAND_FIRST), AUTO_LAND_EVERY))
}

pub(super) fn arm_auto_land(app: &Arc<App>, env: &Env) -> Option<tokio::task::JoinHandle<()>> {
    let (first, every) = auto_land_timer(env)?;
    let desk = app.services.find::<LandingDesk>()?;
    Some(tokio::spawn(async move {
        let mut next = tokio::time::Instant::now() + every;
        tokio::time::sleep(first).await;
        loop {
            let desk = desk.clone();
            match tokio::task::spawn_blocking(move || desk.sweep_auto_land()).await {
                Ok(Ok(_)) => {}
                Ok(Err(error)) => eprintln!("[auto-land] spazzata fallita {error}"), // allow-italian: the line Bun logs
                Err(error) => eprintln!("[auto-land] spazzata fallita {error}"), // allow-italian: the line Bun logs
            }
            tokio::time::sleep_until(next).await;
            next += every;
        }
    }))
}

/// `resumePendingDeliveries` of `routes/tasks.ts`: a round may run commands and
/// push a branch, so a quiet copy of a database restarts none.
pub(super) fn arm_pending_deliveries(app: &Arc<App>, env: &Env) -> Option<tokio::task::JoinHandle<()>> {
    if quiet_skip("pending deliveries", env) {
        return None;
    }
    let desk = app.services.find::<LandingDesk>()?;
    Some(tokio::task::spawn_blocking(move || desk.resume_pending_deliveries()))
}

pub(super) fn arm(app: &Arc<App>, env: &Env) {
    super::node_delivery::arm_checkout_sweep(app, env);
    arm_pending_deliveries(app, env);
    arm_production_check(app, env);
    arm_passes(app, env);
    arm_auto_land(app, env);
}
