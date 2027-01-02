//! What the self-check asks of the rest of the server: the ports of
//! `server-chat/src/ports/checks.rs`, on this process's board, dispatcher,
//! providers and machine readings. Every call blocks.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tokio::runtime::Handle;
use topics_server_capacity::api::{reservation_for_runtime, DISPATCH_MEM_FLOOR_GB, DISPATCH_MEM_FLOOR_NATIVE_GB};
use topics_server_capacity::ports::ResourceBlockSource;
use topics_server_chat::api::topics_check::{CureReport, Sample};
use topics_server_chat::api::topics_check_cures::{memory_silence_reason, open_daily, open_perf, resource_floor_active, FloorReading, MemoryReading, Opened, PerfCard};
use topics_server_chat::api::topics_check::InvestigationSettings;
use topics_server_chat::api::topics_check_daily::DailyCards;
use topics_server_chat::ports::{BoardBatch, BoardConstants, CheckHost, CureHost, DailyHost, ProofRun, ProofRunner, QueueReason};
use topics_server_core::rusqlite::{self, params, Connection};
use topics_server_core::dirs;
use topics_server_dispatcher::api::Dispatch;
use topics_server_dispatcher::engine::Handle as Dispatcher;
use topics_server_fleet::nodes::mem_signal::MemSignal;
use topics_server_fleet::nodes::silent_nodes::{paused_board_notes, run_silent_node_cure, SampledMachine};
use topics_server_fleet::nodes::stay_local::run_stay_local_sweep;
use topics_server_fleet::ports::nodes::{PinWriter, SilentNodeWriter};
use topics_server_fleet::api::processes::SpawnOptions;
use topics_server_fleet::processes::spawn::run_bounded;
use topics_server_providers::api::{ChatMessage, ChatRole, CompletionOptions};
use topics_server_shared::services::app_settings::{get_app_settings, resolve_owner_names};
use topics_server_tasks::ports::QueryPorts;
use topics_server_tasks::pure::board_base;
use topics_server_tasks::side::misc::dedupe;
use topics_server_tasks::{Task, TaskError, TaskService};

use super::Setup;
use crate::wire::capacity::ResourceBlock;
use crate::wire::tasks::Board;
use crate::App;

const PING_TIMEOUT: Duration = Duration::from_secs(10);
const GITHUB_TIMEOUT: Duration = Duration::from_secs(20);
/// `NODE_UNREACHABLE_ERROR` and `WAITING_MEMORY_REASON` (`shared/board.ts`).
const NODE_UNREACHABLE_ERROR: &str = "node_unreachable";
const WAITING_MEMORY_REASON: &str = "waiting-memory";

pub(super) struct Host {
    app: Arc<App>,
    setup: Setup,
    runtime: Handle,
}

/// The host with the round's own connection: the cures and the daily cards.
pub(super) struct WithDb<'a> {
    host: &'a Host,
    db: &'a Connection,
}

fn sqlite_error(error: impl std::fmt::Display) -> rusqlite::Error {
    rusqlite::Error::ToSqlConversionFailure(error.to_string().into())
}

fn args<T: DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|e| e.to_string())
}

