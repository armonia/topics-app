//! The machine area: the fleet measure, the budget governor, the job quota, the
//! quota pause sweep and the resume of sessions stopped on the plan limit.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_agents_around::ports::SessionProject;
use topics_server_agents_around::terminals::fleet_summary as summary;
use topics_server_agents_around::terminals::terminal_queries::with_projects;
use topics_server_chat::checks::session_project_map::resolve_session_projects;
use topics_server_core::rusqlite::Connection;
use topics_server_fleet::api::commands::Commands;
use topics_server_native_agent::host::NativeAgent;
use topics_server_core::{dirs, Ctx};
use topics_server_metering::api::{
    set_active_budget_governor, start_external_limit_resume, BudgetGovernor, Fleet, HostSystem, JobQuota, QuotaSweep,
    StoppedSession,
};
use topics_server_metering::machine::fleet::PsRow;
use topics_server_metering::machine::ports::{
    FleetHost, FleetSummaryInput, LimitResumeBoot, LimitResumeHost, ProcessTree, QuotaSweepHost,
};
use topics_server_metering::machine::quota_sweep::{PauseChange, ProjectRow};
use topics_server_metering::money::project_limit;
use topics_server_shared::ports::{LimitContext, ProjectLimits};
use topics_server_shared::services::project_pause::{self, PauseTransition};
use topics_server_terminals::live::Terminals;
use topics_server_chat::turn::turn_gate::HeldTurns;

use super::alerts::Owner;
use super::governor::{Governed, Quota};
use super::host::MeteringWorkspace;
use super::services::MoneyServices;
use super::{boot_timer_delay, e2e, quiet_skip};
use crate::App;

/// The beat the governor and the job quota share with the dispatcher.
const BEAT: Duration = Duration::from_secs(10);

fn now() -> f64 {
    topics_server_core::js::now_ms() as f64
}

struct FleetMachine;

impl FleetHost for FleetMachine {
    fn parse_ps_rows(&self, text: &str) -> Vec<PsRow> {
        summary::parse_ps_rows(text)
            .into_iter()
            .map(|r| PsRow {
                pid: r.pid,
                ppid: r.ppid,
                rss_kb: r.rss_kb,
                cpu: r.cpu,
                cpu_seconds: r.cpu_seconds,
                command: r.command,
                footprint_kb: r.footprint_kb,
            })
            .collect()
    }

    fn summarize(&self, input: FleetSummaryInput<'_>) -> Value {
        let measured = |r: &PsRow| summary::PsRow {
            pid: r.pid,
            ppid: r.ppid,
            rss_kb: r.rss_kb,
            footprint_kb: r.footprint_kb,
            cpu: r.cpu,
            cpu_seconds: r.cpu_seconds,
            command: r.command.clone(),
        };
        let rows: Vec<summary::PsRow> = input.rows.iter().map(measured).collect();
        let text = |v: &Value| v.as_str().map(str::to_string);
        let sessions: Vec<summary::FleetSessionRef> = input
            .sessions
            .iter()
            .map(|s| summary::FleetSessionRef {
                session_id: text(&s["sessionId"]).unwrap_or_default(),
                name: text(&s["name"]).unwrap_or_default(),
                pid: s["pid"].as_i64().unwrap_or(0),
                extra_pids: s["extraPids"].as_array().into_iter().flatten().filter_map(Value::as_i64).collect(),
                topic_id: text(&s["topicId"]),
                cwd: text(&s["cwd"]),
                project_path: text(&s["projectPath"]),
                project_source: match s["projectSource"].as_str() {
                    Some("topic") => Some("topic"),
                    Some("cwd") => Some("cwd"),
                    _ => None,
                },
            })
            .collect();
        let scripts: Vec<summary::FleetScriptRef> = input
            .scripts
            .iter()
            .map(|s| summary::FleetScriptRef { pid: s["pid"].as_i64().unwrap_or(0), children_only: s["childrenOnly"] == Value::Bool(true) })
            .collect();
        let instant = input.instant_cpu.map(|of| {
            let original = input.rows;
            move |r: &summary::PsRow| original.iter().find(|x| x.pid == r.pid).and_then(of)
        });
        let options = summary::FleetOptions {
            instant_cpu: instant.as_ref().map(|f| f as &dyn Fn(&summary::PsRow) -> Option<f64>),
            cpu_cores: input.cores,
            sessions: &sessions,
            scripts: &scripts,
            responsible_of: input.responsible_pid,
            attribution: Some(summary::OtherAttribution { cwd_of: input.cwd_of, project_paths: &input.project_paths }),
        };
        summary::summarize_fleet(&rows, &input.roots, &options)
    }

