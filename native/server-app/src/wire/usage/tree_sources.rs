//! Where the consumption tree's sources come from in the server without Bun
//! (`services/consumption-tree-wiring.ts`, `lib/consumption-sources.ts`). Every
//! reading reuses what is already measured: the fleet's table and the cached quota.

use std::collections::{HashMap, HashSet};
use std::process::Command;
use std::sync::{Arc, Mutex, PoisonError};

use indexmap::IndexMap;
use serde_json::Value;
use topics_server_chat::api::SessionConsumptionService;
use topics_server_chat::checks::consumption_tree::{build_consumption_tree, QueuedCard, QueuedCommand, TreeInput};
use topics_server_chat::checks::session_attribution::AttrRoot;
use topics_server_chat::checks::session_consumption_wiring::LiveConsumption;
use topics_server_chat::ports::ConsumptionSources;
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::Connection;
use topics_server_fleet::api::machine::MachineStore;
use topics_server_fleet::machine::cpu::sum_ticks;
use topics_server_fleet::machine::host::cpu_times;
use topics_server_metering::machine::fleet::{proc_cwd, responsible_pid, Fleet};
use topics_server_metering::machine::reaped_cpu::process_started_at;
use topics_server_metering::money::api::SharedProjectQuota;
use topics_server_native_agent::host::redaction::redact_command_line;
use topics_server_prompt::memory_gate::read_available_memory_mb;
use topics_server_prompt::ports::AvailableMemoryDeps;
use topics_server_remote_agents::cloud::node::CLOUD_NODE_HOST;
use topics_server_shared::shared::channel_origin::channel_kind_of_icon;
use topics_server_shared::shared::project_label::project_label;
use topics_server_tasks::api::{ListTasksInput, TaskService};
use topics_server_tasks::pure::board_base::project_id_for_path;

use super::consumption::{OnConnection, Sources};
use super::tree::{ConsumptionTree, Ticks, Tree, TreeRow, TreeTable};
use crate::wire::tasks::Board;
use crate::App;

/// Services come and go rarely: one listing per this long.
const SUPERVISED_TTL_MS: i64 = 30_000;
/// The board's queue and a detached process's folder change rarely.
const SLOW_TTL_MS: i64 = 15_000;

/// What is read once in a while rather than at every look.
#[derive(Default)]
pub struct SlowReadings(Mutex<Slow>);

#[derive(Default)]
struct Slow {
    supervised: Option<(i64, HashSet<i64>)>,
    folders_at: i64,
    folders: HashMap<i64, Option<String>>,
    node_cards: Option<(i64, Vec<Waiting>)>,
}

#[derive(Clone)]
struct Waiting {
    id: String,
    title: String,
    board_id: String,
}

fn table_of(fleet: &Fleet) -> Option<TreeTable> {
    let usage = fleet.usage();
    let table = fleet.last_table()?;
    if usage["supported"] != Value::Bool(true) {
        return None;
    }
    let self_pid = i64::from(std::process::id());
    let roots = fleet.roots(&table.rows, self_pid).into_iter().map(|(id, pid)| AttrRoot { id, pid }).collect();
    let rows = table
        .rows
        .into_iter()
        .map(|r| TreeRow { pid: r.pid, ppid: r.ppid, mem_kb: r.footprint_kb.unwrap_or(r.rss_kb), cpu_seconds: r.cpu_seconds, command: r.command })
        .collect();
    let ticks = cpu_times().and_then(|cpus| sum_ticks(&cpus)).map(|t| Ticks { busy: t.busy, total: t.total });
    Some(TreeTable { at: table.at as i64, rows, ticks, roots, cores: fleet.cpu_cores() })
}

struct Memory;

impl AvailableMemoryDeps for Memory {
    fn platform(&self) -> &str {
        topics_server_agents_around::terminals::pty_bridge_platform::node_platform()
    }
    fn read(&self, path: &str) -> Option<String> {
        std::fs::read_to_string(path).ok()
    }
    fn read_vm_stat(&self) -> Option<String> {
        let out = Command::new("vm_stat").output().ok().filter(|o| o.status.success())?;
        Some(String::from_utf8_lossy(&out.stdout).into_owned())
    }
    fn free_bytes(&self) -> Option<f64> {
        topics_server_fleet::machine::host::memory_bytes().map(|(_, free)| free)
    }
}