fn json_of<T: serde::Serialize>(value: &T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

impl Host {
    pub(super) fn new(app: Arc<App>, setup: Setup, runtime: Handle) -> Self {
        Self { app, setup, runtime }
    }

    pub(super) fn with_db<'a>(&'a self, db: &'a Connection) -> WithDb<'a> {
        WithDb { host: self, db }
    }

    fn board_service(&self) -> Result<Arc<Board>, String> {
        self.app.services.find::<Board>().ok_or_else(|| "not wired: the board".into())
    }

    fn write<T: Send + 'static>(&self, f: impl FnOnce(&TaskService) -> topics_server_tasks::Result<T> + Send + 'static) -> Result<T, String> {
        self.board_service()?.write(f).map_err(|e: TaskError| e.to_string())
    }

    fn task(&self, id: &str) -> Option<Task> {
        let id = id.to_string();
        match self.board_service().ok()?.read(|s| s.get(&id, None)) {
            Ok(found) => found.map(|detail| detail.task),
            Err(error) => {
                eprintln!("[topics-check] card {id}: {error}");
                None
            }
        }
    }

    /// The dispatcher's publisher, so the views get the card it would send.
    fn emit(&self, task_id: &str) {
        let Some(task) = self.task(task_id) else { return };
        match self.app.services.find::<Dispatcher>() {
            Some(dispatcher) => {
                if let Ok(card) = json_of(&task) {
                    dispatcher.emit_task(&card);
                }
            }
            None => self.app.ctx.events.publish(json!({ "type": "task:updated", "projectId": task.project_id, "task": task })),
        }
    }

    pub(super) fn stay_local_sweep(&self, db: &Connection) -> rusqlite::Result<()> {
        run_stay_local_sweep(db, &Writer { host: self, db }).map(drop)
    }

    fn resources(&self) -> Option<Arc<ResourceBlock>> {
        self.app.services.find::<ResourceBlock>()
    }

    /// `availableMemGB()`: the sampler's last reading, else the kernel's on Linux.
    fn available_mem_gb(&self) -> Option<f64> {
        use topics_server_prompt::memory_gate::{read_linux_available_mb, read_text_sync};
        let sampled = self.app.services.find::<MemSignal>().and_then(|s| s.latest_avail_gb());
        sampled.or_else(|| read_linux_available_mb(&read_text_sync).map(|mb| mb / 1024.0))
    }

    fn http_get(&self, url: &str, timeout: Duration, github: bool) -> Result<(u16, String), String> {
        let url = url.to_string();
        self.runtime.block_on(async move {
            // GitHub refuses a request with no agent; the name says nothing about this install.
            let client = crate::outbound_client::client_builder().timeout(timeout).user_agent("topics-server").build().map_err(|e| e.to_string())?;
            let mut request = client.get(url);
            if github {
                request = request.header("accept", "application/vnd.github+json");
            }
            let response = request.send().await.map_err(|e| e.to_string())?;
            let status = response.status().as_u16();
            Ok((status, response.text().await.map_err(|e| e.to_string())?))
        })
    }

    fn constants(&self) -> BoardConstants {
        BoardConstants {
            node_unreachable_error: NODE_UNREACHABLE_ERROR.into(),
            waiting_memory_reason: WAITING_MEMORY_REASON.into(),
            plan_spent_note: topics_server_dispatcher::support::PLAN_SPENT_NOTE.into(),
            empty_run_pin_ms: topics_server_dispatcher::remote_node_empty::EMPTY_RUN_PIN_MS,
        }
    }
}

impl ProofRunner for Host {
    fn run_bounded(&self, argv: &[String], timeout_ms: i64) -> ProofRun {
        let options = SpawnOptions { timeout: Duration::from_millis(timeout_ms.max(0) as u64), ..Default::default() };
        let done = self.runtime.block_on(run_bounded(argv, options));
        ProofRun { code: done.exit_code.map_or(-1, i64::from), timed_out: done.timed_out, missing: done.spawn_failed }
    }
}

