//! The ports of the machine, nodes and primary areas, with the real services of
//! the other crates where they exist.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{self, OptionalExtension};
use topics_server_core::{js, Db};
use topics_server_fleet::api::machine::{capabilities_from_wire, requires_from_wire, Machine, MachineStore, SecurityCheck};
use topics_server_fleet::machine::store::Reported;
use topics_server_fleet::api::nodes::RustPlaces;
use topics_server_fleet::nodes::transport::{FetchRequest, HttpTransport, Transport};
use topics_server_fleet::ports::machine::{AlertBoard, AlertCard, CpuGate, Fut, HostGauges, MachineSettings, MemoryPressure, NodeAccess, Versions};
use topics_server_fleet::ports::nodes::{DiskHost, MachineRow, NodeRegistry, NodeWiring, Volume};
use topics_server_fleet::ports::primary::{Host, InstanceEntry, InstanceFiles, Secrets};
use topics_server_fleet::primary::boot_hold::BootHold;
use topics_server_fleet::primary::replaced::{node_for_url, retire_on_stale_answer, ReplacedDeps};
use topics_server_fleet::primary::role::PrimaryRole;
use topics_server_fleet::primary::write_freeze::WriteFreeze;
use topics_server_fleet::primary::{instance_files, store as lease_store};
use topics_server_fleet::{machine, wiring};
use topics_server_system_around::security::services::Secrets as SecretService;
use topics_server_system_around::security::small::strip_ctrl;
use topics_server_tasks::side::misc::dedupe;
use topics_server_tasks::TaskError;

use topics_server_worktrees::api::{cargo_target_dir, CargoRoots};

use crate::wire::restart::Restarter;
use crate::wire::tasks::Board;
use crate::App;

/// `isCloudBaseUrl` of `providers/claude-cloud/node.ts`.
pub fn is_cloud_base_url(base_url: &str) -> bool {
    base_url.starts_with("claude-cloud://")
}

/// Says each missing piece once, not at every round.
pub fn not_wired(what: &str) {
    static SAID: Mutex<Option<HashSet<String>>> = Mutex::new(None);
    let fresh = SAID.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert_default().insert(what.to_string());
    if fresh {
        eprintln!("[fleet] not wired: {what}");
    }
}

/// `TOPICS_QUIET`: a copy that acts on nothing outside itself.
pub fn quiet_mode() -> bool {
    matches!(std::env::var("TOPICS_QUIET").unwrap_or_default().trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
}

/// One column of the `app_settings` row; `None` when it is not set.
pub fn setting(db: &Db, column: &'static str) -> Option<String> {
    db.read_blocking(move |c| c.query_row(&format!("SELECT CAST({column} AS TEXT) FROM app_settings WHERE id = 1"), [], |r| r.get::<_, Option<String>>(0)).optional())
        .ok()
        .flatten()
        .flatten()
        .filter(|v| !v.is_empty())
}

/// The token this server was given by a node.
pub fn node_token(state_dir: &Path, machine_id: &str) -> Option<String> {
    topics_server_metering::machine::node_token::read_node_token(&state_dir.to_string_lossy(), machine_id).ok().flatten()
}

fn paired(db: &Db, state_dir: &Path) -> Vec<(String, String, String)> {
    let rows: Vec<(String, String, Option<String>)> = db
        .read_blocking(|c| {
            c.prepare("SELECT id, name, base_url FROM machines")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect()
        })
        .unwrap_or_default();
    rows.into_iter()
        .filter_map(|(id, name, url)| {
            let url = url.filter(|u| !u.is_empty() && !is_cloud_base_url(u))?;
            node_token(state_dir, &id)?;
            Some((id, name, url))
        })
        .collect()
}

/// The paired node a URL belongs to: `(id, name)`.
pub fn node_of_url(db: &Db, state_dir: &Path, url: &str) -> Option<(String, String)> {
    let nodes = paired(db, state_dir);
    node_for_url(&nodes, |n| n.2.as_str(), url).map(|n| (n.0.clone(), n.1.clone()))
}

/// Every paired node with a token, without this machine.
pub fn paired_nodes(db: &Db, state_dir: &Path, local_id: &str) -> Vec<(String, String)> {
    paired(db, state_dir).into_iter().filter(|n| n.0 != local_id).map(|n| (n.0, n.1)).collect()
}

/// The primary role, the boot wait and the fence behind the node client.
#[derive(Clone)]
pub struct NodeLink {
    pub role: Arc<PrimaryRole>,
    pub hold: Arc<BootHold>,
    pub replaced: Arc<ReplacedDeps>,
}

impl NodeWiring for NodeLink {
    fn now_ms(&self) -> i64 {
        js::now_ms()
    }

    fn outgoing_headers(&self) -> Vec<(String, String)> {
        wiring::outgoing_headers(&self.role)
    }

    fn pairing_headers(&self) -> Vec<(String, String)> {
        wiring::pairing_headers(&self.role)
    }

    fn report_stale_answer(&self, url: &str, body: &Value) {
        retire_on_stale_answer(&self.replaced, url, body);
    }

    fn note_node_answer(&self, url: &str, headers: &[(String, String)]) {
        let headers: HashMap<String, String> = headers.iter().cloned().collect();
        self.hold.note_node_answer(url, &headers);
    }

    fn coding_providers(&self) -> Vec<String> {
        ["topics", "claude-code", "jcode"].map(str::to_string).to_vec()
    }

    fn capabilities_from_wire(&self, raw: &Value) -> Value {
        capabilities_from_wire(raw).and_then(|c| serde_json::to_value(c).ok()).unwrap_or(Value::Null)
    }

    fn requires_from_wire(&self, raw: &Value) -> Option<Vec<String>> {
        requires_from_wire(raw)
    }

    fn strip_ctrl(&self, raw: &Value) -> Option<String> {
        strip_ctrl(raw)
    }
}

/// Runs a future of the store from a synchronous port. The server's runtime has
/// more than one worker.
fn settle<T>(future: impl std::future::Future<Output = T>) -> T {
    tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(future))
}

