//! `bun run primary claim` and `primary switch` on the live server
//! (`routes/primary-claim-trigger.ts`, `routes/primary-switch-trigger.ts`):
//! the command's checks, the dependencies built from the running areas, and the
//! run itself. `server-rs/src/daemon.rs` owns the `/__daemon/*` paths.
//!
//! Each run is a task of its own: the command that asked may hang up, and a
//! switch dropped half way would leave the fence up with nobody to end it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_dispatcher::api::Dispatch as _;
use topics_server_dispatcher::engine::Handle;
use topics_server_fleet::api::machine::Machine;
use topics_server_fleet::nodes::transport::HttpTransport;
use topics_server_fleet::primary::claim::{claim_primary, claim_settings_from_env, shell_runner, ClaimDeps, ClaimLease};
use topics_server_fleet::primary::holder::{record_lease_holder, LEASE_HOLDER_FILE};
use topics_server_fleet::primary::lease::{runtime_from_env, Runtime};
use topics_server_fleet::primary::lease_claim::ClaimDeps as LeaseClaimDeps;
use topics_server_fleet::primary::markers::{RetiredPhase, RetiredState};
use topics_server_fleet::primary::store::lease_refusal;
use topics_server_fleet::primary::switch_run::{
    run_primary_switch, CommitAnswer, ConfirmAnswer, SwitchHost, SwitchRun, SwitchTarget, WorkInFlight, DEFAULT_CHUNK,
    DEFAULT_CONFIRM, DEFAULT_DRAIN, DEFAULT_POLL, SWITCH_REASON,
};
use topics_server_fleet::primary::transport::{encrypted_channel_error, PrimaryTransport};
use topics_server_fleet::ports::primary::{Host as _, Secrets as _};

use super::ports;
use super::routes_primary::receive_checks;
use super::services::{server_version, Machines};
use crate::wire::metering::schedule;
use crate::wire::tasks::Board;
use crate::App;

/// One claim and one switch at a time.
#[derive(Default)]
pub struct CommandFlags {
    claiming: AtomicBool,
    switching: AtomicBool,
}

/// Lowered however the run ends, a panic included.
struct Running(Arc<Machines>, fn(&CommandFlags) -> &AtomicBool);

impl Running {
    fn take(m: &Arc<Machines>, which: fn(&CommandFlags) -> &AtomicBool) -> Option<Self> {
        which(&m.commands).compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).ok()?;
        Some(Self(m.clone(), which))
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        (self.1)(&self.0.commands).store(false, Ordering::SeqCst);
    }
}

/// Status and body of a command's answer.
pub type Answer = (u16, Value);

fn claim_refused(status: u16, code: &str, error: impl Into<String>) -> Answer {
    (status, json!({ "ok": false, "outcome": "refused", "code": code, "error": error.into() }))
}

fn unavailable() -> Answer {
    (503, json!({ "error": "the primary role is not wired on this server", "code": "unavailable" }))
}