    fn machine_cores(&self) -> f64 {
        topics_server_fleet::machine::cpu::machine_cores() as f64
    }

    fn machine_cpu_percent(&self) -> Option<f64> {
        topics_server_fleet::machine::cpu::machine_cpu_pct(None)
    }
}

/// `getDescendantPids` with a fresh table. Called from blocking threads.
pub(super) struct Descendants;

impl ProcessTree for Descendants {
    fn descendants(&self, pid: i32) -> Vec<i32> {
        let Ok(pid) = u32::try_from(pid) else { return Vec::new() };
        let found = tokio::runtime::Handle::current().block_on(topics_server_fleet::processes::tree::descendant_pids(pid, true));
        found.into_iter().filter_map(|p| i32::try_from(p).ok()).collect()
    }
}

/// The CLI environment, over `agentBaseEnv`.
struct CliEnv;

impl topics_server_claude_code::ports::provider::AgentEnv for CliEnv {
    fn agent_base_env(&self) -> std::collections::BTreeMap<String, String> {
        topics_server_agents_around::api::agent_base_env(&|name| std::env::var(name).ok())
            .into_iter()
            .filter_map(|(k, v)| v.as_str().map(|v| (k, v.to_string())))
            .collect()
    }

    fn ask_transport_ceiling_ms(&self) -> u64 {
        // `ASK_TRANSPORT_CEILING_MS` of `lib/ask-user-bridge.ts`.
        2_147_483_647
    }
}

struct Resume {
    tracker: Arc<topics_server_claude_code::session::tracker::Tracker>,
}

impl LimitResumeHost for Resume {
    fn usage_limit_until(&self, text: &str, now_ms: f64) -> Option<f64> {
        topics_server_claude_code::provider::usage_limit::parse_claude_usage_limit(text, now_ms as i64).map(|l| l.until_ms as f64)
    }

    fn resume(&self, session: &StoppedSession) -> bool {
        topics_server_metering::machine::limit_resume::resume_with_cli(&self.cli_path(), &self.cli_env(), session)
    }

    fn log(&self, message: &str) {
        println!("[external-limit-resume] {message}");
    }
}

impl LimitResumeBoot for Resume {
    fn known_session_ids(&self) -> Vec<String> {
        use topics_server_claude_code::api::SessionTracker;
        self.tracker.list_sessions().into_iter().map(|s| s.claude_session_id).collect()
    }

    fn cli_path(&self) -> String {
        topics_server_claude_code::provider::cli_launch::resolve_cli_path()
    }

    fn cli_env(&self) -> Vec<(String, String)> {
        topics_server_claude_code::provider::cli_launch::build_safe_env(&CliEnv).into_iter().collect()
    }

    fn quiet_skip(&self, what: &str) -> bool {
        quiet_skip(what)
    }

    fn boot_timer_delay(&self, ms: u64) -> u64 {
        boot_timer_delay(ms)
    }
}

/// The limits as `server-shared`'s pause rules ask for them, out of this crate's book.
pub(super) struct PauseLimits {
    pub(super) money: Arc<MoneyServices>,
    home: PathBuf,
}