impl CheckHost for Host {
    fn board(&self) -> BoardConstants {
        self.constants()
    }
    fn status_event_enters(&self, content: &str, status: &str) -> bool {
        board_base::status_event_enters(content, status)
    }
    fn owner_names(&self) -> Vec<String> {
        self.app.ctx.db.read_blocking(|db| Ok(resolve_owner_names(&get_app_settings(db)))).unwrap_or_default()
    }
    fn wait_on_person(&self, row: &Value, owner_names: &[String]) -> Option<String> {
        // The five fields Bun passes: the rest of the row must not decide.
        let input = json!({ "status": row["status"], "stage": row["stage"], "description": row["description"], "human_ask": row["human_ask"], "human_ask_class": row["human_ask_class"] });
        let wait = self.board_service().ok()?.wait_on_person(&input, &json!([]), owner_names)?;
        wait["reason"].as_str().map(str::to_string)
    }
    fn agent_is_working(&self, dispatch_state: Option<&str>) -> bool {
        board_base::is_agent_working(dispatch_state)
    }
    fn asks_only_approval(&self, text: &str) -> bool {
        crate::wire::tasks::asks_only_approval(text)
    }
    fn agent_asks_in_thread(&self, comments: &[Value]) -> bool {
        self.board_service().is_ok_and(|b| b.agent_ask_in_thread(&Value::Array(comments.to_vec())).is_some())
    }
    fn queue_reasons(&self, _db: &Connection, rows: &[Value], now_iso: &str) -> Result<BoardBatch, String> {
        let ids: Vec<String> = rows.iter().filter_map(|r| r["id"].as_str().map(str::to_string)).collect();
        let read = self.board_service()?.read(|s| s.queue_reasons(&ids, now_iso)).map_err(|e| e.to_string())?;
        let word = |v: &Value, key: &str| v[key].as_str().unwrap_or_default().to_string();
        Ok(BoardBatch {
            reasons: read.reasons.iter().map(|(id, r)| (id.clone(), QueueReason { kind: word(r, "kind"), tone: word(r, "tone") })).collect(),
            parent_status: read.parent_status.into_iter().collect(),
        })
    }
    fn local_hostname(&self) -> String {
        crate::wire::review::hostname().unwrap_or_default()
    }
    fn paused_board_notes(&self, db: &Connection, at: i64) -> Vec<String> {
        paused_board_notes(db, at).unwrap_or_default()
    }
    /// One bounded GET; any answer is a ping received.
    fn ping(&self, url: &str) -> Result<(), String> {
        self.http_get(url, PING_TIMEOUT, false).map(drop)
    }
}