fn text(value: &Value) -> Option<String> {
    value.as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

fn row(m: Machine) -> MachineRow {
    MachineRow { id: m.id.as_str().unwrap_or_default().to_string(), name: m.name.as_str().unwrap_or_default().to_string(), base_url: text(&m.base_url), hostname: text(&m.hostname) }
}

/// The machine store as the heartbeat probe sees it.
pub struct Registry {
    pub store: MachineStore,
    pub state_dir: PathBuf,
    pub events: topics_server_core::Events,
}

impl NodeRegistry for Registry {
    fn list(&self) -> Result<Vec<MachineRow>, String> {
        settle(self.store.list()).map(|l| l.into_iter().map(row).collect()).map_err(|e| e.to_string())
    }

    fn token_of(&self, machine_id: &str) -> Option<String> {
        node_token(&self.state_dir, machine_id)
    }

    fn is_cloud(&self, base_url: &str) -> bool {
        is_cloud_base_url(base_url)
    }

    fn touch(&self, machine_id: &str) -> Result<Option<MachineRow>, String> {
        settle(self.store.touch_node(machine_id)).map(|m| m.map(row)).map_err(|e| e.to_string())
    }

    fn record_reported(&self, machine_id: &str, input: Value) -> Result<Option<MachineRow>, String> {
        // An absent key leaves the stored reading alone, `null` clears it.
        let amount = |k: &str| input.get(k).map(Value::as_f64);
        let list = |k: &str| input.get(k).and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok());
        let reported = Reported {
            version: input["version"].as_str().map(str::to_string),
            models: list("models"),
            runtimes: list("runtimes"),
            free_memory_mb: amount("freeMemoryMb"),
            free_disk_gb: amount("freeDiskGb"),
            cpu_busy_percent: amount("cpuBusyPercent"),
            resource_report: input["resourceReport"].as_bool(),
            capabilities: serde_json::from_value(input["capabilities"].clone()).ok(),
        };
        settle(self.store.record_reported(machine_id, reported)).map(|m| m.map(row)).map_err(|e| e.to_string())
    }

    fn rename_host(&self, machine_id: &str, hostname: &str) -> Result<Option<MachineRow>, String> {
        settle(self.store.set_node_hostname(machine_id, hostname)).map(|m| m.map(row)).map_err(|e| e.to_string())
    }

    fn record_worktree_report(&self, machine_id: &str, report: Value) -> Result<(), String> {
        let supported = report["supported"].as_bool().unwrap_or(false);
        settle(self.store.record_worktree_report(machine_id, supported, report["summary"].clone())).map_err(|e| e.to_string())
    }

    fn refreshed(&self, machine: &MachineRow) -> Result<(), String> {
        let found = settle(self.store.get(&machine.id)).map_err(|e| e.to_string())?;
        if let Some(found) = found {
            self.events.publish(json!({ "type": "machine:upserted", "machine": found, "payload_version": 1 }));
        }
        Ok(())
    }

    fn log(&self, message: &str) {
        eprintln!("[Heartbeat] {message}");
    }
}