fn memory_used_mb() -> Option<f64> {
    let (total, _) = topics_server_fleet::machine::host::memory_bytes()?;
    Some(total / 1024.0 / 1024.0 - read_available_memory_mb(&Memory)?)
}

/// The first column of `launchctl list`, or a whole `systemctl` line.
fn supervised_pids() -> HashSet<i64> {
    let listings: &[&[&str]] = if cfg!(target_os = "macos") {
        &[&["launchctl", "list"]]
    } else if cfg!(target_os = "linux") {
        &[
            &["timeout", "5", "systemctl", "--system", "show", "--property=MainPID", "--value", "*.service"],
            &["timeout", "5", "systemctl", "--user", "show", "--property=MainPID", "--value", "*.service"],
        ]
    } else {
        &[]
    };
    let run = |cmd: &&[&str]| Command::new(cmd[0]).args(&cmd[1..]).stderr(std::process::Stdio::null()).output().ok();
    listings
        .iter()
        .filter_map(run)
        .flat_map(|out| String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.split('\t').next()?.trim().parse::<i64>().ok()).collect::<Vec<_>>())
        .filter(|pid| *pid > 1)
        .collect()
}

/// The project a working directory belongs to: its folder, or one of the
/// worktrees kept for it. The deepest folder wins.
fn project_of_folder(dir: &str, projects: &[(String, String)], worktrees_root: &std::path::Path) -> Option<String> {
    let dir = std::path::Path::new(dir);
    let mut best: Option<(&str, usize)> = None;
    for (path, name) in projects {
        let path = std::path::Path::new(path.trim_end_matches(['/', '\\']));
        let Some(folder) = path.file_name() else { continue };
        for root in [path.to_path_buf(), worktrees_root.join(folder)] {
            let length = root.as_os_str().len();
            if dir.starts_with(&root) && best.is_none_or(|(_, l)| length > l) {
                best = Some((name, length));
            }
        }
    }
    best.map(|(name, _)| name.to_string())
}

/// Cards of the queue waiting for a machine which is not this one.
fn waits_for_a_node(card: &Value, here: Option<&str>) -> bool {
    let kind = card["queueReason"]["kind"].as_str().unwrap_or_default();
    if card["status"] != "todo" || card["parentTaskId"].as_str().is_some_and(|p| !p.is_empty()) {
        return false;
    }
    if kind == "node_waking" || kind == "node_unreachable" {
        return true;
    }
    matches!(kind, "slot") && card["machineId"].as_str().is_some_and(|m| !m.is_empty() && Some(m) != here)
}

fn waiting_of(card: &Value) -> Waiting {
    let text = |key: &str| card[key].as_str().unwrap_or_default().to_string();
    Waiting { id: text("id"), title: text("text"), board_id: text("projectId") }
}

fn queued_cards(db: &Connection, board: &Board, names: &IndexMap<String, String>, slow: &mut Slow, here: Option<&str>) -> Vec<QueuedCard> {
    let tasks = TaskService::new(db, board);
    let names = names.iter().map(|(path, name)| (project_id_for_path(path), name.clone())).collect();
    if slow.node_cards.as_ref().is_none_or(|(at, _)| now_ms() - at > SLOW_TTL_MS) {
        let input = ListTasksInput { scope: "all".into(), status: Some("todo".into()), roots_only: Some(true), ..Default::default() };
        let todo: Vec<Value> = tasks.list(&input).unwrap_or_default().iter().filter_map(|t| serde_json::to_value(t).ok()).collect();
        slow.node_cards = Some((now_ms(), todo.iter().filter(|c| waits_for_a_node(c, here)).map(waiting_of).collect()));
    }
    let memory: Vec<Waiting> = tasks
        .memory_waiter_ids()
        .and_then(|ids| tasks.queue_cards(&ids))
        .unwrap_or_default()
        .iter()
        .filter(|c| c["queueable"] == true)
        .map(waiting_of)
        .collect();
    let nodes = slow.node_cards.iter().flat_map(|(_, cards)| cards).filter(|c| memory.iter().all(|m| m.id != c.id));
    let row = |code: &str, i: usize, c: &Waiting| QueuedCard {
        id: c.id.clone(),
        title: c.title.clone(),
        project: Some(project_label(&c.board_id, &names)),
        board_id: c.board_id.clone(),
        position: i + 1,
        code: code.to_string(),
    };
    memory.iter().enumerate().map(|(i, c)| row("memory", i, c)).chain(nodes.enumerate().map(|(i, c)| row("node", i, c))).collect()
}

