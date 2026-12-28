//! The `FreezerWorld` of the server without Bun and its ten second beat
//! (`boot/governor.ts`): the swap freezer of `server-system-around` over this
//! machine's process table and the sessions of the neighbours. The CPU governor
//! asks the same world which commands of the agents it may pause.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_agents_around::api::{FileLedgerIo, LedgerBatch, LedgerPidRef, LedgerTree, SwapFreezeLedger};
use topics_server_agents_around::agents::native_command_registry::NativeCommandEntry;
use topics_server_attention::api::{AttentionStore, SystemNotices};
use topics_server_attention::ports::NoticeLog;
use topics_server_chat::api::TurnLedger;
use topics_server_claude_code::api::SessionTracker;
use topics_server_claude_code::session::tracker::Tracker;
use topics_server_core::js::now_ms;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{dirs, js};
use topics_server_db::{notification_log::update_notification_by_dedupe_key, SystemEnv};
use topics_server_dispatcher::engine::Handle as Dispatcher;
use topics_server_fleet::nodes::mem_signal::{self, MemSignal};
use topics_server_metering::api::Fleet;
use topics_server_metering::machine::fleet::{proc_footprint_kb, proc_resident_kb};
use topics_server_metering::machine::governor::FreezableRun;
use topics_server_native_agent::host::NativeAgent;
use topics_server_shared::server::swap_freeze_hold::{FreezerFacade, SwapFreezeHold};
use topics_server_system_around::processes::agent_tool_children::{
    parse_process_table, AgentSessionRef, BackgroundBashRecord, GuardRoles, NativeCommandRef, PsRow, ToolRoot, ToolRootKind,
};
use topics_server_system_around::processes::ports::{
    FreezerProcesses, FreezerWorld, HeldMemory, LedgerBatch as GroupBatch, LedgerPidRef as PidRef, LedgerPort, LedgerTreeHead, MemSignalPort,
    SwapVerdict,
};
use topics_server_system_around::processes::probes::{self, capture_with_deadline, XpcAttribution};
use crate::wire::review::SwapBeat;
use topics_server_system_around::processes::swap_freeze::{one_line, Brake, FreezeEvent, SwapFreezeView, SwapFreezer};
use topics_server_tasks::AddCommentArgs;
use topics_server_terminals::live::Terminals;

use crate::wire::claude_code::HookBashRecords;
use crate::wire::review::ChecksGate;
use crate::wire::tasks::Board;
use crate::App;

const BEAT: Duration = Duration::from_secs(10);
const PS_DEADLINE_MS: u64 = 4_000;
const LSOF_DEADLINE_MS: u64 = 4_000;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// ---- the ledger, one per process: the governor writes it too ----

type Ledger = SwapFreezeLedger<FileLedgerIo<fn(&str)>>;

fn ledger_log(line: &str) {
    eprintln!("{line}");
}

/// `.state/swap-freeze.json`. Two readers of one file would overwrite each other.
#[derive(Default)]
pub(crate) struct SwapLedger(Mutex<Option<Ledger>>);

impl SwapLedger {
    /// Read from the disk at the first use, after the boot thaw has run.
    pub(crate) fn with<T>(&self, app: &App, step: impl FnOnce(&mut Ledger) -> T) -> T {
        let mut held = lock(&self.0);
        step(held.get_or_insert_with(|| {
            let path: PathBuf = dirs::state_dir(&app.root).join(".state").join("swap-freeze.json");
            SwapFreezeLedger::new(FileLedgerIo { path, log: ledger_log as fn(&str) })
        }))
    }
}

// ---- what of the machine a test replaces ----

/// The readings only macOS gives: elsewhere there is no footprint and `lsof`
/// lives somewhere else, so nothing is ever a candidate.
#[derive(Clone, Copy)]
pub(crate) struct Probes {
    pub footprint_kb: fn(i64) -> Option<f64>,
    pub outside_peers: fn(&[i64]) -> Option<Vec<i64>>,
}

fn outside_peers(pids: &[i64]) -> Option<Vec<i64>> {
    let rows = probes::established_peers(LSOF_DEADLINE_MS)?;
    Some(probes::outside_peers_of(&rows, &pids.iter().copied().collect::<HashSet<_>>()))
}

impl Default for Probes {
    fn default() -> Self {
        Probes { footprint_kb: proc_footprint_kb, outside_peers }
    }
}

// ---- the service ----

/// What the world keeps between two beats.
#[derive(Default)]
struct Memory {
    /// Where a frozen background shell writes, captured while it was readable.
    outputs: HashMap<i64, String>,
    xpc: XpcAttribution,
    notices: SystemNotices,
}