impl ProjectLimits for PauseLimits {
    fn limit_context(&self, db: &Connection, now_ms: i64) -> LimitContext {
        let context = self.money.limits().context(db, &MeteringWorkspace::new(db, &self.home), now_ms as f64);
        LimitContext {
            default_value: context.defaults.value,
            default_unit: context.defaults.unit.as_str().into(),
            no_default: context.no_default.into_iter().collect(),
        }
    }

    fn stored_limit(&self, limit_24h_pct: Option<f64>, limit_none: bool) -> Result<Option<f64>, ()> {
        project_limit::stored_limit(limit_24h_pct, f64::from(u8::from(limit_none))).ok_or(())
    }

    fn unit_of_row(&self, row_unit: Option<&str>) -> String {
        project_limit::unit_of_row(row_unit).as_str().into()
    }

    fn resolve_project_limit(&self, project_id: &str, stored: Result<Option<f64>, ()>, ctx: Option<&LimitContext>) -> Option<f64> {
        let context = ctx.map(|c| project_limit::LimitContext {
            defaults: project_limit::LimitDefaults {
                value: c.default_value,
                unit: project_limit::LimitUnit::parse(&c.default_unit).unwrap_or(project_limit::FALLBACK_LIMIT_DEFAULTS.unit),
            },
            no_default: c.no_default.iter().cloned().collect(),
        });
        project_limit::resolve_project_limit(project_id, stored.ok(), context.as_ref())
    }
}

/// The opener of project pauses: the rules are `server-shared`'s.
struct Sweep {
    owner: Owner,
}

impl QuotaSweepHost for Sweep {
    fn project_rows(&self, _db: &Connection, now: f64) -> Result<Option<Vec<ProjectRow>>, String> {
        let Some(reading) = self.owner.limits.money.quota.shared(now) else { return Ok(None) };
        serde_json::from_value(reading.data["projects"].clone()).map(Some).map_err(|e| e.to_string())
    }

    fn note_agent_home(&self, project_id: &str, project_path: Option<&str>) {
        self.owner.limits.money.limits().note_agent_home(project_id, project_path);
    }

    fn reconcile_pause(&self, db: &Connection, project_id: &str, points: Option<f64>, now: f64) -> Result<Option<PauseChange>, String> {
        let limits = self.owner.limits.as_ref();
        let change = project_pause::reconcile_pause(db, limits, project_id, points, now as i64).map_err(|e| e.to_string())?;
        Ok(change.map(|c| match c {
            PauseTransition::Opened => PauseChange::Opened,
            PauseTransition::Closed => PauseChange::Closed,
        }))
    }

    fn is_paused(&self, db: &Connection, project_id: &str) -> Result<bool, String> {
        Ok(project_pause::project_is_paused(db, Some(project_id), now() as i64))
    }

    fn log(&self, message: &str) {
        eprintln!("{message}");
    }

    fn pause_info(&self, project_id: &str, points: Option<f64>) -> Value {
        let limits = self.owner.limits.as_ref();
        let read = self.owner.ctx.db.read_blocking(|db| {
            Ok(project_pause::project_pause_info(db, limits, project_id, points, now() as i64))
        });
        read.ok().and_then(|info| serde_json::to_value(info).ok()).unwrap_or(Value::Null)
    }

    fn broadcast(&self, frame: Value) {
        self.owner.ctx.events.publish(frame);
    }

    /// Announced behind, so never `Some`: the fallback runs there too.
    fn announce_opened(&self, project_id: &str, points: Option<f64>) -> Option<String> {
        self.owner.announce(project_id, points);
        None
    }

    fn deliver_pause_to_owner(&self, project_id: &str, title: &str, text: &str) -> bool {
        self.owner.deliver(project_id, title, text)
    }

    fn record_notice(&self, key: &str, cycle: &str, title: &str, body: &str) {
        self.owner.record_notice(key, cycle, title, body);
    }

    fn resumed(&self, project_id: &str) {
        if let Some(gate) = self.owner.app.upgrade().and_then(|app| app.services.find::<HeldTurns>()) {
            gate.fire_project_resumed(project_id);
        }
    }
}