/// `handlePrimaryClaim`. `body`: `{"force": bool}`.
pub async fn claim(app: Arc<App>, body: Vec<u8>) -> Answer {
    let Some(m) = app.services.find::<Machines>() else {
        return claim_refused(503, "unavailable", "the primary role is not wired on this server");
    };
    let Some(running) = Running::take(&m, |f| &f.claiming) else {
        return claim_refused(409, "claim_in_progress", "a claim is running");
    };
    let env = ports::lease_settings();
    let machine_id = m.role.local_machine_id();
    let secrets = Arc::new(ports::SecretFiles(m.app.clone()));
    let lease = match runtime_from_env(&env, secrets.clone()) {
        Runtime::Off => None,
        Runtime::Broken { problem, .. } => {
            let error = format!("the primary lease settings are incomplete ({problem}): a claim never goes around the lease");
            return claim_refused(409, "lease_config_broken", error);
        }
        Runtime::On { store, clocks } => {
            let holder = m.app_data_dir.join(LEASE_HOLDER_FILE);
            Some(ClaimLease::new(LeaseClaimDeps::new(store, clocks, machine_id), move |nonce| {
                record_lease_holder(&holder, nonce, i64::from(std::process::id()), &|line| eprintln!("{line}"))
            }))
        }
    };
    let Some(switch) = m.switch.clone() else { return claim_refused(503, "unavailable", "the switch is not available") };
    let force = serde_json::from_slice::<Value>(&body).is_ok_and(|b| b["force"] == true);
    let server = m.server.clone();
    let deps = ClaimDeps {
        role: m.role.clone(),
        lease,
        root_dir: m.root.clone(),
        hostname: topics_server_fleet::machine::host::hostname(),
        state_dir: m.state_dir.clone(),
        cpu: Arc::new(ports::Cpu),
        switch,
        receive: receive_checks(&m),
        settings: claim_settings_from_env(&env),
        read_secret: Box::new(move |name| tokio::task::block_in_place(|| secrets.read(name))),
        last_heard: m.role.last_call_from_primary(),
        force,
        restart: Box::new(move || server.restart_server()),
        run: shell_runner(),
        now: Box::new(topics_server_core::js::now_ms),
        log: Box::new(|line| eprintln!("{line}")),
    };
    let done = tokio::spawn(async move {
        let _running = running;
        claim_primary(deps).await
    });
    match done.await {
        Ok(report) => (if report["ok"] == true { 200 } else { 409 }, report),
        Err(error) => claim_refused(500, "error", format!("the claim stopped: {error}")),
    }
}

/// A switch is running: `primary reclaim` waits for it.
pub fn switch_running(app: &App) -> bool {
    app.services.find::<Machines>().is_some_and(|m| m.commands.switching.load(Ordering::SeqCst))
}

struct Resolved {
    target: SwitchTarget,
    base_url: String,
    token: String,
}

/// `resolveSwitchTarget`: the paired machine a person named by id, name or hostname.
async fn resolve_target(m: &Machines, local_id: &str, wanted: &str) -> Result<Resolved, (u16, &'static str, String)> {
    let unknown = |error: String| (404, "unknown_machine", error);
    let all = m.store.list().await.map_err(|e| (500, "error", e.to_string()))?;
    let wanted = wanted.trim();
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    let others: Vec<&Machine> = all.iter().filter(|x| text(&x.id) != local_id).collect();
    let by = |field: fn(&Machine) -> &Value| others.iter().copied().filter(|x| field(x).as_str() == Some(wanted)).collect::<Vec<_>>();
    let mut matches = by(|x| &x.id);
    if matches.is_empty() {
        matches = by(|x| &x.name);
    }
    if matches.is_empty() {
        matches = by(|x| &x.hostname);
    }
    let [machine] = matches[..] else {
        return Err(unknown(if matches.is_empty() {
            format!("no other machine is called \"{wanted}\"")
        } else {
            format!("\"{wanted}\" names {} machines: use the id", matches.len())
        }));
    };
    let id = text(&machine.id);
    let base_url = text(&machine.base_url);
    let token = ports::node_token(&m.state_dir, &id).filter(|_| !base_url.is_empty());
    let Some(token) = token else { return Err(unknown(format!("{} is not a paired node of this server", text(&machine.name)))) };
    if let Some(plain) = encrypted_channel_error(&base_url) {
        return Err((409, "plain_channel", plain));
    }
    Ok(Resolved { target: SwitchTarget { id, hostname: text(&machine.hostname), name: text(&machine.name) }, base_url, token })
}

/// The live server as the switch needs it.
struct Live {
    app: Arc<App>,
    m: Arc<Machines>,
    transport: PrimaryTransport<HttpTransport>,
    target_id: String,
}

