//! `consumption-tree-wiring.ts`: where the consumption tree's sources come from
//! in the server without Bun. Every reading reuses what is already measured: the
//! fleet's `ps` table, the ticks and the reaped children read with it, the cached
//! quota.

use std::collections::{HashMap, HashSet};
use std::io::Read as _;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::extract::Request;
use axum::response::Response;
use indexmap::IndexMap;
use serde_json::Value;
use topics_server_chat::api::{ConsumptionReading, SessionConsumptionService};
use topics_server_chat::checks::consumption_sources::{node_waiters, project_of_folder, ProjectFolder, SupervisedPids};
use topics_server_chat::checks::consumption_tree::{QueuedCardRow, QueuedCommand};
use topics_server_chat::checks::consumption_tree_service::{ConsumptionTreeDeps, ConsumptionTreeService, TreeRow, TreeTable};
use topics_server_chat::checks::session_attribution::AttrRoot;
use topics_server_chat::checks::session_consumption::ConsumptionTable;
use topics_server_chat::checks::shared_consumption_tree::ConsumptionTreeAnswer;
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::Connection;
use topics_server_core::server_jobs::{list_ended_jobs, EndedJob};
use topics_server_core::{Ctx, Reply};
use topics_server_fleet::machine::cpu::sum_ticks;
use topics_server_fleet::machine::host::{cpu_times, memory_bytes};
use topics_server_metering::machine::fleet::{proc_cwd, Fleet, process_started_at, responsible_pid, TableProbe};
use topics_server_metering::machine::reaped_cpu::read_child_cpu_seconds;
use topics_server_prompt::memory_gate::{parse_linux_memory, parse_vm_stat};
use topics_server_remote_agents::cloud::node::CLOUD_NODE_HOST;
use topics_server_shared::shared::project_label::project_label;
use topics_server_tasks::api::{ListTasksInput, TaskService};
use topics_server_tasks::pure::board_base::project_id_for_path;

use super::consumption::Sources;
use super::project_weight;
use super::{failed, not_wired};
use crate::wire::capacity::HeavySlots;
use crate::wire::metering::money::MoneyServices;
use crate::wire::tasks::Board;
use crate::App;

/// The children's CPU is read with each table only this long after the last look.
const WATCHED_MS: i64 = 30_000;
/// On macOS the used memory costs a `vm_stat`: one per this long, not one per reading.
const MAC_MEMORY_TTL: Duration = Duration::from_secs(30);
/// The board's queue and a detached process's folder change rarely: read once per this long.
const SLOW_TTL: Duration = Duration::from_secs(15);
/// The tree waits for a listing: a stuck service manager must not hold it.
const LISTING_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone)]
struct NodeCard {
    id: String,
    title: String,
    board_id: String,
}

#[derive(Default)]
struct Slow {
    folders: HashMap<i64, Option<String>>,
    folders_at: Option<Instant>,
    node_cards: Option<(Instant, Vec<NodeCard>)>,
    mac_memory: Option<(Instant, Option<f64>)>,
}

/// One per process: the window's base and the slow readings are memory.
pub struct TreeWire {
    service: ConsumptionTreeService,
    supervised: SupervisedPids,
    slow: Mutex<Slow>,
    watched_until: Arc<AtomicI64>,
    probing: AtomicBool,
}

impl Default for TreeWire {
    fn default() -> Self {
        Self {
            service: ConsumptionTreeService::default(),
            supervised: SupervisedPids::new(std::env::consts::OS, listing),
            slow: Mutex::default(),
            watched_until: Arc::default(),
            probing: AtomicBool::new(false),
        }
    }
}

/// One bounded command's output; empty when it cannot run or hangs.
fn listing(argv: &[&str]) -> String {
    let Some((program, args)) = argv.split_first() else { return String::new() };
    let Ok(mut child) = Command::new(program).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn() else {
        return String::new();
    };
    let Some(mut stdout) = child.stdout.take() else { return String::new() };
    let (done, finished) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut text = String::new();
        let _ = done.send(stdout.read_to_string(&mut text).map(|_| text));
    });
    let answer = finished.recv_timeout(LISTING_TIMEOUT);
    if answer.is_err() {
        let _ = child.kill();
    }
    let _ = child.wait();
    answer.ok().and_then(Result::ok).unwrap_or_default()
}