/// The paired nodes, for the health round.
pub struct Nodes {
    pub transport: HttpTransport,
    pub state_dir: PathBuf,
}

impl NodeAccess for Nodes {
    fn is_cloud_base_url(&self, base_url: &str) -> bool {
        is_cloud_base_url(base_url)
    }

    fn get_json<'a>(&'a self, machine_id: &'a str, base_url: &'a str, path: &'a str, timeout: Duration) -> Fut<'a, Option<(u16, Value)>> {
        Box::pin(async move {
            let token = node_token(&self.state_dir, machine_id)?;
            let headers = vec![("Accept".into(), "application/json".into()), ("Cookie".into(), format!("topics_device={token}"))];
            let request = FetchRequest { method: "GET", url: format!("{base_url}{path}"), headers, body: None, timeout };
            let answer = self.transport.fetch(request).await.ok()?;
            let body = answer.body.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
            Some((answer.status, body))
        })
    }
}

/// The roots the worktrees of this server are born in (`worktree-root.ts`).
pub fn worktree_root(db: &Db) -> PathBuf {
    let env = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    env("TOPICS_WORKTREES_DIR")
        .or_else(|| setting(db, "worktree_root").filter(|s| !s.trim().is_empty()).map(PathBuf::from))
        .unwrap_or_else(|| topics_server_core::dirs::topics_home().join("worktrees"))
}

/// CPU, memory and worktree disk of this machine.
pub struct Gauges(pub Db);

impl HostGauges for Gauges {
    fn machine_shares(&self) -> (Option<f64>, Option<f64>) {
        // The memory share of the dispatch gate (macOS `vm_stat`) belongs to
        // capacity: without it the metrics read what the system says.
        (machine::cpu::machine_cpu_pct(None), None)
    }

    fn worktree_disk_pct(&self) -> Option<f64> {
        machine::host::volume(&worktree_root(&self.0)).and_then(|v| v.1)
    }
}

/// Where Rust may have been built for the projects Topics knows: their
/// checkouts, and the folder their agents share (`disk-space-rust-checkouts.ts`).
pub fn rust_places(db: Db, package_dir: PathBuf) -> RustPlaces {
    let known = db.clone();
    RustPlaces {
        checkouts: Arc::new(move || {
            let paths = column(&known, "SELECT path AS value FROM projects UNION SELECT abs_path AS value FROM worktrees");
            paths.into_iter().map(PathBuf::from).collect()
        }),
        shared: Arc::new(move || {
            let root = worktree_root(&db);
            let roots = CargoRoots { shared: true, root: root.clone(), default_root: root };
            column(&db, "SELECT slug AS value FROM projects").iter().filter_map(|slug| cargo_target_dir(&roots, slug)).collect()
        }),
        package_dir,
    }
}

/// The non-empty texts of the one column `value`.
fn column(db: &Db, sql: &str) -> Vec<String> {
    let read = db.read_blocking(|db| {
        let mut statement = db.prepare(sql)?;
        let rows = statement.query_map([], |row| row.get::<_, Option<String>>(0))?;
        rows.collect::<Result<Vec<_>, _>>()
    });
    read.inspect_err(|error| eprintln!("[disk-space] projects not read: {error}")).unwrap_or_default().into_iter().flatten().filter(|v| !v.is_empty()).collect()
}

pub struct Disk {
    pub db: Db,
    pub app_data_dir: PathBuf,
    pub role: Arc<PrimaryRole>,
}

impl DiskHost for Disk {
    fn volume(&self, home: &Path) -> Option<Volume> {
        machine::host::volume(home).map(|(free_gb, pct)| Volume { free_gb, pct })
    }