/// What runs now: cards here and on the target, launches on their way, chats and scheduled runs.
fn still_working(app: &App, target_id: &str) -> Result<Vec<WorkInFlight>, String> {
    // `Err` when somebody cannot be asked, the dispatcher included.
    let live = crate::wire::landing::live(app)?;
    let dispatcher = app.services.find::<Handle>().ok_or("not wired: server-dispatcher::engine::Handle")?;
    // Runs on the TARGET die with its restart and its DB is set aside at boot, so they are waited
    // for like local turns. A launch still on its way to ANY machine has no run id in the DB.
    let mut cards: Vec<WorkInFlight> = Vec::new();
    for run in [dispatcher.busy_turns(), dispatcher.node_runs_on(target_id), dispatcher.node_launches_in_flight()].into_iter().flatten() {
        if cards.iter().all(|c| c.task_id.as_deref() != Some(&run.task_id)) {
            cards.push(WorkInFlight { task_id: Some(run.task_id), scheduled_job_id: None, session_key: run.session_key });
        }
    }
    let chats: Vec<WorkInFlight> = live
        .chats
        .into_iter()
        .chain(live.parked)
        .filter(|key| cards.iter().all(|c| &c.session_key != key))
        .map(|session_key| WorkInFlight { session_key, ..Default::default() })
        .collect();
    let jobs = schedule::in_flight_runs(app)?.into_iter().map(|(run, job)| WorkInFlight {
        task_id: None,
        scheduled_job_id: Some(job),
        session_key: format!("scheduled-run:{run}"),
    });
    Ok(cards.into_iter().chain(chats).chain(jobs).collect())
}

fn dispatcher_door(app: &App, open: bool, reason: &str) {
    // The dispatcher answers from its own thread: these calls block.
    let Some(dispatcher) = app.services.find::<Handle>() else { return };
    tokio::task::block_in_place(|| if open { dispatcher.undrain(reason) } else { dispatcher.drain(reason) });
}

impl SwitchHost for Live {
    fn drain(&self, reason: &str) {
        dispatcher_door(&self.app, false, reason);
        schedule::pause_starts(&self.app, true);
    }

    fn undrain(&self, reason: &str) {
        schedule::pause_starts(&self.app, false);
        dispatcher_door(&self.app, true, reason);
    }

    async fn still_working(&self) -> Result<Vec<WorkInFlight>, String> {
        let (app, target) = (self.app.clone(), self.target_id.clone());
        tokio::task::spawn_blocking(move || still_working(&app, &target)).await.map_err(|e| e.to_string())?
    }

    async fn park(&self, work: &WorkInFlight, note: &str) -> Result<(), String> {
        let app = self.app.clone();
        // A run closed `cancelled` here, before the fence, travels closed: the new primary never starts it again.
        if let Some(job) = work.scheduled_job_id.clone() {
            let note = note.to_string();
            return tokio::task::spawn_blocking(move || schedule::cancel_open_runs(&app, &job, &note)).await.map_err(|e| e.to_string())?;
        }
        // A run on the target is cancelled there and its card requeued with `node_run_id` cleared.
        if let Some(task) = work.task_id.as_deref().filter(|_| topics_server_dispatcher::engine::is_node_session_key(&work.session_key)) {
            let dispatcher = app.services.find::<Handle>().ok_or("not wired: server-dispatcher::engine::Handle")?;
            dispatcher.park_node_run(task, note).await;
            return Ok(());
        }
        let _ = crate::wire::chat::turns::abort_turn(&app, &work.session_key, "superseded").await;
        let Some(task) = work.task_id.clone() else { return Ok(()) };
        let args = json!({ "taskId": task, "requeue": true, "reason": note, "by": "primary-switch" });
        tokio::task::spawn_blocking(move || {
            let board = app.services.find::<Board>().ok_or("not wired: tasks::Board")?;
            let card = board.write(move |svc| svc.release(&args)).map_err(|e| format!("{}: {}", e.code, e.message))?;
            app.ctx.events.publish(json!({ "type": "task:updated", "projectId": card.project_id, "task": card }));
            Ok::<_, String>(())
        })
        .await
        .map_err(|e| e.to_string())?
    }

    fn set_fence(&self, retired: Option<RetiredState>) -> Result<(), String> {
        let writes_stop = retired.as_ref().is_some_and(|r| r.phase != RetiredPhase::SetAside);
        tokio::task::block_in_place(|| self.m.fence.set(retired));
        if writes_stop && !self.m.server.database_frozen() {
            return Err("the database could not be made read-only".into());
        }
        Ok(())
    }

    async fn upload(&self, name: &str, offset: u64, bytes: Vec<u8>) -> Result<(), String> {
        self.transport.upload(name, offset, bytes).await
    }