struct Live<'a> {
    db: &'a Connection,
    ctx: &'a Ctx,
    wire: &'a TreeWire,
    sources: &'a Sources,
    local: Option<String>,
    consumption: Arc<SessionConsumptionService>,
    board: Arc<Board>,
}

impl Live<'_> {
    fn projects(&self) -> Vec<ProjectFolder> {
        let read = || -> topics_server_core::rusqlite::Result<Vec<ProjectFolder>> {
            let mut statement = self.db.prepare("SELECT path, name FROM projects WHERE archived = 0")?;
            let rows = statement.query_map([], |r| Ok(ProjectFolder { path: r.get(0)?, name: r.get(1)? }))?;
            rows.collect()
        };
        read().unwrap_or_default()
    }

    fn slow(&self) -> std::sync::MutexGuard<'_, Slow> {
        self.wire.slow.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The cards that wait for a machine which is not this one.
    fn node_cards(&self, tasks: &TaskService) -> Vec<NodeCard> {
        if let Some((_, cards)) = self.slow().node_cards.as_ref().filter(|(at, _)| at.elapsed() <= SLOW_TTL) {
            return cards.clone();
        }
        let input = ListTasksInput { scope: "all".into(), status: Some("todo".into()), roots_only: Some(true), ..Default::default() };
        let todo: Vec<Value> = match tasks.list(&input) {
            Ok(found) => found.iter().filter_map(|t| serde_json::to_value(t).ok()).collect(),
            Err(error) => {
                eprintln!("[consumption-tree] the queue cannot be read: {error}");
                return Vec::new();
            }
        };
        let text = |t: &Value, key: &str| t[key].as_str().unwrap_or_default().to_string();
        let cards: Vec<NodeCard> = node_waiters(&todo, self.local.as_deref())
            .into_iter()
            .map(|t| NodeCard { id: text(t, "id"), title: text(t, "text"), board_id: text(t, "projectId") })
            .collect();
        self.slow().node_cards = Some((Instant::now(), cards.clone()));
        cards
    }
}

