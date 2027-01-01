//! `POST /__daemon/primary-switch` (`primary-switch-trigger.ts`): resolves the
//! target among the paired machines and runs the switch of `server-fleet` over
//! the live server. One switch at a time.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_chat::api::TurnLedger;
use topics_server_core::dirs;
use topics_server_dispatcher::api::Dispatch as _;
use topics_server_dispatcher::engine::{is_node_session_key, Handle};
use topics_server_fleet::api::machine::Machine;
use topics_server_fleet::machine::host::hostname;
use topics_server_fleet::primary::order::{order_fields, Order};
use topics_server_fleet::nodes::transport::HttpTransport;
use topics_server_fleet::primary::run::{encrypted_channel_error, SwitchRun, SwitchServer, Target, Timings, Work, SWITCH_REASON};
use topics_server_fleet::primary::store::lease_refusal;
use topics_server_fleet::primary::switch::{Switch, SwitchDirs};
use topics_server_metering::schedule::engine::{in_flight_runs, Engine};

use super::ports;
use super::services::Machines;
use crate::wire::tasks::Board;
use crate::App;

static RUNNING: AtomicBool = AtomicBool::new(false);

struct Running;

impl Running {
    fn take() -> Option<Self> {
        RUNNING.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).ok().map(|_| Running)
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
    }
}

/// Whether a switch is running: a reclaim waits for its end.
pub fn switch_running() -> bool {
    RUNNING.load(Ordering::SeqCst)
}

/// The live server, as the drain sees it.
struct Live {
    app: Arc<App>,
    dispatcher: Arc<Handle>,
    ledger: Arc<Mutex<TurnLedger>>,
    target_id: String,
}

impl Live {
    fn schedule(&self) -> Option<Arc<Engine>> {
        self.app.services.find::<Engine>()
    }

    async fn release(&self, task_id: &str, note: &str) -> Result<(), String> {
        let board = self.app.services.find::<Board>().ok_or("not wired: tasks::Board")?;
        let args = json!({ "taskId": task_id, "requeue": true, "reason": note, "by": "primary-switch" });
        let task = ports::on_board(board.clone(), move |b| b.write(move |svc| svc.release(&args))).await?;
        let project = serde_json::to_value(&task).ok().and_then(|t| t["projectId"].as_str().map(str::to_string)).unwrap_or_default();
        ports::publish_card(&board, &project, task);
        Ok(())
    }
}

impl SwitchServer for Live {
    fn drain(&self, reason: &str) {
        self.dispatcher.drain(reason);
        if let Some(schedule) = self.schedule() {
            schedule.pause_starts();
        }
    }

    fn undrain(&self, reason: &str) {
        if let Some(schedule) = self.schedule() {
            schedule.resume_starts();
        }
        self.dispatcher.undrain(reason);
    }

    /// Runs on the TARGET die with its restart, so they are waited for like local
    /// turns; a launch still on its way to any machine has no run id in the
    /// database yet, so it is waited for too.
    fn still_working(&self) -> Result<Vec<Work>, String> {
        let mut seen = HashSet::new();
        let mut work: Vec<Work> = self
            .dispatcher
            .busy_turns()
            .into_iter()
            .chain(self.dispatcher.node_runs_on(&self.target_id))
            .chain(self.dispatcher.node_launches_in_flight())
            .filter(|run| seen.insert(run.task_id.clone()))
            .map(|run| Work { task_id: Some(run.task_id), scheduled_job_id: None, session_key: run.session_key })
            .collect();
        let covered: HashSet<String> = work.iter().map(|w| w.session_key.clone()).collect();
        let open = self.ledger.lock().unwrap_or_else(PoisonError::into_inner).snapshot().open;
        work.extend(
            open.into_iter()
                .filter(|turn| !covered.contains(&turn.session_key))
                .map(|turn| Work { session_key: turn.session_key, ..Work::default() }),
        );
        let runs = self.app.ctx.db.read_blocking(|db| Ok(in_flight_runs(db))).map_err(|e| e.to_string()).and_then(|r| r);
        // A run left out would be started again by the new primary: nothing moves unread.
        let runs = runs.map_err(|error| format!("the scheduled runs in flight could not be read: {error}"))?;
        work.extend(runs.into_iter().map(|(run, job)| Work { task_id: None, scheduled_job_id: Some(job), session_key: format!("scheduled-run:{run}") }));
        Ok(work)
    }

