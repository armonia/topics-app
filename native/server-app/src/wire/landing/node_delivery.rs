//! The deliveries planted from another machine: their CI and their measure
//! (`onAutoLand` and `nodeMeter` of `routes/tasks-land.ts`, `boot/tasks-router.ts`).
//! The rules are `server-landing::NodeDeliveryMeter`'s; here are the throwaway
//! checkouts, what GitHub says of the delivered commit and the wait on the card.
//!
//! The visual proof of the planted branch is not made here (it needs a browser):
//! `dispatcher/remote/delivery.rs` says so on the card.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use serde_json::json;
use topics_server_core::js;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_landing::github::commit_ci::{github_red_message, CommitCi, SharedCommitCi};
use topics_server_landing::github::node_delivery_meter::{BeforeReview, CiFirst, DeliveryCi, NodeDeliveryCheckout, CI_WAIT_POLL};
use topics_server_landing::ports::{timeouts, Command, Runner};
use topics_server_review::api::ci as ci_api;
use topics_server_review::ports::ci::Task;
use topics_server_shared::server::boot_timer_delay::boot_timer_delay;
use topics_server_shared::server::quiet_mode::{is_quiet_mode, quiet_skip};
use topics_server_worktrees::api as trees;

use super::LandingDesk;
use crate::wire::review::on_board;
use crate::wire::tasks::date_ms;
use crate::wire::tasks_api::{self, Delivered, Settled, ENTRY_CI_POLL};
use crate::App;

/// What the desk keeps for the node deliveries.
pub(super) struct NodeDeliveries {
    checkouts: OnceLock<trees::NodeCheckouts>,
    ci: SharedCommitCi,
    ci_poll_ms: AtomicU64,
    entry_poll_ms: AtomicU64,
    /// How long a checkout given back stays warm.
    warm_ms: AtomicU64,
}

fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

impl Default for NodeDeliveries {
    fn default() -> Self {
        Self { checkouts: OnceLock::new(), ci: SharedCommitCi::default(), ci_poll_ms: AtomicU64::new(millis(CI_WAIT_POLL)), entry_poll_ms: AtomicU64::new(millis(ENTRY_CI_POLL)), warm_ms: AtomicU64::new(millis(trees::IDLE_CHECKOUT_TTL)) }
    }
}

impl NodeDeliveries {
    /// Short polls, and checkouts that go as soon as they are given back.
    #[cfg(test)]
    pub(super) fn hurry(&self, poll: Duration) {
        self.warm_ms.store(0, Ordering::Relaxed);
        self.ci_poll_ms.store(millis(poll), Ordering::Relaxed);
        self.entry_poll_ms.store(millis(poll), Ordering::Relaxed);
    }
}

/// A checkout lent to one measure. Given back once, also when it is only dropped.
struct Lent {
    cwd: String,
    checkout: Mutex<Option<trees::NodeCheckout>>,
}

impl Lent {
    fn with<T>(&self, ask: impl FnOnce(&trees::NodeCheckout) -> T) -> Option<T> {
        self.checkout.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map(ask)
    }
}

impl NodeDeliveryCheckout for Lent {
    fn cwd(&self) -> String {
        self.cwd.clone()
    }
    fn head(&self) -> Option<String> {
        self.with(trees::NodeCheckout::head).flatten()
    }
    fn reattach(&self, commit: &str) -> Option<bool> {
        self.with(|checkout| checkout.reattach(commit))
    }
    fn release(&self) {
        let checkout = self.checkout.lock().unwrap_or_else(PoisonError::into_inner).take();
        if let Some(checkout) = checkout {
            checkout.release();
        }
    }
}

impl Drop for Lent {
    fn drop(&mut self) {
        self.release();
    }
}

/// GitHub's CI of a delivery, and the wait written on its card.
struct NodeCi(Arc<LandingDesk>);