pub(crate) struct Freezer {
    app: Weak<App>,
    probes: Probes,
    state: Mutex<(SwapFreezer, Memory)>,
    /// The views of the last beat, for who asks while one is running.
    views: Mutex<Vec<Value>>,
}

/// A command the CPU governor may pause, with its native deadline if it has one.
fn freezable_run(root: &ToolRoot, started_at: i64, native: Option<NativeCommandEntry>) -> FreezableRun {
    let (on_freeze, on_thaw) = match native {
        Some(entry) => {
            let frozen_at = Arc::new(Mutex::new(None::<i64>));
            let (at, stop) = (frozen_at.clone(), entry.on_freeze.clone());
            let thaw = entry.on_thaw.clone();
            (
                Some(Arc::new(move || {
                    *lock(&at) = Some(now_ms());
                    stop();
                }) as Arc<dyn Fn() + Send + Sync>),
                Some(Arc::new(move || thaw(lock(&frozen_at).take().map_or(0.0, |at| (now_ms() - at) as f64))) as Arc<dyn Fn() + Send + Sync>),
            )
        }
        None => (None, None),
    };
    FreezableRun {
        id: format!("cmd:{}", root.pid),
        pid: root.pid as i32,
        name: one_line(&root.command, 60),
        task_id: root.task_id.clone(),
        started_at: started_at as f64,
        tree_kb: None,
        queued: false,
        on_freeze,
        on_thaw,
    }
}

impl Freezer {
    pub(crate) fn new(app: &Arc<App>, probes: Probes) -> Self {
        Freezer { app: Arc::downgrade(app), probes, state: Mutex::new((SwapFreezer::new(), Memory::default())), views: Mutex::default() }
    }

    /// One call on the freezer with the world around it, then what it announced
    /// goes to the windows. Blocking: it runs `ps` and `lsof`.
    fn with<T>(&self, call: impl FnOnce(&mut SwapFreezer, &mut World) -> T) -> Option<T> {
        let app = self.app.upgrade()?;
        let mut state = lock(&self.state);
        let (freezer, memory) = &mut *state;
        let mut world = World { app: &app, probes: self.probes, memory, table: Vec::new(), announced: false };
        let answer = call(freezer, &mut world);
        if world.announced {
            *lock(&self.views) = freezer.views().iter().filter_map(|v| serde_json::to_value(v).ok()).collect();
            drop(state);
            if let Some(hold) = app.services.find::<SwapFreezeHold>() {
                hold.announce_swap_freeze();
            }
        }
        Some(answer)
    }

    /// `agentCommandsForGovernor`: the background and native commands of the
    /// agents that are safe to stop. Their card's clock is the governor's to hold.
    pub(crate) fn agent_commands(&self) -> Vec<FreezableRun> {
        self.with(|freezer, world| {
            let commands = freezer.freezable_commands(world);
            // What the heat ladder holds stopped is not offered: another brake's thaw would resume it.
            let held = crate::wire::metering::heat::service(world.app).map(|heat| heat.paused_ids()).unwrap_or_default();
            commands
                .into_iter()
                .filter(|c| !held.contains(&format!("cmd:{}", c.root.pid)))
                .map(|c| {
                    let native = (c.root.kind == ToolRootKind::Native).then(|| world.native(c.root.pid)).flatten();
                    freezable_run(&c.root, c.started_at, native)
                })
                .collect()
        })
        .unwrap_or_default()
    }

    /// The same screen for a tree that is not one of the commands (a detached job).
    pub(crate) fn stoppable(&self, pid: i64) -> bool {
        self.with(|freezer, world| freezer.stoppable(world, pid)).unwrap_or(false)
    }

    /// One beat of the memory freezer. It acts only after the check brake had
    /// nothing to interrupt, so it is told what that brake just did.
    pub(crate) fn tick(&self, swap: &SwapVerdict, held: &HeldMemory, brake: &Brake) {
        self.with(|freezer, world| freezer.tick(world, swap, held, brake));
    }

    fn read<T>(&self, ask: impl FnOnce(&SwapFreezer) -> T) -> T {
        ask(&lock(&self.state).0)
    }
}

struct Facade(Arc<Freezer>);

