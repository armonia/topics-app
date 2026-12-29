//! `POST /__daemon/primary-claim`, `-switch` and `-reclaim`
//! (`routes/primary-claim-trigger.ts`, `routes/primary-switch-trigger.ts`): the
//! dependencies of the live server, one claim and one switch at a time. The
//! daemon door (`server-rs`) asks its three questions before these.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::js;
use topics_server_core::rusqlite::{Connection, OpenFlags};
use topics_server_dispatcher::api::Dispatch as _;
use topics_server_dispatcher::engine::{is_node_session_key, Handle};
use topics_server_fleet::machine::host;
use topics_server_fleet::ports::primary::Secrets as _;
use topics_server_fleet::primary::claim::{claim_command_runner, claim_settings_from_env, Claim, ClaimLease};
use topics_server_fleet::primary::holder::{record_lease_holder, LEASE_HOLDER_FILE};
use topics_server_fleet::primary::lease::{runtime_from_env, Runtime};
use topics_server_fleet::primary::lease_claim::ClaimDeps;
use topics_server_fleet::primary::markers::{RetiredPhase, RetiredState};
use topics_server_fleet::primary::store::lease_refusal;
use topics_server_fleet::primary::switch::SwitchDirs;
use topics_server_fleet::primary::switch_run::{CommitAnswer, ConfirmAnswer, PrimarySwitch, SwitchPorts, WorkInFlight};
use topics_server_fleet::primary::switch_transport::{resolve_switch_target, KnownMachine, Receiver};
use topics_server_metering::schedule::engine::{in_flight_runs, Engine};

use super::ports;
use super::routes_primary::receive_checks;
use super::services::{server_version, Machines};
use crate::wire::landing::live::live;
use crate::wire::restart::restart_soon;
use crate::App;

/// Status and JSON body of an answer.
pub type Answer = (u16, Value);

/// A flag held while a command runs, taken before the first await.
struct Running<'a>(&'a AtomicBool);