impl CiFirst for NodeCi {
    fn ci(&self, task_id: &str, fresh: bool) -> Result<DeliveryCi, String> {
        let desk = &self.0;
        let task = desk.node_card(task_id)?;
        let Some(commit) = task.as_ref().and_then(|t| t.filled("deliveryCommit")) else { return Ok(DeliveryCi::Absent) };
        let repo = desk.delivery_ref(task_id).map(|found| found.repo_path).unwrap_or_default();
        // The shared list lasts a third of a poll: a verdict is seen at most a poll and a third late.
        let ci = desk.nodes.ci.ask(desk.runner().as_ref(), &repo, commit, fresh, self.poll() / 3);
        Ok(match ci {
            CommitCi::Green => DeliveryCi::Green,
            CommitCi::Running => DeliveryCi::Running,
            CommitCi::Unlisted => DeliveryCi::Unlisted,
            CommitCi::Absent => DeliveryCi::Absent,
            CommitCi::Unread => DeliveryCi::Unread,
            CommitCi::Red { failed, url } => {
                let inherited = task.as_ref().is_some_and(|task| desk.red_is_of_main(task, &failed));
                let red = (!inherited).then(|| github_red_message(commit, &failed, url.as_deref()));
                DeliveryCi::Red { red, failed }
            }
        })
    }
    fn read_wait(&self, task_id: &str) -> Option<(String, i64)> {
        let found = self.0.host.read(|db| {
            db.query_row("SELECT review_wait_key, review_wait_until FROM tasks WHERE id = ?1", [task_id], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))).optional()
        });
        let (key, until) = found.map_err(|e| eprintln!("[node-meter] wait of {task_id}: {}", e.0)).ok()??;
        Some((key.filter(|k| !k.is_empty())?, date_ms(&until?)?.round() as i64))
    }
    fn write_wait(&self, task_id: &str, wait: Option<(&str, i64)>) {
        let (id, wait) = (task_id.to_string(), wait.map(|(key, until)| (key.to_string(), js::iso_time(until))));
        let _inside = self.0.host.runtime.enter();
        let written = self.0.host.board().map_err(|e| e.0).and_then(|board| {
            on_board(board, move |svc| Ok(topics_server_tasks::rows::set_review_wait(svc.db, &id, wait.as_ref().map(|(k, u)| (k.as_str(), u.as_str()))).map(drop)?))
        });
        if let Err(error) = written {
            eprintln!("[node-meter] wait of {task_id} not written: {error}");
        }
    }
    fn publish(&self, task_id: &str) -> Result<Option<String>, String> {
        self.0.publish_node_branch(task_id)
    }
    fn attach_evidence(&self, task_id: &str, commit: &str) {
        let Some(found) = self.0.delivery_ref(task_id) else { return };
        self.0.flow_host().attach_card_evidence_now(task_id, commit, &found.repo_path);
    }
    fn poll(&self) -> Duration {
        Duration::from_millis(self.0.nodes.ci_poll_ms.load(Ordering::Relaxed))
    }
}

impl LandingDesk {
    /// Is the CI of `commit` green now, judged as the delivery judges it.
    pub(crate) fn commit_ci_green(&self, repo: &str, commit: &str) -> bool {
        self.nodes.ci.ask(self.runner().as_ref(), repo, commit, true, Duration::ZERO) == CommitCi::Green
    }

    fn node_card(&self, task_id: &str) -> Result<Option<Task>, String> {
        let board = self.host.board().map_err(|e| e.0)?;
        let found = board.read(|svc| svc.get(task_id, None)).map_err(|e| e.to_string())?;
        found.map(|found| serde_json::to_value(found.task).map(Task).map_err(|e| e.to_string())).transpose()
    }

    /// Does main (or enough other cards) show every one of these red too. Not known is no:
    /// the red is then the card's.
    fn red_is_of_main(&self, task: &Task, failed: &[String]) -> bool {
        let Some(phase) = self.host.app.upgrade().and_then(|app| app.services.find::<ci_api::CiPhase>()) else { return false };
        let is_shard = |name: &str| name.strip_prefix("unit (").and_then(|r| r.strip_suffix(')')).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
        // A wide pull request runs the unit shards too: main's job for them is `unit`.
        let mut names: Vec<&str> = failed.iter().map(|name| if is_shard(name) { "unit" } else { name.as_str() }).collect();
        let mut seen = std::collections::HashSet::new();
        names.retain(|name| seen.insert(*name));
        let checks: Vec<_> = names.iter().map(|name| json!({ "name": name, "cmd": "", "ok": false, "code": 1, "ms": 0, "timedOut": false, "tail": "" })).collect();
        let mut asked = task.clone();
        asked.0["checks"] = json!(checks);
        let project = asked.project_id().to_string();
        self.flow_host().wait(async move { phase.inherited_red_of(&project, &asked).await }).ok().flatten().is_some()
    }

    fn node_checkouts(&self) -> &trees::NodeCheckouts {
        self.nodes.checkouts.get_or_init(|| {
            let root = trees::node_check_root(&self.host);
            trees::NodeCheckouts::new(Arc::new(self.host.clone()), root, trees::IDLE_CHECKOUTS_PER_REPO, Duration::from_millis(self.nodes.warm_ms.load(Ordering::Relaxed)))
        })
    }

    /// A checkout of the DELIVERED COMMIT, detached: the branch can move under the measure.
    /// Stricter than Bun, which takes "no checkout" for a pass: what cannot be checked out was
    /// not measured, and the card says so.
    pub(super) fn open_node_checkout(&self, task_id: &str) -> Result<Option<Arc<dyn NodeDeliveryCheckout>>, String> {
        let commit = self.node_card(task_id)?.and_then(|t| t.filled("deliveryCommit").map(str::to_string)).ok_or("the card records no delivery commit")?;
        let found = self.delivery_ref(task_id).ok_or("the delivered branch is in no checkout of this machine")?;
        let checkout = self
            .node_checkouts()
            .open_delivery(found.repo_path.as_ref(), &found.branch, &commit, task_id)
            .ok_or_else(|| format!("no checkout of {} could be made", found.branch))?;
        Ok(Some(Arc::new(Lent { cwd: checkout.cwd().to_string_lossy().into_owned(), checkout: Mutex::new(Some(checkout)) })))
    }

    pub(super) fn node_ci(self: Arc<Self>) -> Arc<dyn CiFirst> {
        Arc::new(NodeCi(self))
    }