impl ConsumptionTreeDeps for Live<'_> {
    fn table(&self, max_age_ms: Option<i64>) -> Option<TreeTable> {
        let fleet = self.sources.fleet();
        self.wire.watched_until.store(now_ms() + WATCHED_MS, Ordering::Relaxed);
        if !self.wire.probing.swap(true, Ordering::Relaxed) {
            let watched_until = self.wire.watched_until.clone();
            fleet.set_table_probe(move |rows| TableProbe {
                ticks: cpu_times().and_then(|cpus| sum_ticks(&cpus)).map(|t| (t.busy, t.total)),
                child_seconds: (now_ms() <= watched_until.load(Ordering::Relaxed))
                    .then(|| rows.iter().filter_map(|r| Some((r.pid, read_child_cpu_seconds(r.pid)?))).collect()),
            });
        }
        let usage = max_age_ms.map_or_else(|| fleet.usage(), |ms| fleet.usage_within(ms as f64));
        let table = fleet.last_table()?;
        if usage["supported"] != Value::Bool(true) {
            return None;
        }
        let self_pid = i64::from(std::process::id());
        let roots = fleet.roots(&table.rows, self_pid).into_iter().map(|(id, pid)| AttrRoot { id, pid }).collect();
        let probed = table.probed.unwrap_or_default();
        let rows = table
            .rows
            .into_iter()
            .map(|r| TreeRow { pid: r.pid, ppid: r.ppid, mem_kb: r.footprint_kb.unwrap_or(r.rss_kb), cpu_seconds: r.cpu_seconds, command: r.command })
            .collect();
        Some(TreeTable { at: table.at as i64, rows, ticks: probed.ticks, child_seconds: probed.child_seconds, roots, cores: fleet.cpu_cores() })
    }

    fn compute(&self, table: &ConsumptionTable, ran_keys: &[String]) -> ConsumptionReading {
        self.sources.compute(self.db, self.local.clone(), &self.consumption, table, ran_keys)
    }

    fn memory_used_mb(&self) -> Option<f64> {
        const MB: f64 = 1024.0 * 1024.0;
        let total_mb = memory_bytes()?.0 / MB;
        if cfg!(target_os = "linux") {
            let free = parse_linux_memory(&std::fs::read_to_string("/proc/meminfo").ok()?)?;
            return Some(total_mb - free);
        }
        if let Some((_, used)) = self.slow().mac_memory.filter(|(at, _)| at.elapsed() <= MAC_MEMORY_TTL) {
            return used;
        }
        let used = parse_vm_stat(&listing(&["vm_stat"])).map(|free| total_mb - free);
        self.slow().mac_memory = Some((Instant::now(), used));
        used
    }

    fn started_at(&self, pid: i64) -> Option<i64> {
        process_started_at(pid)
    }

    fn responsible_of(&self, pid: i64) -> Option<i64> {
        responsible_pid(pid)
    }

    fn quota(&self) -> HashMap<String, f64> {
        // Never waited for: the last reading serves, and a new one is prepared in its own thread.
        let Some(money) = self.sources.app().services.find::<MoneyServices>() else { return HashMap::new() };
        let Some(reading) = money.quota.shared(now_ms() as f64) else { return HashMap::new() };
        let points = reading.data["chatPoints24h"].as_object();
        points.into_iter().flatten().filter_map(|(id, v)| Some((id.clone(), v.as_f64()?))).collect()
    }

    fn queued_commands(&self) -> Vec<QueuedCommand> {
        let Some(slots) = self.sources.app().services.find::<HeavySlots>() else { return Vec::new() };
        slots.waiting().into_iter().map(|(position, pid)| QueuedCommand { pid, position }).collect()
    }

    fn queued_cards(&self) -> Vec<QueuedCardRow> {
        let tasks = TaskService::new(self.db, &*self.board);
        let names: IndexMap<String, String> = self.projects().into_iter().map(|p| (project_id_for_path(&p.path), p.name)).collect();
        let labels = names.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let row = |code: &'static str| {
            let labels = &labels;
            move |(i, t): (usize, NodeCard)| QueuedCardRow {
                project: Some(project_label(&t.board_id, labels)),
                id: t.id,
                title: t.title,
                board_id: t.board_id,
                position: i + 1,
                code,
            }
        };
        let waiting = match tasks.memory_waiter_ids().and_then(|ids| tasks.queue_cards(&ids)) {
            Ok(cards) => cards,
            Err(error) => {
                eprintln!("[consumption-tree] the cards waiting for memory cannot be read: {error}");
                Vec::new()
            }
        };
        let text = |t: &Value, key: &str| t[key].as_str().unwrap_or_default().to_string();
        let memory: Vec<QueuedCardRow> = waiting
            .iter()
            .filter(|t| t["queueable"] == Value::Bool(true))
            .map(|t| NodeCard { id: text(t, "id"), title: text(t, "text"), board_id: text(t, "projectId") })
            .enumerate()
            .map(row("memory"))
            .collect();
        let listed: HashSet<&str> = memory.iter().map(|c| c.id.as_str()).collect();
        let node: Vec<QueuedCardRow> =
            self.node_cards(&tasks).into_iter().filter(|c| !listed.contains(c.id.as_str())).enumerate().map(row("node")).collect();
        memory.into_iter().chain(node).collect()
    }

    fn is_cloud(&self, machine: &str) -> bool {
        self.db.query_row("SELECT 1 FROM machines WHERE name = ?1 AND hostname = ?2", [machine, CLOUD_NODE_HOST], |_| Ok(())).is_ok()
    }

    fn ended_jobs(&self) -> Vec<EndedJob> {
        list_ended_jobs()
    }

    fn project_of_pid(&self, pid: i64) -> Option<String> {
        let mut slow = self.slow();
        if slow.folders_at.is_none_or(|at| at.elapsed() > SLOW_TTL) {
            (slow.folders, slow.folders_at) = (HashMap::new(), Some(Instant::now()));
        }
        if let Some(found) = slow.folders.get(&pid) {
            return found.clone();
        }
        let worktrees = self.ctx.home.join(".topics").join("worktrees").to_string_lossy().into_owned();
        let found = proc_cwd(pid).and_then(|cwd| project_of_folder(&cwd, &self.projects(), &worktrees));
        slow.folders.insert(pid, found.clone());
        found
    }

    fn supervised_pids(&self) -> HashSet<i64> {
        self.wire.supervised.read()
    }
}

