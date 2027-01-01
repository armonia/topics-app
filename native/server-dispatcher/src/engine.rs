//! The assembly of `task-dispatcher.ts`: one `Rc<Engine>` on one dedicated
//! thread, and the `Send + Sync` handle that posts jobs to it.

use std::cell::{OnceCell, RefCell};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::rc::{Rc, Weak};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use tokio::task::{spawn_local, JoinHandle, LocalSet};
use topics_server_core::js;

use crate::api::{AdmissionHolds, Dispatch, NightStatus, Resume, Run, StartAnyway, Task, Wait};
use crate::ports::{PortError, PortResult, Ports};
use crate::state::Core;
use crate::types::ResumeOpts;

pub struct Engine {
    pub ports: Arc<dyn Ports>,
    pub core: Core,
    pub admission: crate::admission::AdmissionState,
    pub claim: crate::claim::ClaimState,
    pub events: crate::events::EventsState,
    pub fallback: crate::fallback::FallbackState,
    pub fanout: crate::fanout::FanoutState,
    pub hold: crate::hold::HoldState,
    pub kickoff: crate::kickoff::KickoffState,
    pub launch: crate::launch::LaunchState,
    pub overflow: crate::overflow::OverflowState,
    pub queue: crate::queue::QueueState,
    pub reconcile: crate::reconcile::ReconcileState,
    pub resume: crate::resume::ResumeState,
    pub tick: crate::tick::TickState,
    pub turn_end: crate::turn_end::TurnEndState,
    pub usage: crate::usage::UsageState,
    /// `ctx.runs.remote`: read it with `remote_lane()`.
    pub remote: OnceCell<Rc<crate::remote::RemoteNodeLane>>,
}

/// A `setTimeout` / `setInterval`: dropping it is `clearTimeout`.
pub struct Timer(JoinHandle<()>);

impl Drop for Timer {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl Engine {
    /// Must run inside a `LocalSet`.
    pub fn new(ports: Arc<dyn Ports>) -> Rc<Engine> {
        let core = Core::new(ports.now_ms(), ports.grace_ms(), ports.liveness_grace_ms());
        let engine = Rc::new(Engine {
            ports,
            core,
            admission: Default::default(),
            claim: Default::default(),
            events: Default::default(),
            fallback: Default::default(),
            fanout: Default::default(),
            hold: Default::default(),
            kickoff: Default::default(),
            launch: Default::default(),
            overflow: Default::default(),
            queue: Default::default(),
            reconcile: Default::default(),
            resume: Default::default(),
            tick: Default::default(),
            turn_end: Default::default(),
            usage: Default::default(),
            remote: OnceCell::new(),
        });
        CURRENT.with(|slot| *slot.borrow_mut() = Rc::downgrade(&engine));
        engine.admission_init();
        engine.resume_init();
        engine
    }

    /// The callback is synchronous, as a JS timer callback up to its first
    /// await: async work goes in a `spawn_local` inside it.
    pub fn set_timeout(self: &Rc<Self>, ms: u64, callback: impl FnOnce(Rc<Engine>) + 'static) -> Timer {
        let engine = self.clone();
        Timer(spawn_local(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            callback(engine);
        }))
    }