    /// `entryCi`: on a board with no commands the delivery waits for the CI of its own pull
    /// request. `Some`: the red the agent reads.
    pub(super) fn node_entry_ci(&self, task_id: &str) -> Result<Option<String>, String> {
        let app = self.host.app.upgrade().ok_or("the server is closing")?;
        let Some(task) = self.node_card(task_id)? else { return Ok(None) };
        let (Some(commit), Some(branch)) = (task.filled("deliveryCommit"), task.filled("deliveryBranch")) else { return Ok(None) };
        let Some(repo) = self.delivery_ref(task_id).map(|found| found.repo_path) else { return Ok(None) };
        // The node sends a bundle: without the push there is no pull request CI to wait for.
        if let Some(refused) = self.publish_node_branch(task_id).unwrap_or_else(Some) {
            eprintln!("[node-meter] {}: branch not published before the CI gate: {refused}", task_id.get(..8).unwrap_or(task_id));
        }
        let run = |argv: &[&str], cwd: &str| {
            let out = self.runner().run(&Command { argv, cwd: Some(cwd), timeout: timeouts::QUERY, ..Command::default() });
            (out.code, out.stdout)
        };
        let poll = Duration::from_millis(self.nodes.entry_poll_ms.load(Ordering::Relaxed));
        let _inside = self.host.runtime.enter();
        Ok(match tasks_api::wait_for_entry_ci(&app, task_id, &Delivered { repo: &repo, branch, commit }, &run, poll) {
            Settled::Refused(red) => Some(red),
            Settled::Left | Settled::Enters => None,
        })
    }

    /// `measureNodeDelivery`: the bar of a delivery in review, then the automatic land.
    pub(crate) fn measure_node_delivery(&self, task_id: &str) -> Result<(), String> {
        let _inside = self.host.runtime.enter();
        self.flow().node_meter().ok_or("no meter of the node deliveries")?.measure(task_id);
        Ok(())
    }

    /// `measureNodeDeliveryBeforeReview`: GitHub's CI, or the same bar, while the card is still
    /// with its agent. `on_slot` fires when the measure gets its place.
    pub(crate) fn measure_before_review(&self, task_id: &str, wait_ceiling: Duration, on_slot: Box<dyn FnOnce() + Send>) -> Result<BeforeReview, String> {
        let _inside = self.host.runtime.enter();
        let flow = self.flow();
        let meter = flow.node_meter().ok_or("no meter of the node deliveries")?;
        Ok(meter.measure_before_review(task_id, Some(on_slot), Some(wait_ceiling)))
    }

    /// `publishCardBranch`: the planted branch on origin with its draft pull request, or why the
    /// card must not enter review.
    pub(crate) fn publish_node_branch(&self, task_id: &str) -> Result<Option<String>, String> {
        if is_quiet_mode(&topics_server_shared::api::process_env()) {
            return Ok(Some("quiet mode: no branch is published".into()));
        }
        let app = self.host.app.upgrade().ok_or("the server is closing")?;
        let _inside = self.host.runtime.enter();
        tasks_api::publish_card_branch(&app, task_id)
    }

    /// The server is on its way out: an answer of the measure would be about nothing.
    pub(crate) fn measures_are_stopping(&self) -> bool {
        self.host.app.upgrade().and_then(|app| app.services.find::<topics_server_review::api::checks::Brakes>()).is_none_or(|brakes| brakes.stopping())
    }
}

/// After the windows have connected again and the turns have been taken back.
const CHECKOUT_SWEEP_AFTER_MS: f64 = 4.0 * 60_000.0;

/// The checkouts an earlier process left: cut in the middle of a measure, nothing else would
/// remove them. In a quiet copy they belong to the real server.
pub(super) fn arm_checkout_sweep(app: &Arc<App>, env: &topics_server_shared::api::Env) -> Option<tokio::task::JoinHandle<()>> {
    if quiet_skip("boot sweep of node-check checkouts", env) {
        return None;
    }
    let desk = app.services.find::<LandingDesk>()?;
    let first = Duration::from_millis(boot_timer_delay(CHECKOUT_SWEEP_AFTER_MS, env) as u64);
    // Read now: in four minutes the folder also holds what this process is measuring and reviewing.
    let left = desk.node_checkouts().left_behind();
    Some(tokio::spawn(async move {
        tokio::time::sleep(first).await;
        let swept = tokio::task::spawn_blocking(move || sweep_checkouts(&desk, &left)).await;
        if let Err(error) = swept {
            eprintln!("[node-checks] the sweep of the checkouts left behind failed: {error}");
        }
    }))
}

fn sweep_checkouts(desk: &LandingDesk, left: &trees::LeftBehind) {
    let gone = desk.node_checkouts().sweep_in_turns(left, &topics_server_core::background::turn);
    if !gone.is_empty() {
        let names: Vec<_> = gone.iter().filter_map(|path| path.file_name()).map(|name| name.to_string_lossy()).collect();
        eprintln!("[node-checks] {} checkout lasciati dal processo prima, tolti: {}", gone.len(), names.join(", ")); // allow-italian: the line Bun logs
    }
}