impl FreezerFacade for Facade {
    fn views(&self) -> Result<Vec<Value>, String> {
        Ok(lock(&self.0.views).clone())
    }
    fn frozen_count(&self) -> Result<f64, String> {
        Ok(self.0.read(|f| f.frozen_count() as f64))
    }
    fn is_hold(&self, session_key: &str) -> Result<bool, String> {
        Ok(self.0.read(|f| f.is_hold(session_key)))
    }
    fn frozen_ms_since(&self, session_key: &str, since: f64) -> Result<f64, String> {
        Ok(self.0.read(|f| f.frozen_ms_since(session_key, since as i64, now_ms()) as f64))
    }
    fn release(&self, session_key: &str) -> Result<(), String> {
        self.0.with(|freezer, world| freezer.release(world, session_key)).ok_or_else(|| "the server is closing".into())
    }
}

// ---- the world ----

struct World<'a> {
    app: &'a Arc<App>,
    probes: Probes,
    memory: &'a mut Memory,
    /// The last table read, for the command of a pid.
    table: Vec<PsRow>,
    announced: bool,
}

/// `ps` in the C locale; `None` means it did not answer, never "nothing".
fn ps(args: &[&str]) -> Option<String> {
    let argv: Vec<&str> = std::iter::once("/bin/ps").chain(args.iter().copied()).collect();
    capture_with_deadline(&argv, PS_DEADLINE_MS, &[("LC_ALL", "C")]).map(|c| c.text)
}

/// `pid -> column` of `ps -o pid=,<column>= -p <pids>`.
fn ps_column(column: &str, pids: &[i64]) -> Option<Vec<(i64, String)>> {
    if pids.is_empty() {
        return Some(Vec::new());
    }
    let list = pids.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
    let text = ps(&["-o", &format!("pid=,{column}="), "-p", &list])?;
    let line = |l: &str| {
        let (pid, value) = l.trim().split_once(char::is_whitespace)?;
        Some((pid.parse().ok()?, value.trim().to_string()))
    };
    Some(text.lines().filter_map(line).collect())
}

fn fleet_verdict(v: &SwapVerdict) -> mem_signal::SwapVerdict {
    mem_signal::SwapVerdict {
        sustained: v.sustained,
        pages_read_back_per_s: v.pages_read_back_per_s,
        debt_gb_per_min: v.debt_gb_per_min,
        swap_pct: v.swap_pct,
        covered_ms: 0.0,
    }
}

impl World<'_> {
    fn natives_now(&self) -> Vec<NativeCommandEntry> {
        self.app.services.find::<NativeAgent>().map_or_else(Vec::new, |agent| lock(&agent.commands.0).list())
    }

    fn native(&self, pid: i64) -> Option<NativeCommandEntry> {
        self.natives_now().into_iter().find(|c| c.pid == pid)
    }

    /// The chat of a session and the card it works on.
    fn places(&self, session_key: &str) -> (Option<String>, Option<String>) {
        let key = session_key.to_string();
        let prefix = key.strip_prefix("topic:").unwrap_or(&key).to_string();
        self.app
            .ctx
            .db
            .read_blocking(move |db| {
                let topic = db.query_row("SELECT id FROM topics WHERE session_key = ?", [&key], |r| r.get::<_, String>(0)).optional()?;
                let card = if prefix.is_empty() {
                    None
                } else {
                    db.query_row(
                        "SELECT id FROM tasks WHERE assigned_topic_id LIKE ? AND status IN ('in_progress','review') LIMIT 1",
                        [format!("{prefix}%")],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()?
                };
                Ok((topic, card))
            })
            .unwrap_or_default()
    }

    /// `(session key, pid, pane id, its chat, its CLI session)` of every agent
    /// with a CLI alive: panes first, then the chats.
    fn agents(&self) -> Vec<(String, i64, Option<String>, Option<String>, Option<String>)> {
        let mut found = Vec::new();
        let mut seen = HashSet::new();
        if let Some(terminals) = self.app.services.find::<Terminals>() {
            for pane in terminals.agent_cli_pids() {
                let (Some(id), Some(pid)) = (pane["sessionId"].as_str(), pane["pid"].as_i64()) else { continue };
                seen.insert(id.to_string());
                let text = |name: &str| pane[name].as_str().map(str::to_string);
                found.push((id.to_string(), pid, Some(id.to_string()), text("topicId"), text("claudeSessionId")));
            }
        }
        let tracker = self.app.services.find::<Tracker>();
        for (key, pid) in topics_server_providers::core::procs::list_session_cli_pids() {
            if key.is_empty() || pid == 0 || seen.contains(&key) {
                continue;
            }
            let claude = tracker.as_ref().and_then(|t| t.get_session_by_key(&key)).map(|s| s.claude_session_id);
            found.push((key, i64::from(pid), None, None, claude));
        }
        found
    }
}