    pub fn set_interval(self: &Rc<Self>, ms: u64, callback: impl Fn(&Rc<Engine>) + 'static) -> Timer {
        let engine = self.clone();
        Timer(spawn_local(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(ms.max(1))).await;
                callback(&engine);
            }
        }))
    }

    /// A quiet copy works no card: no launch, no side call, no status change.
    fn quiet(&self) -> bool {
        self.ports.is_quiet()
    }

    fn sessions_in_flight(&self) -> Vec<String> {
        self.core.in_flight.borrow().values().filter(|s| !s.session_key.is_empty()).map(|s| s.session_key.clone()).collect()
    }

    fn admission_holds(&self) -> AdmissionHolds {
        let shared = self.core.shared.borrow();
        // Up to the last look, never up to now: the floor is read only while the queue is worked.
        let open = shared.admission_hold_since.map_or(0, |since| (shared.admission_last_seen_at - since).max(0));
        AdmissionHolds {
            episodes: shared.admission_hold_episodes,
            held_ms: shared.admission_held_ms + open,
            holding: shared.admission_hold_since.is_some(),
            last_seen_at: js::iso_time(shared.admission_last_seen_at),
            since: js::iso_time(self.core.admission_counting_since),
        }
    }

    /// Cards in flight whose tree runs on this machine, with their board.
    fn local_cards_in_flight(&self) -> Vec<(String, String)> {
        let ids: Vec<String> = self
            .core
            .in_flight
            .borrow()
            .iter()
            .filter(|(_, slot)| slot.node.is_none() && !is_node_session_key(&slot.session_key))
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter()
            .filter_map(|id| {
                let found = self.ports.get(&id, None).ok().flatten()?;
                let project = found.get("task")?.get("projectId")?.as_str()?.to_string();
                (!project.is_empty()).then_some((id, project))
            })
            .collect()
    }

    fn busy_turns(&self) -> Vec<Run> {
        self.core
            .in_flight
            .borrow()
            .iter()
            .filter(|(_, slot)| !is_node_session_key(&slot.session_key))
            .map(|(id, slot)| Run { task_id: id.clone(), session_key: slot.session_key.clone() })
            .collect()
    }

    fn node_status(self: &Rc<Self>) -> Vec<Value> {
        let machines = self.ports.overflow_machines().and_then(Result::ok).unwrap_or_default();
        machines.iter().map(|m| self.node_row(m)).collect()
    }

    fn node_row(self: &Rc<Self>, m: &Value) -> Value {
        let id = m.get("id").and_then(Value::as_str).unwrap_or("");
        let used = self.machine_load(id);
        let slots = self.effective_slots(m, used);
        let mut row = serde_json::Map::new();
        for key in ["id", "name", "kind", "online"] {
            if let Some(v) = m.get(key) {
                row.insert(key.into(), v.clone());
            }
        }
        row.insert("slots".into(), slots);
        row.insert("used".into(), json!(used));
        if m.get("ramUnreported").and_then(Value::as_bool) == Some(true) {
            row.insert("ramUnreported".into(), Value::Bool(true));
        }
        if m.get("daemonOutdated").and_then(Value::as_bool) == Some(true) {
            row.insert("daemonOutdated".into(), Value::Bool(true));
        }
        if let Some(floor) = m.get("diskUnderFloor").filter(|v| truthy(v)) {
            row.insert("diskUnderFloor".into(), floor.clone());
        }
        Value::Object(row)
    }

    fn drain(&self, reason: &str) {
        if self.core.shared.borrow().draining.as_deref() != Some(reason) {
            let count = self.core.in_flight.borrow().len();
            self.ports.log(&format!("drain: nessun turno nuovo fino al riavvio ({reason}); {count} in volo"), None); // allow-italian: operator log line
        }
        self.core.shared.borrow_mut().draining = Some(reason.to_string());
    }

    fn undrain(&self, reason: &str) {
        if self.core.shared.borrow().draining.as_deref().is_none_or(str::is_empty) {
            return;
        }
        self.ports.log(&format!("drain tolto ({reason}): il riavvio aspetta solo chat, che non hanno un limite nostro; le card ripartono, la porta si richiude appena a trattenere restano solo card"), None); // allow-italian: operator log line
        self.core.shared.borrow_mut().draining = None;
    }
}

pub use crate::remote::is_node_session_key;

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

type Job = Box<dyn FnOnce(Rc<Engine>) + Send>;

thread_local! {
    /// The engine of this thread, so a port that calls back synchronously does not deadlock.
    static CURRENT: RefCell<Weak<Engine>> = const { RefCell::new(Weak::new()) };
}

/// The engine that runs on this thread, if any.
pub fn current_engine() -> Option<Rc<Engine>> {
    CURRENT.with(|slot| slot.borrow().upgrade())
}

/// The public handle. Clones drive the same engine; the thread ends with the last one.
#[derive(Clone)]
pub struct Handle {
    jobs: mpsc::UnboundedSender<Job>,
}

impl Handle {
    pub fn spawn(ports: Arc<dyn Ports>) -> std::io::Result<Handle> {
        let (jobs, mut inbox) = mpsc::unbounded_channel::<Job>();
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
        std::thread::Builder::new().name("dispatcher".into()).spawn(move || {
            let local = LocalSet::new();
            local.block_on(&runtime, async move {
                let engine = Engine::new(ports);
                while let Some(job) = inbox.recv().await {
                    if catch_unwind(AssertUnwindSafe(|| job(engine.clone()))).is_err() {
                        engine.ports.log("dispatcher: a job panicked", None);
                    }
                    // What the job spawned runs up to its first await before the next job, as in JS.
                    tokio::task::yield_now().await;
                }
            });
        })?;
        Ok(Handle { jobs })
    }