impl CureHost for WithDb<'_> {
    fn now(&self) -> i64 {
        (self.host.setup.clock)()
    }
    fn board(&self) -> BoardConstants {
        self.host.constants()
    }
    fn status_event_enters(&self, content: &str, status: &str) -> bool {
        board_base::status_event_enters(content, status)
    }
    fn is_agent_working(&self, dispatch_state: Option<&str>) -> bool {
        board_base::is_agent_working(dispatch_state)
    }
    fn parked_stopped(&self) -> String {
        board_base::PARKED_STOPPED.into()
    }
    fn get(&self, task_id: &str) -> Option<Value> {
        self.host.task(task_id).and_then(|task| json_of(&task).ok())
    }
    fn update(&self, input: Value) -> Result<Value, String> {
        let input = args(input)?;
        json_of(&self.host.write(move |s| s.update(&input))?)
    }
    fn release(&self, input: Value) -> Result<Value, String> {
        json_of(&self.host.write(move |s| s.release(&input))?)
    }
    fn create(&self, input: Value) -> Result<Value, String> {
        let input = args(input)?;
        json_of(&self.host.write(move |s| s.create(&input))?)
    }
    fn add_comment(&self, input: Value) -> Result<(), String> {
        let input = args(input)?;
        self.host.write(move |s| s.add_comment(&input).map(drop))
    }
    fn close_node_run(&self, task_id: &str) -> Result<(), String> {
        let id = task_id.to_string();
        self.host.write(move |s| s.close_node_run(&id))
    }
    fn gate_automation_card(&self, input: Value) -> Result<Option<Value>, String> {
        let word = |key: &str| input[key].as_str().map(str::to_string);
        let request = dedupe::AutomationCardRequest {
            project_id: word("projectId").unwrap_or_default(),
            text: word("text").unwrap_or_default(),
            description: word("description"),
            idempotency_key: word("idempotencyKey"),
            created_by: word("createdBy").unwrap_or_default(),
            fingerprint: word("fingerprint"),
            allow_duplicate: input["allowDuplicate"] == true,
            ..Default::default()
        };
        let now = self.now();
        let verdict = self.host.write(move |s| dedupe::gate_automation_card(s, &request, now, &dedupe::GateEnv::from_env()))?;
        match verdict {
            dedupe::AutomationVerdict::Merged { task } => json_of(&*task).map(Some),
            _ => Ok(None),
        }
    }
    fn reassign(&self, task: &Value) -> bool {
        let (Some(dispatcher), Some(card)) = (self.host.app.services.find::<Dispatcher>(), task["id"].as_str().and_then(|id| self.host.task(id))) else {
            return false;
        };
        let project = card.project_id.clone();
        let settings = self.host.board_service().and_then(|b| b.read(|s| s.get_board_settings(&project)).map_err(|e| e.to_string()));
        let model = settings.ok().and_then(|s| json_of(&s).ok()).and_then(|s| s["dispatchModel"].as_str().map(str::to_string));
        json_of(&card).is_ok_and(|card| dispatcher.reassign_from_forbidden(&card, model.as_deref()))
    }
    fn emit_task(&self, task: &Value) {
        if let Some(id) = task["id"].as_str() {
            self.host.emit(id);
        }
    }
    fn breaker_failure(&self, machine_id: &str) {
        crate::wire::dispatcher::with_hang_breaker(&self.host.app, |b| b.failure(machine_id));
    }
    fn breaker_is_open(&self, machine_id: &str) -> bool {
        crate::wire::dispatcher::with_hang_breaker(&self.host.app, |b| b.is_open(machine_id)).unwrap_or(false)
    }
    fn wake_fail_threshold(&self) -> u32 {
        topics_server_agents_around::agents::wake_breaker::WAKE_FAIL_THRESHOLD as u32
    }
    fn resource_floor_active(&self) -> bool {
        // With no reading of the floors the floor is assumed active, as Bun does.
        let Some(block) = self.host.resources() else { return true };
        resource_floor_active(&FloorReading {
            disk_gb: block.free_disk_gb(&block.worktrees_path()),
            mem_gb: self.host.available_mem_gb(),
            disk_floor_gb: block.disk_floor_gb(),
            runtime: if block.is_cli_runtime() { "cli" } else { "native" },
            mem_floor_cli_gb: DISPATCH_MEM_FLOOR_GB,
            mem_floor_native_gb: DISPATCH_MEM_FLOOR_NATIVE_GB,
        })
    }
    fn memory_silence(&self) -> Option<String> {
        let held = self.host.app.services.find::<MemSignal>()?.held();
        let cli = self.host.resources()?.is_cli_runtime();
        memory_silence_reason(&MemoryReading {
            measurable: held.measurable,
            held_gb: held.held_gb,
            floor_gb: if cli { DISPATCH_MEM_FLOOR_GB } else { DISPATCH_MEM_FLOOR_NATIVE_GB },
            reservation_gb: reservation_for_runtime(cli),
            agents_working: self.host.app.services.find::<Dispatcher>().map_or(0, |d| d.busy_count()),
        })
    }
    fn run_silent_node_cure(&self, sample: &Sample) -> Result<Vec<CureReport>, String> {
        let machines: Vec<SampledMachine> = sample
            .machines
            .iter()
            .map(|m| SampledMachine { id: m.id.clone(), name: m.name.clone().unwrap_or_default(), online: m.online, heartbeat_at: m.heartbeat_at as f64 })
            .collect();
        let hours = super::settings_of(self.db)?.thresholds.silent_node_hours;
        let reports = run_silent_node_cure(self.db, &Writer { host: self.host, db: self.db }, &machines, hours, self.now()).map_err(|e| e.to_string())?;
        Ok(reports.into_iter().map(|r| CureReport { key: r.key, outcome: r.outcome.to_string(), note: r.note }).collect())
    }
}

impl DailyCards for WithDb<'_> {
    fn open_daily(&self, inv: &InvestigationSettings, title: &str, body: &str) -> Result<Opened, String> {
        open_daily(self.db, self, inv, title, body)
    }
    fn open_perf(&self, inv: &InvestigationSettings, finding: &PerfCard) -> Result<Opened, String> {
        open_perf(self.db, self, inv, finding)
    }
}