impl FreezerProcesses for World<'_> {
    fn process_table(&mut self) -> Option<Vec<PsRow>> {
        let table = parse_process_table(&ps(&["-axo", "pid=,ppid=,pgid=,time=,command=", "-ww"])?);
        self.table = table.clone();
        Some(table)
    }
    fn footprint_kb(&mut self, pid: i64) -> Option<f64> {
        (self.probes.footprint_kb)(pid)
    }
    fn resident_kb(&mut self, pid: i64) -> Option<f64> {
        proc_resident_kb(pid)
    }
    fn lstart_of(&mut self, pids: &[i64]) -> Option<HashMap<i64, String>> {
        Some(ps_column("lstart", pids)?.into_iter().collect())
    }
    fn stat_of(&mut self, pids: &[i64]) -> Option<BTreeMap<i64, String>> {
        Some(ps_column("stat", pids)?.into_iter().collect())
    }
    fn signal(&mut self, pid: i64, stop: bool) {
        // 0, 1 and -1 would reach a whole group or init.
        if pid.unsigned_abs() <= 1 {
            return;
        }
        let flag = if stop { "-STOP" } else { "-CONT" };
        let _ = std::process::Command::new("kill").args([flag, "--", &pid.to_string()]).stderr(std::process::Stdio::null()).status();
    }
    fn xpc_service_pids(&mut self, app_pid: i64, app_command: &str, table: &[PsRow]) -> Vec<i64> {
        let command_of = |pid: i64| table.iter().find(|r| r.pid == pid).map(|r| r.command.clone());
        self.memory.xpc.service_pids_of(app_pid, app_command, now_ms(), &mut |pid| probes::print_pid_domain(pid, PS_DEADLINE_MS), &command_of)
    }
    fn outside_peers(&mut self, pids: &[i64]) -> Option<Vec<i64>> {
        (self.probes.outside_peers)(pids)
    }
}

impl World<'_> {
    fn ledger<T>(&self, step: impl FnOnce(&mut Ledger) -> T) -> Option<T> {
        Some(self.app.services.find::<SwapLedger>()?.with(self.app, step))
    }
}

fn pid_ref(r: &PidRef) -> LedgerPidRef {
    LedgerPidRef { pid: r.pid, lstart: r.lstart.clone() }
}

impl LedgerPort for World<'_> {
    fn begin(&mut self, tree: LedgerTreeHead) {
        let tree = LedgerTree { tree_id: tree.tree_id, session_key: tree.session_key, frozen_at: tree.frozen_at as f64, root: pid_ref(&tree.root) };
        self.ledger(|ledger| ledger.begin(tree));
    }
    fn add_batch(&mut self, tree_id: &str, batch: GroupBatch) {
        let batch = LedgerBatch {
            groups: batch.groups.into_iter().map(|g| (g.pgid, g.leader_lstart)).collect(),
            pids: batch.pids.iter().map(pid_ref).collect(),
        };
        if let Some(Err(error)) = self.ledger(|ledger| ledger.add_batch(tree_id, &batch)) {
            eprintln!("{error}");
        }
    }
    fn release(&mut self, tree_id: &str) {
        self.ledger(|ledger| ledger.release(tree_id));
    }
    fn freeze_count(&mut self, root: &PidRef) -> i64 {
        self.ledger(|ledger| ledger.freeze_count(&pid_ref(root)) as i64).unwrap_or(0)
    }
    fn bump_count(&mut self, root: &PidRef, at: i64) -> i64 {
        self.ledger(|ledger| ledger.bump_count(&pid_ref(root), at as f64) as i64).unwrap_or(1)
    }
    fn prune_counts(&mut self, alive: &dyn Fn(i64) -> bool) {
        self.ledger(|ledger| ledger.prune_counts(|r| alive(r.pid)));
    }
}

impl MemSignalPort for World<'_> {
    fn signed(&self, n: Option<f64>) -> String {
        mem_signal::signed(n, 1)
    }
    fn swap_signs(&self, verdict: &SwapVerdict) -> String {
        mem_signal::swap_signs(&fleet_verdict(verdict))
    }
    fn swap_reason_it(&self, verdict: &SwapVerdict) -> String {
        mem_signal::swap_reason_it(&fleet_verdict(verdict))
    }
}

/// The notice of a cycle is rewritten in place when its row is already there.
struct Log<'a>(&'a App);