    /// Runs `f` on the engine thread and waits for its answer, off the async threads and
    /// in the list of what is open: a card in hand keeps the engine for seconds.
    ///
    /// Never from inside a write of the database: the engine writes too, and would wait
    /// for the writer the caller holds. Refused at once, with a line: `None`, as when
    /// there is no engine. Not an assertion: CI and the released server are built without.
    #[track_caller]
    pub fn call<T: Send + 'static>(&self, f: impl FnOnce(&Rc<Engine>) -> T + Send + 'static) -> Option<T> {
        if let Some(engine) = current_engine() {
            return Some(f(&engine));
        }
        if topics_server_core::inside_a_write() {
            eprintln!("[db] the dispatcher was asked from inside a write, at {}: refused, it may be waiting for that write", std::panic::Location::caller());
            return None;
        }
        let (answer, wait) = std::sync::mpsc::channel();
        let job: Job = Box::new(move |engine| {
            let _ = answer.send(f(&engine));
        });
        self.jobs.send(job).ok()?;
        topics_server_core::off_the_loop(|| wait.recv()).ok()
    }

    /// Is a turn of this card in flight, asked for no longer than `limit`. `None`: no
    /// answer in time, or no engine any more. For whoever may hold what the engine is
    /// waiting for and has a safe thing to do without an answer.
    ///
    /// One question and not a `call` with a limit: a job given up on still runs when its
    /// place comes. This one only reads, and its late answer reaches nobody.
    #[track_caller]
    pub fn in_flight_within(&self, task_id: &str, limit: Duration) -> Option<bool> {
        let task = task_id.to_string();
        let asked = move |e: &Rc<Engine>| e.core.in_flight.borrow().contains_key(&task);
        if let Some(engine) = current_engine() {
            return Some(asked(&engine));
        }
        let (answer, wait) = std::sync::mpsc::channel();
        self.tell(move |engine| {
            let _ = answer.send(asked(engine));
        });
        topics_server_core::off_the_loop(|| wait.recv_timeout(limit)).ok()
    }

    /// Posts `f` and does not wait: order is the order of the calls. For whoever may
    /// hold what the engine is waiting for.
    fn tell(&self, f: impl FnOnce(&Rc<Engine>) + Send + 'static) {
        let _ = self.jobs.send(Box::new(move |engine| f(&engine)));
    }

    /// Posts an async job now (order is the order of the calls) and hands back its answer.
    pub fn run<T, F, Fut>(&self, f: F) -> impl std::future::Future<Output = Option<T>> + Send
    where
        T: Send + 'static,
        F: FnOnce(Rc<Engine>) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = T> + 'static,
    {
        let (answer, wait) = oneshot::channel();
        let job: Job = Box::new(move |engine| {
            spawn_local(async move {
                let _ = answer.send(f(engine).await);
            });
        });
        let _ = self.jobs.send(job);
        async move { wait.await.ok() }
    }

    /// `onHumanHoldChange`: a question or a permission opened or closed mid turn.
    pub fn human_hold_changed(&self, session_key: &str, held: bool, source: &str) {
        let (key, source) = (session_key.to_string(), source.to_string());
        self.call(move |e| e.on_human_hold_change(&key, held, &source));
    }

    /// A command of this card was frozen: its work clock stops while any
    /// `source` (`cpu:<pid>`, `swap:<pid>`) holds it. Told, not asked: the freezer
    /// says it holding its state, which a parked sub-agent waits for with the turn
    /// the engine may be waiting for.
    pub fn work_frozen(&self, task_id: &str, source: &str) {
        let (id, source) = (task_id.to_string(), source.to_string());
        self.tell(move |e| e.hold_work(&id, &source, "load"));
    }

    /// The command was let go.
    pub fn work_thawed(&self, task_id: &str, source: &str) {
        let (id, source) = (task_id.to_string(), source.to_string());
        self.tell(move |e| e.release_work(&id, &source));
    }

    /// `cancelRemoteRun` of a card a person took; `None` = no run on another computer.
    pub fn cancel_taken_run(&self, task_id: &str) -> impl std::future::Future<Output = Option<bool>> + Send {
        let id = task_id.to_string();
        let answer = self.run(move |e| async move { e.remote_lane().cancel_taken_run(&id).await });
        async move { answer.await.flatten() }
    }

    /// [`Dispatch::defer_wait`] with the code of a refusal, which the routes answer by.
    pub fn defer_wait_coded(&self, task_id: &str, wait: Wait) -> PortResult<Task> {
        let task = task_id.to_string();
        self.call(move |e| e.defer_wait(&task, wait)).unwrap_or_else(|| Err(PortError::new("dispatcher stopped")))
    }

    /// `onProjectResumed`: a person pressed "Continua" on a paused project.
    pub fn project_resumed(&self, project_id: &str) {
        let id = project_id.to_string();
        self.call(move |e| e.on_project_resumed(&id));
    }
}