    async fn park(&self, work: &Work, note: &str) -> Result<(), String> {
        // A run closed here, before the fence, travels closed: the new primary never starts it again.
        if let Some(job) = &work.scheduled_job_id {
            let schedule = self.schedule().ok_or("not wired: server-metering::schedule::Engine")?;
            let (job, note) = (job.clone(), note.to_string());
            let closed = self.app.ctx.db.write_blocking(move |db| Ok(schedule.cancel_open_runs(db, &job, &note)));
            return closed.map_err(|e| e.to_string())?.map(drop);
        }
        match &work.task_id {
            // Cancelled on its node, and its card requeued without the run id.
            Some(task) if is_node_session_key(&work.session_key) => {
                self.dispatcher.park_node_run(task, note).await;
                Ok(())
            }
            task => {
                if let Err(error) = crate::wire::chat::abort_turn(&self.app, &work.session_key, "superseded").await {
                    eprintln!("[primary] the turn of {} could not be stopped: {error}", work.session_key);
                }
                match task {
                    Some(task) => self.release(task, note).await,
                    None => Ok(()),
                }
            }
        }
    }
}

fn answer(status: u16, code: &str, error: &str) -> (u16, Value) {
    (status, json!({ "error": error, "code": code }))
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

/// The one paired machine called `wanted`: by id, then by name, then by hostname.
fn find<'a>(machines: &'a [Machine], wanted: &str) -> Result<&'a Machine, String> {
    let by = |field: fn(&Machine) -> &Value| machines.iter().filter(|m| text(field(m)) == wanted).collect::<Vec<_>>();
    let mut matches = by(|m| &m.id);
    if matches.is_empty() {
        matches = by(|m| &m.name);
    }
    if matches.is_empty() {
        matches = by(|m| &m.hostname);
    }
    match matches[..] {
        [one] => Ok(one),
        [] => Err(format!("no other machine is called \"{wanted}\"")),
        _ => Err(format!("\"{wanted}\" names {} machines: use the id", matches.len())),
    }
}

/// The other paired machine called `wanted`.
async fn other_machine(m: &Machines, wanted: &str) -> Result<Machine, (u16, Value)> {
    let listed = async { m.store.list().await.map_err(|e| format!("{e:?}")) }.await;
    let local = m.role.local_machine_id();
    let machines: Vec<Machine> = match listed {
        Ok(all) => all.into_iter().filter(|machine| text(&machine.id) != local).collect(),
        Err(error) => return Err(answer(500, "error", &error)),
    };
    find(&machines, wanted).cloned().map_err(|error| answer(404, "unknown_machine", &error))
}

/// `POST /__daemon/primary-order`: what the person is about to sign for a switch
/// or a reclaim. Nothing changes, so no signature.
pub async fn primary_order(app: Arc<App>, body: HashMap<String, Value>) -> (u16, Value) {
    let Some(m) = app.services.find::<Machines>() else {
        return answer(503, "unavailable", "the primary role is not wired on this server");
    };
    if body.get("command").and_then(Value::as_str) == Some("reclaim") {
        let Some(epoch) = m.fence.reclaim_epoch() else { return answer(409, "not_retired", "this server did not hand the primary over") };
        return (200, order_fields(epoch, &m.role.local_machine_id(), &hostname()));
    }
    let Some(wanted) = body.get("machine").and_then(Value::as_str).map(str::trim).filter(|w| !w.is_empty()) else {
        return answer(400, "invalid_input", "machine is required");
    };
    match other_machine(&m, wanted).await {
        Ok(found) => (200, order_fields(m.role.epoch() + 1, text(&found.id), text(&found.hostname))),
        Err(refused) => refused,
    }
}