    fn low_below_gb(&self) -> f64 {
        // `resolveWorktreeDiskFloorGb`: the range and default of `worktree-settings.ts`.
        setting(&self.db, "worktree_disk_floor_gb").and_then(|v| v.parse::<f64>().ok()).filter(|v| v.is_finite()).map_or(12.0, |v| v.clamp(1.0, 500.0))
    }

    fn is_primary(&self) -> Option<bool> {
        Some(self.role.is_primary())
    }

    fn temp_folders(&self) -> Vec<PathBuf> {
        let tmp = std::env::temp_dir().to_string_lossy().into_owned();
        topics_server_system_around::housekeeping::temp_hygiene::folders(&self.app_data_dir, &tmp)
    }

    async fn read_use(&self) -> Option<topics_server_fleet::api::nodes::MachineUse> {
        topics_server_fleet::api::nodes::read_machine_use(&wiring::Processes).await
    }

    fn now_ms(&self) -> i64 {
        js::now_ms()
    }
}

/// `resolveAlertProject`: the board of the project `named` by its own id or by its board's.
fn alert_board(projects: &[(String, Option<String>)], named: &str) -> Option<String> {
    let board = |path: &Option<String>| path.as_deref().filter(|p| !p.is_empty()).map(topics_server_usage::projects::project_id_for_path);
    let (id, path) = projects.iter().find(|(id, _)| id == named).or_else(|| projects.iter().find(|(_, path)| board(path).as_deref() == Some(named)))?;
    Some(board(path).unwrap_or_else(|| id.clone()))
}

pub struct Settings(pub Db);

impl MachineSettings for Settings {
    fn machine_health(&self) -> Option<String> {
        setting(&self.0, "machine_health_json")
    }

    fn security_alerts_project_id(&self) -> Option<String> {
        let named = setting(&self.0, "security_alerts_project_id").filter(|r| !r.is_empty())?;
        // The setting may hold the project's own id: cards filed under it sit on a board with no folder.
        let projects: Vec<(String, Option<String>)> = self
            .0
            .read_blocking(|db| db.prepare("SELECT id, path FROM projects")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect())
            .unwrap_or_default();
        Some(alert_board(&projects, &named).unwrap_or(named))
    }
}

pub struct VersionOrder;

impl Versions for VersionOrder {
    fn compare(&self, a: &[u64], b: &[u64]) -> std::cmp::Ordering {
        let at = |v: &[u64], i: usize| v.get(i).copied().unwrap_or(0);
        (0..a.len().max(b.len())).map(|i| at(a, i).cmp(&at(b, i))).find(|o| o.is_ne()).unwrap_or(std::cmp::Ordering::Equal)
    }
}

pub struct Pressure;

impl MemoryPressure for Pressure {
    fn history_path(&self, app_data_dir: &str) -> String {
        Path::new(app_data_dir).join("machine-health").join("memory-history.jsonl").to_string_lossy().into_owned()
    }

    fn check(&self, text: Option<&str>, now_s: i64) -> SecurityCheck {
        use topics_server_prompt::memory_gate::{parse_memory_history, pressure_check};
        let samples = parse_memory_history(text.unwrap_or(""));
        serde_json::from_value(pressure_check(&samples, now_s)).unwrap_or_else(|error| SecurityCheck {
            key: "pressure".into(),
            status: topics_server_fleet::api::machine::CheckStatus::Unknown,
            detail: error.to_string(),
            msgs: None,
        })
    }
}

pub struct Cpu;

impl CpuGate for Cpu {
    fn closed(&self, busy_percent: f64, was_closed: bool) -> bool {
        topics_server_capacity::overflow::machines::cpu_gate_closed(busy_percent, was_closed)
    }
}

/// The security alert cards, on the board of the tasks area (`machine-security-alerts.ts`).
pub struct Alerts(pub Weak<App>);

const ALERT_CREATOR: &str = "cron:machine-security";

impl Alerts {
    fn board(&self) -> Result<Arc<Board>, String> {
        self.0.upgrade().and_then(|app| app.services.find::<Board>()).ok_or_else(|| "not wired: tasks::Board".into())
    }
}

/// Runs `step` on a blocking thread, as [`Board::write`] asks.
async fn on_board<T: Send + 'static>(board: Arc<Board>, step: impl FnOnce(&Arc<Board>) -> Result<T, TaskError> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(move || step(&board)).await.map_err(|e| e.to_string())?.map_err(|e| format!("{}: {}", e.code, e.message))
}