/// One tree over the live sources. Blocking: `here` is this machine's id and
/// `cloud` the names of the machines in the cloud, both asked beforehand.
fn compute(app: &Arc<App>, sources: &Sources, here: Option<String>, cloud: &[String]) -> Option<Tree> {
    let tree = app.services.get::<ConsumptionTree>();
    let fleet = app.services.find::<Fleet>()?;
    let board = app.services.find::<Board>()?;
    let service = app.services.get::<SessionConsumptionService>();
    let slow = app.services.get::<SlowReadings>();
    let quota_points: HashMap<String, f64> = app
        .services
        .find::<SharedProjectQuota>()
        .and_then(|quota| quota.shared(now_ms() as f64))
        .and_then(|reading| serde_json::from_value(reading.data["chatPoints24h"].clone()).ok())
        .unwrap_or_default();
    let commands: Vec<QueuedCommand> = crate::wire::capacity::waiting_heavy_commands(app).into_iter().map(|(pid, position)| QueuedCommand { pid, position }).collect();
    tree.read(table_of(&fleet), |measured| {
        let mut slow = slow.0.lock().unwrap_or_else(PoisonError::into_inner);
        if slow.supervised.as_ref().is_none_or(|(at, _)| now_ms() - at > SUPERVISED_TTL_MS) {
            slow.supervised = Some((now_ms(), supervised_pids()));
        }
        if now_ms() - slow.folders_at > SLOW_TTL_MS {
            slow.folders.clear();
            slow.folders_at = now_ms();
        }
        app.ctx
            .db
            .read_blocking(|db| {
                let on_db = OnConnection::new(db, sources, here.clone());
                let reading = service.compute(&LiveConsumption { db, sources: &on_db }, measured.table.clone());
                let names: IndexMap<String, String> = on_db.projects().into_iter().collect();
                let cards = queued_cards(db, &board, &names, &mut slow, here.as_deref());
                Ok((reading, names, cards))
            })
            .map_err(|e| eprintln!("[consumption-tree] the sessions cannot be read: {e}"))
            .map(|(reading, names, cards)| {
                let projects: Vec<(String, String)> = names.into_iter().collect();
                let worktrees = app.ctx.home.join(".topics").join("worktrees");
                let folders = std::cell::RefCell::new(std::mem::take(&mut slow.folders));
                let project_of_pid = |pid: i64| {
                    folders.borrow_mut().entry(pid).or_insert_with(|| proc_cwd(pid).and_then(|cwd| project_of_folder(&cwd, &projects, &worktrees))).clone()
                };
                let supervised = slow.supervised.as_ref().map(|(_, pids)| pids.clone()).unwrap_or_default();
                let built = build_consumption_tree(&TreeInput {
                    reading: &reading,
                    rows: &measured.table.rows,
                    cores: measured.table.cores,
                    reaped: &measured.reaped,
                    reaped_measured: measured.reaped_measured,
                    project_of_pid: &project_of_pid,
                    supervised: &supervised,
                    total_cpu_pct: measured.total_cpu_pct,
                    total_mem_mb: memory_used_mb(),
                    started_at: &process_started_at,
                    responsible_of: &responsible_pid,
                    quota: &quota_points,
                    queued_commands: &commands,
                    queued_cards: &cards,
                    is_cloud: &|machine| cloud.iter().any(|name| name == machine),
                    is_channel: &|icon| channel_kind_of_icon(icon).is_some(),
                    redact: &redact_command_line,
                });
                slow.folders = folders.into_inner();
                built
            })
            .ok()
    })
}

/// The answer's tree, or `Err` with the service nobody installed.
pub(super) async fn read(app: Arc<App>) -> Result<Option<Tree>, String> {
    let sources = Sources::find(&app).map_err(str::to_string)?;
    let machines = app.services.find::<MachineStore>().ok_or("server-fleet::MachineStore")?;
    let here = machines.upsert_local().await.ok().and_then(|m| m.id.as_str().map(str::to_string));
    let cloud: Vec<String> = machines
        .list()
        .await
        .unwrap_or_default()
        .iter()
        .filter(|m| m.hostname.as_str() == Some(CLOUD_NODE_HOST))
        .filter_map(|m| m.name.as_str().map(str::to_string))
        .collect();
    tokio::task::spawn_blocking(move || compute(&app, &sources, here, &cloud)).await.map_err(|e| e.to_string())
}