async fn switch(app: Arc<App>, body: Value, order: Order) -> (u16, Value) {
    let env = ports::lease_settings();
    if let Some((code, error)) = lease_refusal(&env) {
        return (409, json!({ "ok": false, "outcome": "refused", "step": "check", "code": code, "error": error }));
    }
    let Some(wanted) = body["machine"].as_str().map(str::trim).filter(|w| !w.is_empty()).map(str::to_string) else {
        return answer(400, "invalid_input", "machine is required");
    };
    let Some(m) = app.services.find::<Machines>() else {
        return answer(503, "unavailable", "the primary role is not wired on this server");
    };
    let (Some(dispatcher), Some(ledger)) = (app.services.find::<Handle>(), app.services.find::<Mutex<TurnLedger>>()) else {
        return answer(503, "unavailable", "the work in flight cannot be read on this server: nothing is drained blind");
    };
    let found = match other_machine(&m, &wanted).await {
        Ok(found) => found,
        Err(refused) => return refused,
    };
    let (id, name) = (text(&found.id).to_string(), text(&found.name).to_string());
    let base_url = text(&found.base_url).to_string();
    let Some(token) = ports::node_token(&m.state_dir, &id).filter(|_| !base_url.is_empty()) else {
        return answer(404, "unknown_machine", &format!("{name} is not a paired node of this server"));
    };
    if let Some(error) = encrypted_channel_error(&base_url) {
        return answer(409, "plain_channel", &error);
    }
    // The order travels with the commit: the receiver takes exactly what it names.
    let (epoch, host) = (m.role.epoch() + 1, text(&found.hostname).to_string());
    if !order.names(epoch, &id) || order.host().as_deref() != Some(host.as_str()) {
        let error = "what was signed is not what this switch would do (the epoch or the computer changed): ask again and confirm";
        return (409, json!({ "ok": false, "outcome": "refused", "step": "check", "code": "order_outdated", "error": error, "order": order_fields(epoch, &id, &host) }));
    }
    let switch = match Switch::new(Arc::new(ports::InstanceList)) {
        Ok(switch) => switch,
        Err(error) => return answer(503, "unavailable", &error),
    };
    let transport: HttpTransport = m.transport.clone();
    let version = super::services::server_version(&m.root);
    let mut timings = Timings::default();
    if let Some(ms) = body["drainTimeoutMs"].as_f64().filter(|ms| ms.is_finite() && *ms >= 0.0) {
        timings.drain = Duration::from_millis(ms as u64);
    }
    let run = SwitchRun {
        server: Live { app: app.clone(), dispatcher, ledger, target_id: id.clone() },
        transport,
        fence: m.fence.clone(),
        switch,
        database: m.database.clone(),
        dirs: SwitchDirs {
            state_dir: m.state_dir.clone(),
            secrets_dir: m.secrets_dir.clone(),
            app_data_dir: m.app_data_dir.clone(),
            data_dir: m.data_dir.clone(),
        },
        projects_dir: dirs::home().join(".claude").join("projects"),
        home: dirs::home().to_string_lossy().into_owned(),
        target: Target { id, hostname: text(&found.hostname).to_string(), name },
        base_url,
        token,
        user_agent: format!("Topics/{version} ({})", hostname()),
        timings,
        order: Some(order),
    };
    eprintln!("[primary] {SWITCH_REASON} asked for {wanted}");
    let report = run.run().await;
    let status = match report.outcome {
        topics_server_fleet::primary::run::Outcome::Switched => 200,
        topics_server_fleet::primary::run::Outcome::Refused => 409,
        topics_server_fleet::primary::run::Outcome::Uncertain => 502,
    };
    match serde_json::to_value(report) {
        Ok(report) => (status, report),
        Err(error) => answer(500, "error", &error.to_string()),
    }
}

/// The whole switch, on a thread of its own: a caller that goes away must not
/// leave the server drained and fenced half way.
pub async fn primary_switch(app: Arc<App>, body: HashMap<String, Value>, order: Order) -> (u16, Value) {
    let Some(running) = Running::take() else {
        return answer(409, "switch_in_progress", "a switch is already running");
    };
    let runtime = tokio::runtime::Handle::current();
    let body = Value::Object(body.into_iter().collect());
    let done = tokio::task::spawn_blocking(move || {
        let _running = running;
        runtime.block_on(switch(app, body, order))
    });
    done.await.unwrap_or_else(|error| answer(500, "error", &format!("the switch stopped: {error}")))
}