fn input<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|e| e.to_string())
}

fn publish_card(board: &Board, project_id: &str, task: impl serde::Serialize) {
    board.app.ctx.events.publish(json!({ "type": "task:updated", "projectId": project_id, "task": task }));
}

impl AlertBoard for Alerts {
    fn open_alert_cards<'a>(&'a self, project_id: &'a str, prefix: &'a str) -> Fut<'a, Result<Vec<(String, String)>, String>> {
        Box::pin(async move {
            let (project, like) = (project_id.to_string(), format!("{prefix}%"));
            self.board()?
                .app
                .ctx
                .db
                .read(move |c| {
                    c.prepare("SELECT id, claude_task_id FROM tasks WHERE project_id = ? AND claude_task_id LIKE ? AND archived = 0 AND status != 'done'")?
                        .query_map([project, like], |r| Ok((r.get(0)?, r.get(1)?)))?
                        .collect()
                })
                .await
                .map_err(|e| e.to_string())
        })
    }

    fn open_card(&self, card: AlertCard) -> Fut<'_, Result<(), String>> {
        Box::pin(async move {
            // A recurrence of the same cause is a comment on the card that is still open.
            let request = dedupe::AutomationCardRequest {
                project_id: card.project_id.clone(),
                text: card.title.clone(),
                description: Some(card.detail.clone()),
                created_by: ALERT_CREATOR.into(),
                fingerprint: Some(card.fingerprint.clone()),
                ..Default::default()
            };
            // The hub measured this machine, so the card stays on the hub.
            let new: topics_server_tasks::api::CreateTaskInput = input(json!({
                "projectId": card.project_id, "text": card.title, "status": "todo", "createdBy": ALERT_CREATOR,
                "fingerprint": card.fingerprint, "idempotencyKey": card.idempotency_key, "description": card.description,
                "bar": card.bar, "stayLocal": true, "stayLocalReason": card.stay_local_reason,
            }))?;
            let board = self.board()?;
            let made = on_board(board.clone(), move |b| {
                b.write(move |svc| {
                    let verdict = dedupe::gate_automation_card(svc, &request, js::now_ms(), &dedupe::GateEnv::from_env())?;
                    if matches!(verdict, dedupe::AutomationVerdict::Merged { .. }) {
                        return Ok(None);
                    }
                    svc.create(&new).map(Some)
                })
            })
            .await?;
            if let Some(task) = made {
                publish_card(&board, &card.project_id, task);
            }
            Ok(())
        })
    }

    fn close_card<'a>(&'a self, project_id: &'a str, task_id: &'a str, comment: &'a str) -> Fut<'a, Result<(), String>> {
        Box::pin(async move {
            let note: topics_server_tasks::api::AddCommentArgs =
                input(json!({ "taskId": task_id, "author": "system", "kind": "service", "content": comment, "projectId": project_id }))?;
            // Signed as an agent: a close by a person is a decision, this one is the check going green.
            let done: topics_server_tasks::api::UpdateArgs =
                input(json!({ "taskId": task_id, "actor": "human", "by": "agent:security-alerts", "projectId": project_id, "patch": { "status": "done" } }))?;
            let board = self.board()?;
            let task = on_board(board.clone(), move |b| {
                b.write(move |svc| {
                    svc.add_comment(&note)?;
                    svc.update(&done)
                })
            })
            .await?;
            publish_card(&board, project_id, task);
            Ok(())
        })
    }
}

/// What the primary area asks of the rest of the server.
pub struct Server {
    app: Weak<App>,
    freeze: WriteFreeze,
    /// Set once the boot has built the area: before that a fence only refuses, the boot still writes.
    database: OnceLock<PathBuf>,
}

impl Server {
    pub fn new(app: Weak<App>) -> Self {
        Self { app, freeze: WriteFreeze::default(), database: OnceLock::new() }
    }

    pub fn arm(&self, database: PathBuf) {
        let _ = self.database.set(database);
    }

    pub fn database_frozen(&self) -> bool {
        self.freeze.is_held()
    }
}

impl Host for Server {
    fn set_database_read_only(&self, on: bool) {
        if !on {
            self.freeze.release();
        } else if let Some(database) = self.database.get() {
            if let Err(error) = self.freeze.hold(database) {
                eprintln!("[primary] {error}");
            }
        }
    }