/// The review machine: the scratch checkouts live under the worktree root.
fn review_system(app: &Arc<App>) -> HostSystem {
    let root = std::env::var("TOPICS_WORKTREES_DIR")
        .ok()
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            let stored = app.ctx.db.read_blocking(|db| {
                db.query_row("SELECT worktree_root FROM app_settings WHERE id = 1", [], |r| r.get::<_, Option<String>>(0))
            });
            stored.ok().flatten().map(PathBuf::from).filter(|p| p.is_absolute())
        })
        .unwrap_or_else(|| dirs::topics_home().join("worktrees"));
    let claude = topics_server_claude_code::provider::cli_launch::resolve_cli_path();
    HostSystem { scratch: root.join("_scratch"), claude: (!claude.is_empty()).then_some(claude) }
}

/// The terminals and the chats that hold processes (`getFleetSessionRefs`), each
/// with its name, its topic and its project: a terminal outside any topic has the
/// folder it runs in.
fn agent_sessions(app: &App) -> Vec<Value> {
    let Some(terminals) = app.services.find::<Terminals>() else { return Vec::new() };
    let chats = topics_server_providers::core::procs::list_session_cli_pids().into_iter().map(|(key, pid)| (key, i64::from(pid))).collect();
    let projects = |keys: &[String]| {
        let found = app.ctx.db.read_blocking(|db| Ok(resolve_session_projects(db, keys))).map_err(|e| e.to_string())?;
        Ok(found.into_iter().map(|(key, p)| (key, SessionProject { topic_id: p.topic_id, project_path: p.project_path })).collect())
    };
    let row = |s: summary::FleetSessionRef| {
        json!({
            "sessionId": s.session_id, "name": s.name, "pid": s.pid, "topicId": s.topic_id,
            "cwd": s.cwd, "projectPath": s.project_path, "projectSource": s.project_source,
        })
    };
    with_projects(terminals.running_sessions(chats), projects).into_iter().map(row).collect()
}

/// What the agents launched, the third axis (`routes/processes-state.ts`): the
/// running commands of the registry, and under every agent CLI and turn host
/// whatever it started. The CLI and the host themselves stay Topics' own.
fn script_roots(app: &App) -> Vec<Value> {
    let commands = app.services.find::<Commands>().map(|c| c.list_running_script_pids()).unwrap_or_default();
    let clis = topics_server_providers::core::procs::list_session_cli_pids().into_values();
    let hosts = app.services.find::<NativeAgent>().map(|a| a.turn_host_pids()).unwrap_or_default();
    let children = clis.chain(hosts).map(|pid| json!({ "pid": pid, "childrenOnly": true }));
    commands.into_iter().map(|pid| json!({ "pid": pid })).chain(children).collect()
}

pub fn install(app: &Arc<App>) {
    let fleet = Arc::new(Fleet::new(Arc::new(FleetMachine)));
    // Foreign processes are pinned on a project by their folder.
    let db = app.ctx.db.clone();
    fleet.register_project_source(move || {
        db.read_blocking(|db| {
            let mut statement = db.prepare("SELECT path FROM projects WHERE archived = 0")?;
            let rows = statement.query_map([], |r| r.get::<_, String>(0))?;
            rows.collect()
        })
        .unwrap_or_default()
    });
    // The trees of the terminals and of the chats.
    let weak = Arc::downgrade(app);
    fleet.register_session_source(move || weak.upgrade().map_or_else(Vec::new, |app| agent_sessions(&app)));
    let weak = Arc::downgrade(app);
    fleet.register_script_source(move || weak.upgrade().map_or_else(Vec::new, |app| script_roots(&app)));
    app.services.put(fleet);
    app.services.put(Arc::new(JobQuota::new(Arc::new(Quota { app: Arc::downgrade(app) }), &app.ctx.home.to_string_lossy())));
    app.services.put(Arc::new(BudgetGovernor::new(Arc::new(Governed::new(app)))));
    app.services.put(Arc::new(review_system(app)));
}