impl DailyHost for Host {
    fn now(&self) -> i64 {
        (self.setup.clock)()
    }
    fn topics_check_setting(&self) -> Option<String> {
        self.app.ctx.db.read_blocking(|db| Ok(get_app_settings(db).topics_check)).ok().flatten()
    }
    fn output_language(&self) -> Option<String> {
        self.app.ctx.db.read_blocking(|db| Ok(get_app_settings(db).output_language)).ok().flatten()
    }
    fn zoned_hour_day(&self, ms: i64) -> (u32, String) {
        use topics_server_machine::time;
        let env = topics_server_machine::Env::from_process();
        let zone = self.app.ctx.db.read_blocking(|db| Ok(time::device_zone(Some(db), &env))).unwrap_or_else(|_| time::device_zone(None, &env));
        (time::hour_of(ms, &zone), time::day_of(ms, &zone))
    }
    fn provider(&self) -> Option<String> {
        (self.setup.provider)().filter(|p| p.connected()).map(|p| p.name().to_string())
    }
    fn complete(&self, prompt: &str, model: Option<&str>, timeout_ms: i64) -> Result<String, String> {
        let provider = (self.setup.provider)().filter(|p| p.connected()).ok_or("no model connected")?;
        let options = CompletionOptions { model: model.map(str::to_string), timeout_ms: Some(timeout_ms.max(0) as u64), isolated: Some(true), purpose: Some("topics-check".into()), ..Default::default() };
        let messages = vec![ChatMessage { role: ChatRole::User, content: prompt.to_string() }];
        let answer = self.runtime.block_on(provider.complete(messages, options)).map_err(|e| e.to_string())?;
        answer.error.map_or(Ok(answer.content), Err)
    }
    fn topics_home(&self) -> PathBuf {
        dirs::topics_home()
    }
    fn github_get(&self, path: &str) -> Result<String, String> {
        let (status, body) = self.http_get(&format!("https://api.github.com/{path}"), GITHUB_TIMEOUT, true)?;
        if (200..300).contains(&status) {
            Ok(body)
        } else {
            Err(format!("github {status}"))
        }
    }
}

/// The writes of the sweep and of the silent-node cure, on the round's
/// connection; cards go through the board.
struct Writer<'a> {
    host: &'a Host,
    db: &'a Connection,
}

impl PinWriter for Writer<'_> {
    fn names_mac_only_paths(&self, text: &str, description: &str) -> bool {
        crate::wire::db::mac_only_match(text, description).is_some()
    }
    fn clear_pin(&self, task_id: &str, stamp: &str) -> rusqlite::Result<()> {
        topics_server_tasks::rows::clear_open_pin(self.db, task_id, stamp).map(drop)
    }
    fn add_service_comment(&self, id: &str, task_id: &str, content: &str, stamp: &str) -> rusqlite::Result<()> {
        self.db.execute("INSERT INTO task_comments (id, task_id, author, content, created_at, kind) VALUES (?, ?, 'system', ?, ?, 'service')", params![id, task_id, content, stamp])?;
        Ok(())
    }
    fn cleared(&self, task_id: &str) {
        self.host.emit(task_id);
    }
}

impl SilentNodeWriter for Writer<'_> {
    fn restore_board_machine(&self, project_id: &str, machine_id: &str) -> rusqlite::Result<bool> {
        Ok(self.db.execute("UPDATE board_settings SET dispatch_machine_id = ? WHERE project_id = ? AND dispatch_machine_id IS NULL", params![machine_id, project_id])? > 0)
    }
    fn clear_board_machine(&self, project_id: &str) -> rusqlite::Result<()> {
        self.db.execute("UPDATE board_settings SET dispatch_machine_id = NULL WHERE project_id = ?", params![project_id])?;
        Ok(())
    }
    fn set_card_machine(&self, task_id: &str, machine_id: Option<&str>) -> rusqlite::Result<()> {
        let input = json!({ "taskId": task_id, "actor": "agent", "by": "topics-check", "patch": { "machineId": machine_id } });
        let input = args(input).map_err(sqlite_error)?;
        self.host.write(move |s| s.update(&input).map(drop)).map_err(sqlite_error)?;
        self.host.emit(task_id);
        Ok(())
    }
    fn note(&self, task_id: &str, content: &str) -> rusqlite::Result<()> {
        let input = json!({ "taskId": task_id, "author": "system", "kind": "service", "content": content });
        let input = args(input).map_err(sqlite_error)?;
        self.host.write(move |s| s.add_comment(&input).map(drop)).map_err(sqlite_error)
    }
}