    async fn commit(&self, manifest: &Value) -> CommitAnswer {
        self.transport.commit(manifest).await
    }

    async fn already_there(&self, files: &[Value]) -> (Vec<String>, Option<String>) {
        self.transport.already_there(files).await
    }

    async fn confirm(&self, secret: &str) -> ConfirmAnswer {
        self.transport.confirm(secret).await
    }

    async fn abandon(&self, secret: &str) -> bool {
        self.transport.abandon(secret).await
    }

    fn restart_self(&self) {
        self.m.server.restart_server();
    }
}

/// `handlePrimarySwitch`. `body`: `{"machine": .., "drainTimeoutMs"?: ..}`.
pub async fn switch(app: Arc<App>, body: Vec<u8>) -> Answer {
    let Some(m) = app.services.find::<Machines>() else { return unavailable() };
    let Some(running) = Running::take(&m, |f| &f.switching) else {
        return (409, json!({ "error": "a switch is already running", "code": "switch_in_progress" }));
    };
    let env = ports::lease_settings();
    if let Some((code, error)) = lease_refusal(&env) {
        return (409, json!({ "ok": false, "outcome": "refused", "step": "check", "code": code, "error": error }));
    }
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let Some(wanted) = body["machine"].as_str().filter(|w| !w.trim().is_empty()) else {
        return (400, json!({ "error": "machine is required", "code": "invalid_input" }));
    };
    let local_id = m.role.local_machine_id();
    let resolved = match resolve_target(&m, &local_id, wanted).await {
        Ok(resolved) => resolved,
        Err((status, code, error)) => return (status, json!({ "error": error, "code": code })),
    };
    let Some(switch) = m.switch.clone() else { return unavailable() };
    let drain_timeout = body["drainTimeoutMs"].as_f64().filter(|v| v.is_finite() && *v >= 0.0);
    let projects_dir = topics_server_core::dirs::home().join(".claude").join("projects");
    let run = SwitchRun {
        database: m.database.clone(),
        state_dir: m.state_dir.clone(),
        secrets_dir: m.secrets_dir.clone(),
        app_data_dir: m.app_data_dir.clone(),
        projects_dir,
        data_dir: m.data_dir.clone(),
        home: topics_server_core::dirs::home().to_string_lossy().into_owned(),
        switch,
        role: m.role.clone(),
        local_machine_id: local_id,
        target: resolved.target.clone(),
        drain_timeout: drain_timeout.map_or(DEFAULT_DRAIN, |ms| Duration::from_millis(ms as u64)),
        confirm_timeout: DEFAULT_CONFIRM,
        poll: DEFAULT_POLL,
        chunk_bytes: DEFAULT_CHUNK,
        log: Box::new(|line| eprintln!("{line}")),
    };
    let transport = PrimaryTransport {
        transport: m.transport.clone(),
        base_url: resolved.base_url,
        token: resolved.token,
        role: m.role.clone(),
        user_agent: format!("Topics/{} ({})", server_version(&m.root), topics_server_fleet::machine::host::hostname()),
    };
    let host = Live { app: app.clone(), m: m.clone(), transport, target_id: resolved.target.id };
    eprintln!("[primary] {SWITCH_REASON} asked for {}", run.target.name);
    let done = tokio::spawn(async move {
        let _running = running;
        run_primary_switch(&run, &host).await
    });
    match done.await {
        Ok(report) => {
            let status = if report.ok { 200 } else if report.outcome == "refused" { 409 } else { 502 };
            (status, serde_json::to_value(report).unwrap_or(Value::Null))
        }
        Err(error) => (500, json!({ "ok": false, "outcome": "uncertain", "error": format!("the switch stopped: {error}"), "code": "error" })),
    }
}

/// The end of a fenced boot (`applyFencedReadOnly`): nothing writes the database of a server
/// whose switch is not settled.
pub fn hold_fenced_database(app: &App) {
    let Some(m) = app.services.find::<Machines>() else { return };
    if m.fence.state().is_some_and(|fence| fence.phase != RetiredPhase::SetAside) {
        m.server.set_database_read_only(true);
    }
}