impl NoticeLog for Log<'_> {
    fn update_by_dedupe_key(&self, dedupe_key: &str, title: &str, body: Option<&str>) -> bool {
        self.0.ctx.db.write_blocking(|c| Ok(update_notification_by_dedupe_key(c, &SystemEnv, dedupe_key, title, body))).unwrap_or(false)
    }
}

impl FreezerWorld for World<'_> {
    fn now(&self) -> i64 {
        now_ms()
    }

    fn sessions(&self) -> Vec<AgentSessionRef> {
        let records = self.app.services.find::<HookBashRecords>();
        self.agents()
            .into_iter()
            .map(|(session_key, cli_pid, terminal_id, pane_topic, claude)| {
                let (topic, task_id) = self.places(&session_key);
                let (background_bash, foreground_bash) = match (&records, &claude) {
                    (Some(records), Some(sid)) => {
                        let held = lock(&records.0);
                        let background = held.background_for(sid).into_iter();
                        (background.map(|b| BackgroundBashRecord { command: b.command, started_at: b.started_at as i64 }).collect(), held.foreground_for(sid))
                    }
                    _ => (Vec::new(), Vec::new()),
                };
                AgentSessionRef { session_key, cli_pid, topic_id: pane_topic.or(topic), terminal_id, task_id, background_bash, foreground_bash }
            })
            .collect()
    }

    fn natives(&self) -> Vec<NativeCommandRef> {
        self.natives_now()
            .into_iter()
            .map(|c| {
                let (topic_id, task_id) = self.places(&c.session_key);
                NativeCommandRef { session_key: c.session_key, pid: c.pid, command: c.command, topic_id, terminal_id: None, task_id }
            })
            .collect()
    }

    /// The server, the CLIs of the agents and the sidecars, the latter found on
    /// the table by the socket paths they registered themselves with.
    fn guard_roles(&self, rows: &[PsRow]) -> GuardRoles {
        let server_pid = i64::from(std::process::id());
        let paths = self.app.services.find::<Fleet>().map_or_else(Vec::new, |fleet| fleet.socket_paths());
        let sidecar_pids =
            rows.iter().filter(|r| r.pid != server_pid && paths.iter().any(|p| r.command.contains(p.as_str()))).map(|r| r.pid).collect();
        let cli_pids = self.agents().into_iter().map(|a| a.1).collect();
        GuardRoles { server_pid, sidecar_pids, cli_pids, native_root_pids: Vec::new() }
    }

    fn log(&mut self, line: String) {
        eprintln!("{line}");
    }

    /// Turns open plus check runs; `None` without the ledger of the turns.
    fn our_work_in_flight(&self) -> Option<usize> {
        let turns = lock(&*self.app.services.find::<Mutex<TurnLedger>>()?).snapshot().open.len();
        Some(turns + self.app.services.find::<ChecksGate>().map_or(0, |gate| gate.running_count()))
    }

    /// Written behind: a beat may be asked from a thread that must not block.
    fn note(&mut self, task_id: &str, text: &str) {
        let Some(board) = self.app.services.find::<Board>() else { return };
        let args = AddCommentArgs {
            task_id: task_id.to_string(),
            author: "system".to_string(),
            content: text.to_string(),
            kind: Some("service".to_string()),
            ..Default::default()
        };
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => drop(runtime.spawn_blocking(move || {
                if let Err(error) = board.write(move |svc| svc.add_comment(&args)) {
                    eprintln!("[freeze] note not written: {error}");
                }
            })),
            Err(_) => eprintln!("[freeze] note not written: no runtime"),
        }
    }

    /// A fact about the machine, not about the chat that owns the command: one
    /// system row per freeze cycle, the thaw rewriting the freeze's row.
    fn announce(&mut self, event: FreezeEvent) {
        self.announced = true;
        let Some(store) = self.app.services.find::<Mutex<AttentionStore>>() else { return };
        let key = |view: &SwapFreezeView| format!("swap-freeze:{}", view.id);
        let log = Log(self.app);
        match &event {
            FreezeEvent::Frozen { view } => self.memory.notices.open_cycle(
                &mut lock(&store),
                &log,
                &key(view),
                &format!("Congelato: {}", view.command), // allow-italian: notification history is written in Italian, as in Bun
                Some(&format!("Il Mac e' in swap: il comando tiene {:.1} GB e riprende entro 10 minuti.", view.footprint_gb)), // allow-italian: same row
                js::now_ms(),
            ),
            FreezeEvent::Thawed { view, reason, frozen_ms } => self.memory.notices.close_cycle(
                &mut lock(&store),
                &log,
                &key(view),
                &format!("Congelato e ripreso: {}", view.command), // allow-italian: same row
                Some(&format!("Ripreso dopo {} s ({reason}).", (*frozen_ms as f64 / 1000.0).round())), // allow-italian: same row
                js::now_ms(),
            ),
        }
    }

    fn on_freeze_tree(&mut self, root: &ToolRoot) {
        if let (Some(task), Some(dispatcher)) = (&root.task_id, self.app.services.find::<Dispatcher>()) {
            dispatcher.work_frozen(task, &format!("swap:{}", root.pid));
        }
        if root.kind == ToolRootKind::Native {
            if let Some(command) = self.native(root.pid) {
                (command.on_freeze)();
            }
        } else if let Some(path) = probes::stdout_file_of(root.pid, LSOF_DEADLINE_MS) {
            // The agent is told through the file its own `BashOutput` reads, and
            // the path has to be resolved while the shell is there to be asked.
            self.memory.outputs.insert(root.pid, path);
        }
    }

    fn on_thaw_tree(&mut self, root: &ToolRoot, frozen_ms: i64) {
        if let (Some(task), Some(dispatcher)) = (&root.task_id, self.app.services.find::<Dispatcher>()) {
            dispatcher.work_thawed(task, &format!("swap:{}", root.pid));
        }
        if root.kind == ToolRootKind::Native {
            if let Some(command) = self.native(root.pid) {
                (command.on_thaw)(frozen_ms as f64);
            }
        } else if let Some(path) = self.memory.outputs.remove(&root.pid) {
            probes::append_frozen_note(std::path::Path::new(&path), frozen_ms);
        }
    }
}