/// `url.searchParams.get("session")`.
fn session_of(query: Option<&str>) -> Option<String> {
    topics_server_people::solo::query_value(query, "session")
}

/// One reading of the tree by `service`, or what is missing to make one. Blocking.
fn read_tree(app: &Arc<App>, ctx: &Ctx, service: &ConsumptionTreeService, session: Option<&str>) -> Result<ConsumptionTreeAnswer, Option<&'static str>> {
    let sources = Sources::find(app).map_err(Some)?;
    let board = app.services.find::<Board>().ok_or(Some("server-tasks::TaskService::list"))?;
    let wire = app.services.get::<TreeWire>();
    let local = sources.local_machine();
    ctx.db
        .read_blocking(|db| {
            let consumption = app.services.get::<SessionConsumptionService>();
            let live = Live { db, ctx, wire: &wire, sources: &sources, local: local.clone(), consumption, board: board.clone() };
            Ok(service.read(&live, session))
        })
        .map_err(|error| {
            eprintln!("[usage] {error}");
            None
        })
}

/// Reads each project's weight every few minutes, and hands the measured tree to the
/// view so that opening it shows the processor at once.
pub(super) fn watch_weights(app: &Arc<App>) {
    let app = Arc::downgrade(app);
    tokio::spawn(async move {
        // Its own window: two tables a minute apart, which no viewer can shorten.
        let service = Arc::new(ConsumptionTreeService::with_max_window(2 * project_weight::WINDOW.as_millis() as i64));
        let mut beat = tokio::time::interval(project_weight::rules::EVERY);
        beat.tick().await;
        loop {
            beat.tick().await;
            let mut measured = None;
            for first in [true, false] {
                if !first {
                    tokio::time::sleep(project_weight::WINDOW).await;
                }
                let Some(app) = app.upgrade() else { return };
                let service = service.clone();
                measured = tokio::task::spawn_blocking(move || read_tree(&app, &app.ctx.clone(), &service, None).ok()).await.ok().flatten();
            }
            let (Some(app), Some(tree)) = (app.upgrade(), measured) else { continue };
            if let Err(error) = tokio::task::spawn_blocking(move || keep_weights(&app, tree)).await.unwrap_or_else(|e| Err(e.to_string())) {
                eprintln!("[project-weight] {error}");
            }
        }
    });
}

fn keep_weights(app: &App, tree: ConsumptionTreeAnswer) -> Result<(), String> {
    let cores = app.services.find::<Fleet>().ok_or("no fleet")?.cpu_cores();
    let Some(readings) = project_weight::readings(&tree, cores) else { return Ok(()) };
    let at = tree.at;
    app.services.get::<TreeWire>().service.seed(tree);
    project_weight::tick(&app.services.find::<Board>().ok_or("no board")?, at, &readings)
}

/// `GET /api/usage/consumption/tree[?session=<key>]`.
pub(super) async fn answer(app: Option<Arc<App>>, ctx: Ctx, req: Request) -> Response {
    let Some(app) = app else { return Reply::error(503, "Shutting down") };
    let session = session_of(req.uri().query());
    let asked = tokio::task::spawn_blocking(move || {
        let wire = app.services.get::<TreeWire>();
        read_tree(&app, &ctx, &wire.service, session.as_deref())
    });
    match asked.await {
        Ok(Ok(answer)) => Reply::json(answer),
        Ok(Err(Some(missing))) => not_wired(missing),
        Ok(Err(None)) => failed("the consumption tree could not be read"),
        Err(error) => failed(error),
    }
}