    /// The boot opens the retired file itself (`wire/db.rs`, `solo::open_database`), from the same marker.
    fn select_retired_database_file(&self, _on: bool) {}

    /// `restartThisServerSoon`: the answer in flight leaves first.
    fn restart_server(&self) {
        match self.app.upgrade().and_then(|app| app.services.find::<Restarter>()) {
            Some(restarter) => restarter.soon(),
            None => not_wired("server-rs::Restarter (restart this server by hand)"),
        }
    }

    fn primary_acquired(&self) {
        // The chat of this server queues no wake on the gate: the early sweep is all there is to start.
        topics_server_chat::api::nudge_resume_soon();
    }

    fn quiet_mode(&self) -> bool {
        quiet_mode()
    }
}

pub struct InstanceList;

impl InstanceFiles for InstanceList {
    fn entries(&self) -> Vec<InstanceEntry> {
        instance_files::entries()
    }

    fn id_segment(&self) -> String {
        instance_files::ID_SEGMENT.into()
    }

    fn find_cli_transcript(&self, session_id: &str, projects_dir: &Path) -> Option<PathBuf> {
        topics_server_agents_around::agents::subagent_migration::find_cli_transcript(session_id, projects_dir)
    }

    fn decode_column(&self, blob: &[u8]) -> Option<String> {
        topics_server_db::decode_col(&rusqlite::types::Value::Blob(blob.to_vec())).ok().flatten()
    }
}

/// The secret store of the system area, read by name. Looked up at each read:
/// that area installs after this one, and without it the lease is never held.
pub struct SecretFiles(pub Weak<App>);

impl Secrets for SecretFiles {
    fn read(&self, name: &str) -> Option<String> {
        let Some(store) = self.0.upgrade().and_then(|app| app.services.find::<SecretService>()) else {
            not_wired("system-around::Secrets (the primary lease cannot read its credentials)");
            return None;
        };
        store.open().read(name).unwrap_or_else(|error| {
            eprintln!("[primary] the lease credentials could not be read: {}", error.0);
            None
        })
    }
}

/// The lease settings of the environment, when any is present.
pub fn lease_settings() -> lease_store::Env {
    lease_store::process_env()
}

#[cfg(test)]
mod alert_board_tests {
    use super::alert_board;

    #[test]
    fn the_setting_may_name_the_project_or_its_board() {
        let projects = [("uuid-1".to_string(), Some("/work/topics-app".to_string())), ("uuid-2".to_string(), None)];
        let board = topics_server_usage::projects::project_id_for_path("/work/topics-app");
        assert_eq!(alert_board(&projects, "uuid-1"), Some(board.clone()));
        assert_eq!(alert_board(&projects, &board), Some(board.clone()));
        assert_eq!(alert_board(&projects, "uuid-2"), Some("uuid-2".into()));
        assert_eq!(alert_board(&projects, "topics-app-unknown"), None);
    }
}

#[cfg(test)]
mod rust_places_tests {
    use super::*;

    /// `rustCheckouts`: the checkouts of projects and worktrees, and one shared
    /// build folder per project.
    #[test]
    fn the_checkouts_and_shared_folders_come_from_the_database() {
        let file = std::env::temp_dir().join(format!("rust-places-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&file);
        let writer = rusqlite::Connection::open(&file).unwrap();
        writer
            .execute_batch(
                "CREATE TABLE app_settings (id INTEGER, worktree_root TEXT);
                 CREATE TABLE projects (path TEXT, slug TEXT);
                 CREATE TABLE worktrees (abs_path TEXT);
                 INSERT INTO app_settings VALUES (1, '/roots');
                 INSERT INTO projects VALUES ('/code/app', 'my app'), ('/code/app', NULL), (NULL, NULL);
                 INSERT INTO worktrees VALUES ('/roots/app/wt');",
            )
            .unwrap();
        let places = rust_places(Db::new(Some(file.clone()), []), PathBuf::from("/data/empty-cargo-package"));
        let mut checkouts = (places.checkouts)();
        checkouts.sort();
        assert_eq!(checkouts, [PathBuf::from("/code/app"), PathBuf::from("/roots/app/wt")]);
        assert_eq!((places.shared)(), [worktree_root(&Db::new(Some(file.clone()), [])).join("_cache/cargo/my-app")]);
        let _ = std::fs::remove_file(file);
    }
}