impl Dispatch for Handle {
    fn task_for_session(&self, session_key: &str) -> Option<String> {
        let key = session_key.to_string();
        self.call(move |e| e.task_waiting_on_session(&key)).flatten()
    }

    fn sessions_in_flight(&self) -> Vec<String> {
        self.call(|e| e.sessions_in_flight()).unwrap_or_default()
    }

    fn tick(&self, project_id: &str) -> impl std::future::Future<Output = ()> + Send {
        let id = project_id.to_string();
        let done = self.run(move |e| async move {
            if !e.quiet() {
                e.tick(&id).await;
            }
        });
        async move {
            done.await;
        }
    }

    fn on_enter_todo(&self, project_id: &str, task_id: &str) {
        let (project, task) = (project_id.to_string(), task_id.to_string());
        self.call(move |e| {
            if !e.quiet() {
                e.on_enter_todo(&project, &task);
            }
        });
    }

    fn on_leave_todo(&self, task_id: &str) {
        let task = task_id.to_string();
        self.call(move |e| e.on_leave_todo(&task));
    }

    fn defer_wait(&self, task_id: &str, wait: Wait) -> Result<Task, String> {
        self.defer_wait_coded(task_id, wait).map_err(|error| error.message)
    }

    fn admission_holds(&self) -> AdmissionHolds {
        self.call(|e| e.admission_holds()).unwrap_or(AdmissionHolds {
            episodes: 0,
            held_ms: 0,
            holding: false,
            last_seen_at: js::iso_time(0),
            since: js::iso_time(0),
        })
    }

    fn night_status(&self, project_id: &str) -> NightStatus {
        let id = project_id.to_string();
        self.call(move |e| e.night_status(&id)).unwrap_or(NightStatus {
            enabled: false,
            until: None,
            started_at: None,
            action: "off".into(),
            reason: None,
            load1: 0.0,
            cores: 1,
            busy_sessions: 0,
            ends_in_ms: None,
        })
    }

    fn on_enter_review(&self, task_id: &str) {
        let task = task_id.to_string();
        self.call(move |e| {
            if !e.quiet() {
                e.on_enter_review(&task);
            }
        });
    }

    fn on_blocker_done(&self, task_id: &str) {
        let task = task_id.to_string();
        self.call(move |e| {
            if !e.quiet() {
                e.on_blocker_done(&task);
            }
        });
    }

    fn resume(&self, task_id: &str, message: &str, options: Resume) -> impl std::future::Future<Output = ()> + Send {
        let (task, message) = (task_id.to_string(), message.to_string());
        let done = self.run(move |e| async move {
            if !e.quiet() {
                let comment_ids = (!options.comment_ids.is_empty()).then_some(options.comment_ids);
                e.resume(&task, &message, ResumeOpts { continuation: false, comment_ids, from_person: options.from_person }).await;
            }
        });
        async move {
            done.await;
        }
    }

    fn deliver_answers(&self, task_id: &str) -> impl std::future::Future<Output = ()> + Send {
        let task = task_id.to_string();
        let done = self.run(move |e| async move {
            if !e.quiet() {
                e.deliver_answers(&task).await;
            }
        });
        async move {
            done.await;
        }
    }

    fn reconcile(&self, boot: bool) -> impl std::future::Future<Output = ()> + Send {
        let done = self.run(move |e| async move {
            if !e.quiet() {
                e.reconcile(boot).await;
            }
        });
        async move {
            done.await;
        }
    }

    fn mark_interrupted(&self, by: &str) -> u32 {
        let by = by.to_string();
        self.call(move |e| e.mark_interrupted(&by)).unwrap_or(0)
    }