impl<'a> Running<'a> {
    fn take(flag: &'a AtomicBool) -> Option<Self> {
        (!flag.swap(true, Ordering::SeqCst)).then_some(Self(flag))
    }
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

fn unavailable() -> Answer {
    (503, json!({ "error": "the primary role is not wired on this server", "code": "unavailable" }))
}

fn refused(status: u16, code: &str, error: impl Into<String>) -> Answer {
    (status, json!({ "ok": false, "outcome": "refused", "code": code, "error": error.into() }))
}

pub async fn claim(app: &Arc<App>, body: &[u8]) -> Answer {
    let Some(m) = app.services.find::<Machines>() else { return unavailable() };
    let Some(_running) = Running::take(&m.claiming) else { return refused(409, "claim_in_progress", "a claim is running") };
    let Some(switch) = m.switch.clone() else { return unavailable() };
    let env = ports::lease_settings();
    let secrets = Arc::new(ports::SecretFiles(Arc::downgrade(app)));
    let machine_id = m.role.local_machine_id();
    // With incomplete settings the claim is refused: it never goes around the lease.
    let lease = match runtime_from_env(&env, secrets.clone()) {
        Runtime::Off => None,
        Runtime::Broken { problem, .. } => {
            let error = format!("the primary lease settings are incomplete ({problem}): a claim never goes around the lease");
            return refused(409, "lease_config_broken", error);
        }
        Runtime::On { store, clocks } => {
            let holder = m.app_data_dir.join(LEASE_HOLDER_FILE);
            let record = move |nonce: &str| record_lease_holder(&holder, nonce, i64::from(std::process::id()), &|line| eprintln!("{line}"));
            Some(ClaimLease::new(ClaimDeps::new(store, clocks, machine_id), Box::new(record)))
        }
    };
    let force = serde_json::from_slice::<Value>(body).ok().is_some_and(|b| b["force"] == true);
    let weak = Arc::downgrade(app);
    let report = Claim {
        role: m.role.clone(),
        lease,
        root: m.root.clone(),
        hostname: host::hostname(),
        state_dir: m.state_dir.clone(),
        receive: Arc::new(receive_checks(&m)),
        switch,
        settings: claim_settings_from_env(&env),
        read_secret: Box::new(move |name| secrets.read(name)),
        last_heard_ms: m.role.last_call_from_primary(),
        force,
        restart: Box::new(move || restart_soon(&weak)),
        run: claim_command_runner(),
        now_ms: Box::new(js::now_ms),
        log: Box::new(|line| eprintln!("{line}")),
    }
    .run()
    .await;
    (if report["ok"] == true { 200 } else { 409 }, report)
}

pub async fn reclaim(app: &Arc<App>) -> Answer {
    let found = app.services.find::<Machines>();
    if found.as_ref().is_some_and(|m| m.switching.load(Ordering::SeqCst)) {
        return (409, json!({ "error": "a switch is running", "code": "switch_in_progress" }));
    }
    if let Some((code, error)) = lease_refusal(&ports::lease_settings()) {
        return (409, json!({ "ok": false, "code": code, "error": error }));
    }
    let Some(m) = found else { return unavailable() };
    let fence = m.fence.clone();
    match tokio::task::spawn_blocking(move || fence.reclaim()).await {
        Ok(Ok(epoch)) => (200, json!({ "ok": true, "epoch": epoch })),
        Ok(Err((code, error))) => (if code == "error" { 500 } else { 409 }, json!({ "ok": false, "code": code, "error": error })),
        Err(error) => (500, json!({ "ok": false, "code": "error", "error": error.to_string() })),
    }
}

pub async fn switch(app: &Arc<App>, body: &[u8]) -> Answer {
    let found = app.services.find::<Machines>();
    let _running = match found.as_ref().map(|m| Running::take(&m.switching)) {
        Some(None) => return (409, json!({ "error": "a switch is already running", "code": "switch_in_progress" })),
        taken => taken.flatten(),
    };
    if let Some((code, error)) = lease_refusal(&ports::lease_settings()) {
        return (409, json!({ "ok": false, "outcome": "refused", "step": "check", "code": code, "error": error }));
    }
    let body: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let Some(wanted) = body["machine"].as_str().filter(|w| !w.trim().is_empty()) else {
        return (400, json!({ "error": "machine is required", "code": "invalid_input" }));
    };
    let Some(m) = found.as_deref() else { return unavailable() };
    let Some(switch) = m.switch.clone() else { return unavailable() };
    let (local, machines) = match known_machines(m).await {
        Ok(found) => found,
        Err(error) => return (500, json!({ "error": error, "code": "error" })),
    };
    let resolved = match resolve_switch_target(&local, &machines, wanted, &|id| ports::node_token(&m.state_dir, id)) {
        Ok(resolved) => resolved,
        Err((code, error)) => return (if code == "plain_channel" { 409 } else { 404 }, json!({ "error": error, "code": code })),
    };
    let dirs = SwitchDirs {
        state_dir: m.state_dir.clone(),
        secrets_dir: m.secrets_dir.clone(),
        app_data_dir: m.app_data_dir.clone(),
        data_dir: m.data_dir.clone(),
    };
    let mut run = PrimarySwitch::new(switch, m.database.clone(), dirs, m.role.clone(), local, resolved.target.clone());
    if let Some(ms) = body["drainTimeoutMs"].as_f64().filter(|ms| ms.is_finite() && *ms >= 0.0) {
        run.drain_timeout = Duration::from_millis(ms as u64);
    }
    let live_ports = LivePorts {
        app: app.clone(),
        m,
        target_id: resolved.target.id,
        receiver: Receiver {
            transport: &m.transport,
            base_url: resolved.base_url,
            token: resolved.token,
            role: &m.role,
            version: server_version(&m.root),
            hostname: host::hostname(),
        },
    };
    let report = run.run(&live_ports).await;
    let status = match (report.ok, report.outcome) {
        (true, _) => 200,
        (_, "refused") => 409,
        _ => 502,
    };
    (status, serde_json::to_value(&report).unwrap_or(Value::Null))
}

async fn known_machines(m: &Machines) -> Result<(String, Vec<KnownMachine>), String> {
    let rows = m.store.list().await.map_err(|e| e.to_string())?;
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    let machines = rows.iter().map(|r| KnownMachine { id: text(&r.id), name: text(&r.name), hostname: text(&r.hostname), base_url: text(&r.base_url) });
    Ok((m.role.local_machine_id(), machines.collect()))
}

fn writable(database: &Path) -> Result<Connection, String> {
    let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
    db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
    Ok(db)
}

/// The dispatcher, the scheduled jobs, the chats and the fence of this server.
struct LivePorts<'a> {
    app: Arc<App>,
    m: &'a Machines,
    target_id: String,
    receiver: Receiver<'a, topics_server_fleet::nodes::transport::HttpTransport>,
}

fn dispatcher(app: &App) -> Result<Arc<Handle>, String> {
    app.services.find::<Handle>().ok_or_else(|| "not wired: server-dispatcher::TaskDispatcher".into())
}

fn engine(app: &App) -> Result<Arc<Engine>, String> {
    app.services.find::<Engine>().ok_or_else(|| "not wired: server-metering::schedule::Engine".into())
}