// ---- install and start ----

pub(super) fn install(app: &Arc<App>) {
    app.services.put(Arc::new(SwapLedger::default()));
    let freezer = Arc::new(Freezer::new(app, Probes::default()));
    let hold = Arc::new(SwapFreezeHold::default());
    hold.set_active_swap_freezer(Some(Arc::new(Facade(freezer.clone()))));
    let (events, asked) = (app.ctx.events.clone(), Arc::downgrade(&hold));
    hold.set_swap_freeze_broadcast(Some(Arc::new(move |views| {
        if asked.upgrade().is_some() {
            events.publish(json!({ "type": "swap-freeze:state", "views": views }));
        }
        Ok(())
    })));
    app.services.put(hold);
    app.services.put(freezer);
}

/// The check brake first: what it did decides whether the freezer acts.
fn beat_once(freezer: &Freezer, checks: Option<&mut SwapBeat>) -> Brake {
    let Some(checks) = checks else { return Brake { interrupted: false, skipped: Some("noHeavyRun".into()) } };
    let did = checks.tick(freezer.read(SwapFreezer::last_action_at));
    Brake { interrupted: did.interrupted, skipped: did.skipped.map(|why| why.as_str().to_string()) }
}

/// The memory samples are taken by the capacity beat; here they are only read.
pub(super) fn start(app: &Arc<App>) {
    let (freezer, weak) = (app.services.get::<Freezer>(), Arc::downgrade(app));
    tokio::spawn(async move {
        let mut beat = tokio::time::interval(BEAT);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        beat.tick().await;
        let mut checks = weak.upgrade().and_then(|app| SwapBeat::new(&app));
        loop {
            beat.tick().await;
            let Some(signal) = weak.upgrade().and_then(|app| app.services.find::<MemSignal>()) else { return };
            let (swap, held) = (signal.swap(), signal.held());
            let swap = SwapVerdict {
                sustained: swap.sustained,
                pages_read_back_per_s: swap.pages_read_back_per_s,
                debt_gb_per_min: swap.debt_gb_per_min,
                swap_pct: swap.swap_pct,
            };
            let (freezer, held) = (freezer.clone(), HeldMemory { held_gb: held.held_gb });
            let done = tokio::task::spawn_blocking(move || {
                let brake = beat_once(&freezer, checks.as_mut());
                freezer.tick(&swap, &held, &brake);
                checks
            });
            checks = match done.await {
                Ok(checks) => checks,
                Err(error) => {
                    eprintln!("[freeze] tick failed: {error}");
                    weak.upgrade().and_then(|app| SwapBeat::new(&app))
                }
            };
        }
    });
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::process::CommandExt;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use topics_server_native_agent::ports::{CommandRegistry, NativeCommand};

    use super::*;

    struct Scratch(PathBuf);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn built(name: &str) -> (Scratch, Arc<App>) {
        let at = Scratch(std::env::temp_dir().join(format!("topics-freezer-{name}-{}", std::process::id())));
        std::fs::create_dir_all(&at.0).unwrap();
        built_in(at)
    }

    fn built_in(at: Scratch) -> (Scratch, Arc<App>) {
        let data = at.0.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = topics_server_core::Ctx {
            db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
            home: at.0.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        let app = App::build(ctx, at.0.clone(), 1);
        (at, app)
    }

    /// A command of an agent that keeps a core busy, in a group of its own, as
    /// the native engine starts it; with how often it was stopped and let go.
    struct Busy {
        child: std::process::Child,
        stopped: Arc<AtomicUsize>,
        let_go: Arc<AtomicUsize>,
        forget: Option<Box<dyn FnOnce() + Send>>,
    }

    impl Busy {
        fn start(app: &App, session_key: &str) -> Busy {
            let script = "while :; do :; done";
            let child = std::process::Command::new("/bin/sh").args(["-c", script]).process_group(0).spawn().unwrap();
            let (stopped, let_go) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
            let (a, b) = (stopped.clone(), let_go.clone());
            let forget = app.services.get::<NativeAgent>().commands.register(NativeCommand {
                session_key: session_key.into(),
                pid: child.id(),
                command: script.into(),
                started_at: now_ms(),
                on_freeze: Box::new(move || drop(a.fetch_add(1, Ordering::SeqCst))),
                on_thaw: Box::new(move |_| drop(b.fetch_add(1, Ordering::SeqCst))),
            });
            Busy { child, stopped, let_go, forget: Some(forget) }
        }

        fn state(&self) -> String {
            let pid = i64::from(self.child.id());
            ps_column("stat", &[pid]).and_then(|rows| rows.into_iter().next()).map_or_else(String::new, |row| row.1)
        }
    }

    impl Drop for Busy {
        fn drop(&mut self) {
            if let Some(forget) = self.forget.take() {
                forget();
            }
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    /// Two readings only macOS gives: two gigabytes each, nobody connected.
    fn probes() -> Probes {
        Probes { footprint_kb: |_| Some(2.0 * 1024.0 * 1024.0), outside_peers: |_| Some(Vec::new()) }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_governor_is_given_the_commands_of_the_agents() {
        let (_at, app) = built("commands");
        let busy = Busy::start(&app, "topic:t");
        let freezer = Freezer::new(&app, probes());
        let runs = freezer.agent_commands();
        let run = runs.iter().find(|r| r.pid == busy.child.id() as i32).expect("the command is not offered");
        assert_eq!(run.id, format!("cmd:{}", busy.child.id()));
        // The governor's stop holds the command's own deadline and re-arms it.
        (run.on_freeze.as_ref().unwrap())();
        (run.on_thaw.as_ref().unwrap())();
        assert_eq!((busy.stopped.load(Ordering::SeqCst), busy.let_go.load(Ordering::SeqCst)), (1, 1));
    }

    async fn until(what: impl Fn() -> bool) -> bool {
        for _ in 0..200 {
            if what() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        false
    }

    /// Under sustained swap one command of an agent is stopped for real, under
    /// the name of its card, and goes on when the freezer lets go.
    #[tokio::test(flavor = "multi_thread")]
    async fn swap_stops_the_command_of_a_card_until_it_is_released() {
        let (_at, app) = built("swap");
        app.ctx
            .db
            .write(|db| {
                db.execute_batch(
                    "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('t', 'n', 'n', 'topic:t', 'x', 'x');
                     INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at)
                     VALUES ('c', 'p', 'x', 'in_progress', 't', 'x', 'x');",
                )
            })
            .await
            .unwrap();
        // Two, or the freezer keeps the only work in flight running. The younger
        // one, of the card, is the one it picks.
        let other = Busy::start(&app, "topic:u");
        tokio::time::sleep(Duration::from_millis(1_200)).await;
        let of_card = Busy::start(&app, "topic:t");
        let freezer = Arc::new(Freezer::new(&app, probes()));
        let swap = SwapVerdict { sustained: true, pages_read_back_per_s: Some(500.0), debt_gb_per_min: Some(1.0), swap_pct: None };
        let held = HeldMemory { held_gb: Some(0.0) };
        // The first beat is the base the CPU of the second is measured on.
        freezer.tick(&swap, &held, &Brake { interrupted: false, skipped: Some("noHeavyRun".into()) });
        tokio::time::sleep(Duration::from_millis(2_500)).await;
        freezer.tick(&swap, &held, &Brake { interrupted: false, skipped: Some("noHeavyRun".into()) });

        assert!(of_card.state().starts_with('T'), "not stopped: {:?}", of_card.state());
        assert!(!other.state().starts_with('T'));
        assert_eq!(of_card.stopped.load(Ordering::SeqCst), 1);
        // The freeze names the card: the clock the dispatcher is asked to hold.
        assert_eq!(lock(&freezer.views).iter().map(|v| v["taskId"].clone()).collect::<Vec<_>>(), [json!("c")]);

        freezer.with(|f, world| f.release(world, "topic:t"));
        assert!(until(|| !of_card.state().starts_with('T')).await, "still stopped");
        assert_eq!(of_card.let_go.load(Ordering::SeqCst), 1);
        assert!(lock(&freezer.views).is_empty());
    }

    /// A beat holds the freezer's state, and a sub-agent being parked waits for it
    /// with the turn the dispatcher may be waiting for: the beat tells the
    /// dispatcher what it stopped and ends, however busy the dispatcher is.
    ///
    /// @covers RUSTSRV-10
    #[tokio::test(flavor = "multi_thread")]
    async fn a_beat_does_not_wait_for_a_busy_dispatcher() {
        let (_at, app) = built("busy-dispatcher");
        let dispatcher = Arc::new(Dispatcher::spawn(Arc::new(crate::wire::dispatcher::DispatcherHost { app: app.clone() })).unwrap());
        app.services.put(dispatcher.clone());
        let (go_on, wait) = std::sync::mpsc::channel::<()>();
        // Gives up by itself: the old wait fails here instead of hanging.
        let busy = dispatcher.run(move |_| async move { wait.recv_timeout(Duration::from_secs(5)).is_ok() });
        let root = ToolRoot {
            kind: ToolRootKind::Native,
            pid: -1,
            pgid: -1,
            session_key: "topic:t".into(),
            command: "x".into(),
            topic_id: None,
            terminal_id: None,
            task_id: Some("c".into()),
            recorded_at: None,
        };
        let freezer = Arc::new(Freezer::new(&app, probes()));
        let beat = freezer.clone();
        let ended = tokio::task::spawn_blocking(move || {
            beat.with(|_, world| {
                world.on_freeze_tree(&root);
                world.on_thaw_tree(&root, 1);
            })
        });
        assert!(ended.await.unwrap().is_some());
        assert!(freezer.state.try_lock().is_ok(), "the beat still holds the state");
        let _ = go_on.send(());
        assert_eq!(busy.await, Some(true), "the beat waited for the dispatcher");
    }

    /// Under sustained swap the beat interrupts the heavy round of checks: the
    /// tree is killed, the delivery counts one interruption, the card says why.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_beat_interrupts_a_heavy_round_of_checks_under_sustained_swap() {
        use topics_server_review::ports::checks::{FreezableRun, RunRegistry};

        let at = Scratch(std::env::temp_dir().join(format!("topics-swap-brake-{}", std::process::id())));
        std::fs::create_dir_all(&at.0).unwrap();
        crate::wire::review::stage_sustained_swap(&at.0);
        let (_scratch, app) = built_in(at);
        let rows = topics_server_core::rusqlite::Connection::open(topics_server_db::database_file_path(&app.ctx.data_dir, false)).unwrap();
        rows.execute_batch("PRAGMA foreign_keys = OFF; INSERT INTO tasks (id, project_id, text, created_at, updated_at) VALUES ('t1','p','x','x','x');").unwrap();
        let mut round = std::process::Command::new("sleep").arg("60").process_group(0).spawn().unwrap();
        let run = FreezableRun { id: "t1:e2e:1".into(), pid: round.id(), name: "e2e".into(), task_id: Some("t1".into()), commit: Some("c1".into()), ..FreezableRun::default() };
        run.set_tree_kb(3_000_000.0);
        app.services.get::<crate::wire::review::ReviewHost>().register_run(Arc::new(run));

        start(&app);

        let brakes = app.services.get::<topics_server_review::api::checks::Brakes>();
        let end = std::time::Instant::now() + BEAT * 3;
        while round.try_wait().unwrap().is_none() && std::time::Instant::now() < end {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let killed = round.try_wait().unwrap().is_some();
        let _ = round.kill();
        assert!(killed, "the check tree is still running");
        assert_eq!(brakes.delivery_interruptions("t1", Some("c1")), 1);
        let note = || rows.query_row("SELECT content FROM task_comments WHERE task_id = 't1'", [], |r| r.get::<_, String>(0));
        assert!(until(|| note().is_ok()).await, "no note on the card");
        assert!(note().unwrap().starts_with("Check interrotti, non rossi"), "{:?}", note()); // allow-italian: the note on the card
    }
}