    fn admission_preview(&self, project_id: Option<&str>) -> Option<Value> {
        let id = project_id.map(str::to_string);
        self.call(move |e| e.admission_preview(id.as_deref())).flatten()
    }

    fn child_admission_preview(&self) -> Option<Value> {
        self.call(|e| e.child_admission_preview()).flatten()
    }

    fn memory_queue_snapshot(&self) -> Value {
        self.call(|e| e.memory_queue_snapshot()).unwrap_or(Value::Null)
    }

    fn dispatch_work(&self) -> Value {
        self.call(|e| e.dispatch_work()).unwrap_or(Value::Null)
    }

    fn heat_holds(&self) -> bool {
        self.call(|e| e.core.heat_gate.borrow().holds_queue).unwrap_or(false)
    }

    fn sample_card_weight(&self, tree_gb: Option<f64>) {
        self.call(move |e| {
            let cards = e.local_cards_in_flight();
            e.card_weight_sample(tree_gb, cards);
        });
    }

    fn start_anyway(&self, project_id: &str, task_id: &str) -> impl std::future::Future<Output = StartAnyway> + Send {
        let (project, task) = (project_id.to_string(), task_id.to_string());
        let answer = self.run(move |e| async move {
            if e.quiet() {
                return StartAnyway { ok: false, code: Some("quiet".into()) };
            }
            e.start_anyway(&project, &task).await
        });
        async move { answer.await.unwrap_or(StartAnyway { ok: false, code: None }) }
    }

    fn shutdown(&self) {
        self.call(|e| e.shutdown());
    }

    fn is_in_flight(&self, task_id: &str) -> bool {
        let task = task_id.to_string();
        self.call(move |e| e.core.in_flight.borrow().contains_key(&task)).unwrap_or(false)
    }

    fn reassign_from_forbidden(&self, task: &Task, dispatch_model: Option<&str>) -> bool {
        let (task, model) = (task.clone(), dispatch_model.map(str::to_string));
        self.call(move |e| e.reassign_from_forbidden(&task, model.as_deref())).unwrap_or(false)
    }

    fn emit_task(&self, task: &Task) {
        let task = task.clone();
        self.call(move |e| e.emit(&task));
    }

    fn busy_count(&self) -> usize {
        self.call(|e| e.local_turns()).unwrap_or(0)
    }

    fn busy_ids(&self) -> Vec<String> {
        self.call(|e| e.core.in_flight.borrow().keys().cloned().collect()).unwrap_or_default()
    }

    fn node_status(&self) -> Vec<Value> {
        self.call(|e| e.node_status()).unwrap_or_default()
    }

    fn busy_session_keys(&self) -> Vec<String> {
        self.call(|e| e.sessions_in_flight()).unwrap_or_default()
    }

    fn busy_turns(&self) -> Vec<Run> {
        self.call(|e| e.busy_turns()).unwrap_or_default()
    }

    fn node_run_doing(&self, task_id: &str) -> Option<Value> {
        let id = task_id.to_string();
        self.call(move |e| e.node_run_doing(&id)).unwrap_or_default()
    }

    fn node_runs_on(&self, machine_id: &str) -> Vec<Run> {
        let id = machine_id.to_string();
        self.call(move |e| e.node_runs_on(&id)).unwrap_or_default()
    }

    fn node_launches_in_flight(&self) -> Vec<Run> {
        self.call(|e| e.node_launches_in_flight()).unwrap_or_default()
    }

    fn park_node_run(&self, task_id: &str, note: &str) -> impl std::future::Future<Output = Option<bool>> + Send {
        let (task, note) = (task_id.to_string(), note.to_string());
        let answer = self.run(move |e| async move { e.park_node_run(&task, &note).await });
        async move { answer.await.flatten() }
    }

    fn drain(&self, reason: &str) {
        let reason = reason.to_string();
        self.call(move |e| e.drain(&reason));
    }

    fn undrain(&self, reason: &str) {
        let reason = reason.to_string();
        self.call(move |e| e.undrain(&reason));
    }

    fn revoke_delegated_capability(&self, capability_id: &str) -> impl std::future::Future<Output = Result<usize, String>> + Send {
        let id = capability_id.to_string();
        let answer = self.run(move |e| async move { e.revoke_delegated_capability(&id).await });
        async move { answer.await.unwrap_or_else(|| Err("delegated runs not stopped, the dispatcher did not answer".into())) }
    }
}