/// A round a minute, the first 45 s after the listen and after the first count.
fn start_sweep(money: Arc<MoneyServices>, ctx: Ctx, sweep: Arc<QuotaSweep>) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(boot_timer_delay(45_000))).await;
        let first = money.clone();
        if let Err(error) = tokio::task::spawn_blocking(move || first.quota.shared_or_wait(now())).await {
            eprintln!("[project-quota] sweep round skipped: {error}");
        }
        let mut beat = tokio::time::interval(Duration::from_secs(60));
        loop {
            beat.tick().await;
            let sweep = sweep.clone();
            let round = ctx.db.write(move |db| {
                sweep.run(db, now());
                Ok(())
            });
            if let Err(error) = round.await {
                eprintln!("[project-quota] sweep round skipped: {error}");
            }
        }
    });
}

fn start_resume(app: &Arc<App>) {
    let asked = std::env::var("TOPICS_RESUME_EXTERNAL_LIMITS").is_ok_and(|v| v == "1");
    if !asked || e2e() {
        return;
    }
    // Without the sessions Topics runs itself, one of them would be resumed twice.
    let Some(tracker) = app.services.find::<topics_server_claude_code::session::tracker::Tracker>() else {
        eprintln!("[external-limit-resume] off: the session tracker was not built");
        return;
    };
    let projects = app.ctx.home.join(".claude").join("projects");
    start_external_limit_resume(dirs::app_data_dir(), projects, Arc::new(Resume { tracker }));
}

fn sweep_host(app: &Arc<App>) -> Sweep {
    let limits = PauseLimits { money: app.services.get::<MoneyServices>(), home: app.ctx.home.clone() };
    let runtime = tokio::runtime::Handle::current();
    Sweep { owner: Owner { app: Arc::downgrade(app), ctx: app.ctx.clone(), limits: Arc::new(limits), runtime } }
}

/// Ends when the first command a brake holds is to go on; never with nobody held.
pub(super) async fn somebody_waited_enough(ms: Option<f64>) {
    match ms {
        Some(ms) => tokio::time::sleep(Duration::from_millis(ms.ceil() as u64)).await,
        None => std::future::pending().await,
    }
}

pub fn start(app: &Arc<App>) {
    if !quiet_skip("project quota sweep (owner alerts)") {
        let sweep = Arc::new(QuotaSweep::new(Arc::new(sweep_host(app))));
        app.services.put(sweep.clone());
        start_sweep(app.services.get::<MoneyServices>(), app.ctx.clone(), sweep);
    }
    start_resume(app);

    let governor = app.services.get::<BudgetGovernor>();
    set_active_budget_governor(Some(governor.clone()));
    let (quota, db) = (app.services.get::<JobQuota>(), app.ctx.db.clone());
    tokio::spawn(async move {
        let mut beat = tokio::time::interval(BEAT);
        beat.tick().await;
        loop {
            tokio::select! {
                _ = beat.tick() => {}
                () = somebody_waited_enough(governor.release_in()) => {
                    let governor = governor.clone();
                    if let Err(error) = tokio::task::spawn_blocking(move || governor.release_due()).await {
                        eprintln!("[budget] release failed: {error}");
                    }
                    continue;
                }
            }
            let (governor, quota, db) = (governor.clone(), quota.clone(), db.clone());
            let round = tokio::task::spawn_blocking(move || {
                governor.sample_once();
                let path = std::env::var("PATH").unwrap_or_default();
                if let Err(error) = db.read_blocking(|db| Ok(quota.refresh(db, &path))) {
                    eprintln!("[job-quota] live reread failed: {error}");
                }
            });
            if let Err(error) = round.await {
                eprintln!("[budget] sample failed: {error}");
            }
        }
    });
}

#[cfg(test)]
#[path = "sweep_tests.rs"]
mod tests;

#[cfg(all(test, unix))]
#[path = "scripts_axis_tests.rs"]
mod scripts_axis_tests;

#[cfg(test)]
#[path = "session_names_tests.rs"]
mod session_names_tests;