/// What the drain waits for. Runs on the TARGET die with its restart; a launch
/// still on its way to any machine has no run id in the DB: both count like
/// local turns. Runs a third node already named are reattached, not waited for.
fn in_flight(app: &App, database: &Path, target_id: &str) -> Result<Vec<WorkInFlight>, String> {
    // Errs when the dispatcher or the chat ledger cannot be asked: never "nobody".
    let chats = live(app)?;
    let dispatcher = dispatcher(app)?;
    let mut work: Vec<WorkInFlight> = Vec::new();
    for run in [dispatcher.busy_turns(), dispatcher.node_runs_on(target_id), dispatcher.node_launches_in_flight()].into_iter().flatten() {
        if !work.iter().any(|w| w.task_id.as_ref() == Some(&run.task_id)) {
            work.push(WorkInFlight { task_id: Some(run.task_id), scheduled_job_id: None, session_key: run.session_key });
        }
    }
    for session_key in chats.chats.into_iter().chain(chats.parked) {
        if !work.iter().any(|w| w.session_key == session_key) {
            work.push(WorkInFlight { session_key, ..Default::default() });
        }
    }
    let db = writable(database)?;
    for (run, job) in in_flight_runs(&db).map_err(|e| e.to_string())? {
        work.push(WorkInFlight { task_id: None, scheduled_job_id: Some(job), session_key: format!("scheduled-run:{run}") });
    }
    Ok(work)
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

impl SwitchPorts for LivePorts<'_> {
    async fn drain(&self, reason: &str) {
        let (app, reason) = (self.app.clone(), reason.to_string());
        let done = blocking(move || {
            dispatcher(&app)?.drain(&reason);
            engine(&app)?.pause_starts();
            Ok(())
        });
        if let Err(error) = done.await {
            eprintln!("[primary] the drain: {error}");
        }
    }

    async fn undrain(&self, reason: &str) {
        let (app, reason) = (self.app.clone(), reason.to_string());
        let done = blocking(move || {
            engine(&app)?.resume_starts();
            dispatcher(&app)?.undrain(&reason);
            Ok(())
        });
        if let Err(error) = done.await {
            eprintln!("[primary] the drain was not lifted: {error}");
        }
    }

    async fn still_working(&self) -> Result<Vec<WorkInFlight>, String> {
        let (app, database, target) = (self.app.clone(), self.m.database.clone(), self.target_id.clone());
        blocking(move || in_flight(&app, &database, &target)).await
    }

    async fn park(&self, work: &WorkInFlight, note: &str) -> Result<(), String> {
        // A run closed here, before the fence, travels closed: the new primary never starts it again.
        if let Some(job) = work.scheduled_job_id.clone() {
            let (app, database, note) = (self.app.clone(), self.m.database.clone(), note.to_string());
            return blocking(move || engine(&app)?.cancel_open_runs(&writable(&database)?, &job, &note).map(drop).map_err(|e| e.to_string())).await;
        }
        // A run on the target is cancelled there and its card requeued without it.
        if let Some(task) = work.task_id.as_deref().filter(|_| is_node_session_key(&work.session_key)) {
            dispatcher(&self.app)?.park_node_run(task, note).await;
            return Ok(());
        }
        if let Err(error) = crate::wire::chat::abort_turn(&self.app, &work.session_key, "superseded").await {
            eprintln!("[primary] the turn of {} was not stopped: {error}", work.session_key);
        }
        let Some(task) = work.task_id.clone() else { return Ok(()) };
        let board = self.app.services.find::<crate::wire::tasks::Board>().ok_or("not wired: tasks::Board")?;
        let args = json!({ "taskId": task, "requeue": true, "reason": note, "by": "primary-switch" });
        blocking(move || board.write(move |svc| svc.release(&args)).map(drop).map_err(|e| e.message)).await
    }

    fn set_fence(&self, retired: Option<RetiredState>) -> Result<(), String> {
        let locks = retired.as_ref().is_some_and(|r| r.phase != RetiredPhase::SetAside);
        self.m.fence.set(retired);
        if locks && !self.m.host.database_locked() {
            return Err("the database could not be made read-only".into());
        }
        Ok(())
    }

    async fn upload(&self, name: &str, offset: u64, bytes: Vec<u8>) -> Result<(), String> {
        self.receiver.upload(name, offset, bytes).await
    }

    async fn commit(&self, manifest: &Value) -> CommitAnswer {
        self.receiver.commit(manifest).await
    }

    async fn already_there(&self, files: &[Value]) -> (Vec<String>, Option<String>) {
        self.receiver.already_there(files).await
    }

    async fn confirm(&self, secret: &str) -> ConfirmAnswer {
        self.receiver.confirm(secret).await
    }

    async fn abandon(&self, secret: &str) -> bool {
        self.receiver.abandon(secret).await
    }

    fn restart_self(&self) {
        restart_soon(&Arc::downgrade(&self.app));
    }
}
