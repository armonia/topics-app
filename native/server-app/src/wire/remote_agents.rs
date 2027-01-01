//! `native/server-remote-agents` in the server without Bun: the ACP agents, the
//! Claude cloud chat provider and the cloud as a node of the task lane.
//!
//! Routes: `POST /api/test/claude-cloud` (`routes/e2e.ts`, `TOPICS_E2E=1` only).
//! Bun serves no other route from this code.
//!
//! Timers (`start`): the cloud's part of the machine heartbeat
//! (`boot/heartbeat.ts`): the gate read again while the cloud is off, the
//! environment probe, the seat measure and the «Cloud Claude» machine row.
//! Whoever wires the fleet's heartbeat must not repeat it.
//!
//! In the registry: `Arc<EngineCommands>` (the command lists the ACP agents
//! announce, for the «/» menu) and `Arc<CloudLane>` (node, gate, rotation, pace
//! brake, where the API answers) for the dispatcher and the fleet.
//!
//! The «Cloud Claude» machine row is written through the `MachineStore` of the
//! registry, or one over the same database when the fleet puts none there.
//!
//! The Mac bridge (`TOPICS_MAC_BRIDGE=1`) sends the files a card names and its
//! token; its two halves that are not here say so: the headless shot and the
//! live reads through the relay.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use axum::body::Bytes;
use axum::response::Response;
use axum::routing::post;
use axum::Router;
use serde_json::{json, Value};
use topics_server_agents_around::ports::Shooter;
use topics_server_attention::api::AttentionStore;
use topics_server_attention::attention::wire::SystemNotices;
use topics_server_attention::ports::NoticeLog;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{dirs, js, Ctx, Reply};
use topics_server_db::{notification_log::update_notification_by_dedupe_key, SystemEnv};
use topics_server_fleet::machine::store::MachineStore;
use topics_server_fleet::ports::machine::CpuGate;
use topics_server_metering::money::cloud::{cloud_launch_accounts, cloud_seats, paced_slots, CloudPaceBrake, CloudSeat};
use topics_server_metering::money::cloud_memory::CloudPaceMemory;
use topics_server_metering::money::history::{usage_history_file, ReadingsCache};
use topics_server_metering::money::hub_budget::HubBudget;
use topics_server_metering::money::ports::{CloudAccountRow as PaceRow, DeviceClock};
use topics_server_providers::api::Provider;
use topics_server_providers::registry::config::ProviderConfig;
use topics_server_remote_agents::adapter::{self, Deps, Gate};
use topics_server_remote_agents::cloud::accounts::{
    switcher_accounts_dir, AccountRotation, CachedQuotaReader, CloudAccountRotation, CloudAccountRow, RotationDeps, SwitcherAccounts,
};
use topics_server_remote_agents::cloud::api::{ApiBase, CloudApi};
use topics_server_remote_agents::cloud::capacity::{cloud_off_reason, CloudCapacityInput};
use topics_server_remote_agents::cloud::commands::{Commands, Git, SystemCommands, SystemGit};
use topics_server_remote_agents::cloud::creds::{AccountCredentials, CloudEnv, Logins, LoginsDeps};
use topics_server_remote_agents::cloud::gate::{CloudGate, CloudGateDeps};
use topics_server_remote_agents::cloud::http::{Http, ReqwestHttp};
use topics_server_remote_agents::cloud::keychain::{cloud_credentials_probe, default_keychain_unlocked, CloudProbe};
use topics_server_remote_agents::cloud::mac_bridge::{MacBridge, MacBridgeDeps};
use topics_server_remote_agents::cloud::node::{CloudBridge, CloudNode, CloudNodeDeps, Notice, CLOUD_NODE_BASE_URL, CLOUD_NODE_HOST, CLOUD_NODE_NAME};
use topics_server_remote_agents::cloud::origin::ModelCatalog;
use topics_server_remote_agents::cloud::provider::{ClaudeCloudDeps, ClaudeCloudProvider};
use topics_server_remote_agents::cloud::usage::USAGE_URL;
use topics_server_remote_agents::cloud::{system_clock, Clock, Log};
use topics_server_remote_agents::commands::EngineCommands;
use topics_server_remote_agents::topic_workspace_blocking;

use crate::App;

const HEARTBEAT: Duration = Duration::from_secs(30);
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// The cloud of this server, built once.
pub(crate) struct CloudLane {
    pub base: ApiBase,
    pub node: CloudNode,
    pub gate: CloudGate,
    /// `None`: a single login.
    pub rotation: Option<Arc<CloudAccountRotation>>,
    pub brake: Arc<Mutex<CloudPaceBrake>>,
    logins: Arc<Logins>,
    http: Arc<dyn Http>,
}

struct Services {
    deps: Deps,
    /// The machine rows when the fleet puts no store in the registry.
    machines: MachineStore,
    /// Why there is no cloud: no HTTP client could be built.
    cloud: Result<Arc<CloudLane>, String>,
}

/// The variables that are text: the others cannot be read by any provider.
fn process_env() -> HashMap<String, String> {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn quiet(what: &str) -> bool {
    topics_server_shared::server::quiet_mode::quiet_skip(what, &topics_server_shared::api::process_env())
}

fn log() -> Log {
    Arc::new(|line: &str| eprintln!("{line}"))
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn models() -> Arc<dyn ModelCatalog> {
    Arc::new(|family: &str| topics_server_native_agent::api::newest_claude_id(family))
}

fn git(commands: Arc<dyn Commands>) -> Arc<dyn Git> {
    use topics_server_review::api::ci::{github_gate, github_lane};
    let gate = Gate(Arc::new(|| Box::pin(async { github_gate().acquire(github_lane(&["git".to_string()])).await })));
    Arc::new(SystemGit { commands, gate: Some(Arc::new(gate)) })
}

/// The usage endpoint. The override receives the access token: loopback only.
fn usage_url() -> String {
    let loopback = |u: &String| ["http://127.0.0.1:", "http://localhost:", "http://[::1]:"].iter().any(|p| u.starts_with(p));
    var("OAUTH_USAGE_URL_OVERRIDE").filter(loopback).unwrap_or_else(|| USAGE_URL.to_string())
}

/// `(project id, priority)` of a card.
fn card(ctx: &Ctx, task_id: &str) -> Option<(Option<String>, Option<f64>)> {
    ctx.db
        .read_blocking(|c| c.query_row("SELECT project_id, priority FROM tasks WHERE id = ?1", [task_id], |r| Ok((r.get(0)?, r.get(1)?))).optional())
        .ok()
        .flatten()
}

/// `projectPathForNode`: a card carries its board id, the store wants the other.
fn project_path(ctx: &Ctx, project_id: &str) -> Option<String> {
    struct Ids;
    impl topics_server_shared::ports::BoardIds for Ids {
        fn project_id_for_path(&self, path: &str) -> String {
            topics_server_tasks::pure::board_base::project_id_for_path(path)
        }
    }
    ctx.db
        .read_blocking(|c| {
            Ok(topics_server_shared::api::project_path_of_any_id(
                c,
                &Ids,
                |store_id| c.query_row("SELECT path FROM projects WHERE id = ?1", [store_id], |r| r.get(0)).ok(),
                project_id,
            ))
        })
        .ok()
        .flatten()
}

fn is_client(app: &Weak<App>, path: Option<&str>) -> bool {
    let hub = app.upgrade().and_then(|a| a.services.find::<HubBudget>());
    hub.is_some_and(|h| h.is_client_folder(path, js::now_ms() as f64))
}

/// The accounts as the pace brake sees them, with their load now.
fn seats(rotation: Option<&CloudAccountRotation>, node: &CloudNode, repo: Option<&str>, memory: &CloudPaceMemory) -> Vec<CloudSeat> {
    let rows: Vec<PaceRow> = rotation
        .map(|r| r.rows(&|_| 0))
        .unwrap_or_default()
        .into_iter()
        .map(|r: CloudAccountRow| PaceRow {
            account: r.account,
            tier: r.tier,
            label: r.label,
            state: r.state.to_string(),
            five_hour: r.five_hour,
            seven_day: r.seven_day,
            until: r.until.map(|v| v as f64),
            week_resets_at_ms: r.week_resets_at_ms.map(|v| v as f64),
        })
        .collect();
    let mut seats = cloud_seats(
        &rows,
        |name| {
            let load = node.load_of(name);
            (f64::from(load.live), f64::from(load.young))
        },
        |name| repo.and_then(|slug| node.repo_refused_until(name, slug)).map(|v| v as f64),
    );
    with_ended(&mut seats, memory);
    seats
}

/// The sessions of each account that ended lately.
fn with_ended(seats: &mut [CloudSeat], memory: &CloudPaceMemory) {
    for seat in seats {
        seat.ended = memory.ended_of(&seat.name);
    }
}

/// The rotation over the switcher accounts, when Bun runs one.
fn rotation(env: &CloudEnv, base: &ApiBase, logins: &Arc<Logins>, brake: &Arc<Mutex<CloudPaceBrake>>, app: &Weak<App>, clock: &Clock) -> Option<Arc<CloudAccountRotation>> {
    let on = env.var("TOPICS_CLAUDE_CLOUD_ROTATION").as_deref() != Some("0") && env.cloud_config_dirs().is_empty() && base.is_real();
    if !on || quiet("Claude cloud account rotation") {
        return None;
    }
    let reading = logins.clone();
    let quota = Arc::new(CachedQuotaReader::new(
        Arc::new(move |account: String| {
            let logins = reading.clone();
            Box::pin(async move { logins.switcher_account_quota(&account).await })
        }),
        None,
        clock.clone(),
    ));
    let accounts = SwitcherAccounts::new(switcher_accounts_dir(&env.home), log());
    let (kept, fresh, app, brake) = (quota.clone(), quota, app.clone(), brake.clone());
    let history = usage_history_file(var("TOPICS_USAGE_HISTORY_DIR").as_deref(), &env.home);
    Some(Arc::new(CloudAccountRotation::new(RotationDeps {
        accounts: Arc::new(move || accounts.list()),
        quota_of: Some(Arc::new(move |name: &str| kept.get(name))),
        // The sampler's last reading, while the first quota read has no answer.
        reading_of: Some(Arc::new(move |account| {
            let cache = app.upgrade()?.services.find::<ReadingsCache>()?;
            let (pct, resets) = cache.claude_reading_of(account.label.as_deref(), &account.name, js::now_ms() as f64, &history)?;
            Some(topics_server_remote_agents::cloud::accounts::AccountQuota {
                five_hour: None,
                seven_day: Some(pct),
                resets_at_ms: resets.map(|v| v as i64),
                week_resets_at_ms: None,
            })
        })),
        now: clock.clone(),
        refresh_quota: Some(Arc::new(move |account: String| {
            let quota = fresh.clone();
            Box::pin(async move { quota.refresh(&account).await })
        })),
        on_block: Some(Arc::new(move || {
            // From the node's own path, never from inside the brake.
            if let Ok(mut brake) = brake.try_lock() {
                brake.reset();
            }
        })),
    })))
}

fn build_cloud(app: &Arc<App>) -> Result<Arc<CloudLane>, String> {
    let weak = Arc::downgrade(app);
    let ctx = app.ctx.clone();
    let clock = system_clock();
    let base = ApiBase::default();
    let commands: Arc<dyn Commands> = Arc::new(SystemCommands {
        timeout_cap: var("TOPICS_SPAWN_TIMEOUT_CAP_MS").and_then(|v| v.parse().ok()).filter(|ms| *ms > 0).map(Duration::from_millis),
    });
    let http: Arc<dyn Http> = Arc::new(ReqwestHttp::new()?);
    let env = CloudEnv { vars: Arc::new(|name: &str| std::env::var(name).ok()), home: ctx.home.clone(), macos: cfg!(target_os = "macos") };
    let logins = Arc::new(Logins::new(LoginsDeps {
        env: env.clone(),
        base: base.clone(),
        commands: commands.clone(),
        http: http.clone(),
        usage_url: usage_url(),
        now: clock.clone(),
        log: log(),
    }));
    let history = usage_history_file(var("TOPICS_USAGE_HISTORY_DIR").as_deref(), &env.home);
    let brake = Arc::new(Mutex::new(CloudPaceBrake::new(history)));
    let rotation = rotation(&env, &base, &logins, &brake, &weak, &clock);
    let account = var("TOPICS_CLAUDE_CLOUD_ACCOUNT");
    let creds = Arc::new(AccountCredentials { logins: logins.clone(), account });
    let api = Arc::new(CloudApi::new(base.clone(), creds, http.clone()));
    let bridge = mac_bridge(app, clock.clone());

    let (repo_ctx, notice_app) = (ctx.clone(), weak.clone());
    let (choose_ctx, choose_app, choose_brake, choose_rotation) = (ctx.clone(), weak.clone(), brake.clone(), rotation.clone());
    let (wait_app, wait_brake) = (weak.clone(), brake.clone());
    let node = CloudNode::new(CloudNodeDeps {
        api,
        repo_path_of_task: Arc::new(move |task_id| project_path(&repo_ctx, &card(&repo_ctx, task_id)?.0?).map(PathBuf::from)),
        git: git(commands.clone()),
        commands,
        models: models(),
        companion_repos: Arc::new(|| var("TOPICS_CLOUD_COMPANION_REPOS").unwrap_or_default()),
        temp_dir: std::env::temp_dir(),
        now: clock,
        stall_ms: None,
        state_path: Some(dirs::state_dir(&app.root).join(".state/claude-cloud-runs.json")),
        notify: Some(Arc::new(move |notice| system_notice(&notice_app, notice))),
        repo_refusal_ms: None,
        slots_every_ms: None,
        slots_hold_ms: None,
        bridge,
        rotation: rotation.clone().map(|r| r as Arc<dyn AccountRotation>),
        // The pace brake of the launch (`cloudLaunchAccounts`).
        choose_accounts: Some(Arc::new(move |task_id, accounts, load_of| {
            let now = js::now_ms() as f64;
            let rows = choose_rotation.as_ref().map(|r| r.rows(&|_| 0)).unwrap_or_default();
            let found = card(&choose_ctx, task_id);
            let priority = found.as_ref().and_then(|c| c.1);
            let path = found.and_then(|c| c.0).and_then(|id| project_path(&choose_ctx, &id));
            let client = is_client(&choose_app, path.as_deref());
            let rows: Vec<PaceRow> = rows
                .into_iter()
                .map(|r| PaceRow {
                    account: r.account,
                    tier: r.tier,
                    label: r.label,
                    state: r.state.to_string(),
                    five_hour: r.five_hour,
                    seven_day: r.seven_day,
                    until: r.until.map(|v| v as f64),
                    week_resets_at_ms: r.week_resets_at_ms.map(|v| v as f64),
                })
                .collect();
            let mut seats = cloud_seats(
                &rows,
                |name| {
                    let load = load_of(name);
                    (f64::from(load.live), f64::from(load.young))
                },
                |_| None,
            );
            seats.retain(|s| accounts.contains(&s.name));
            let mut brake = lock(&choose_brake);
            with_ended(&mut seats, brake.memory());
            brake.reset(); // a session is about to start: the brake must look again
            let pace = brake.current(now);
            cloud_launch_accounts(pace.as_ref(), &seats, priority, client, now, brake.memory())
        })),
        wait_reason: Some(Arc::new(move |slug| {
            let app = wait_app.upgrade()?;
            let clock = app.services.find::<Box<dyn DeviceClock>>()?;
            let mut brake = lock(&wait_brake);
            brake.reset();
            brake.hold_reason(None, js::now_ms() as f64, false, slug, clock.as_ref().as_ref())
        })),
    });
    let (brake_node, brake_rotation) = (node.clone(), rotation.clone());
    let memory = Arc::new(CloudPaceMemory::at(dirs::state_dir(&app.root).join(".state/claude-cloud-pace.json")));
    let ended = memory.clone();
    node.on_session_ended(Arc::new(move |account, started_at| ended.record_ended(account, started_at as f64, js::now_ms() as f64)));
    lock(&brake).set_memory(memory.clone());
    lock(&brake).set_seats(move |repo| seats(brake_rotation.as_deref(), &brake_node, repo, &memory));

    // The first read is asynchronous and launched by `start`, so the boot waits for no command.
    let probe = logins.clone();
    let gate = CloudGate::new(CloudGateDeps {
        read: Arc::new(CloudProbe::default),
        read_async: Some(Arc::new(move || {
            let logins = probe.clone();
            Box::pin(async move { Ok(cloud_credentials_probe(&logins, &default_keychain_unlocked, PROBE_TIMEOUT).await) })
        })),
        log: log(),
        quiet: quiet("Claude cloud node"),
        now: system_clock(),
    });
    Ok(Arc::new(CloudLane { base, node, gate, rotation, brake, logins, http }))
}

/// `playwrightShooter`: a shot needs a headless browser that cuts every request
/// to this machine and the LAN, redirects included. Without that interception
/// no page is loaded at all.
struct NoShooter;

impl Shooter for NoShooter {
    fn shoot(&self, _: &str, _: &std::path::Path) -> Result<(), String> {
        Err("not wired: headless browser shooter with a private host filter".into())
    }
}

fn mac_bridge(app: &Arc<App>, now: Clock) -> Option<Arc<dyn CloudBridge>> {
    // Quiet mode turns the bridge off too.
    if var("TOPICS_MAC_BRIDGE").as_deref() != Some("1") || quiet("Mac bridge relay") {
        return None;
    }
    let ctx = app.ctx.clone();
    let built = MacBridge::new(MacBridgeDeps {
        env: process_env(),
        home: ctx.home.to_string_lossy().into_owned(),
        out_dir: dirs::state_dir(&app.root).join("mac-bridge"),
        repo_path_of_task: Arc::new(move |task_id| project_path(&ctx, &card(&ctx, task_id)?.0?).map(PathBuf::from)),
        shooter: Arc::new(NoShooter),
        now,
    });
    match built {
        Ok(bridge) => bridge.map(|b| Arc::new(b) as Arc<dyn CloudBridge>),
        Err(why) => {
            eprintln!("[mac-bridge] off: {why}");
            None
        }
    }
}

/// The log of the system notices: whether the row of this cycle was rewritten.
struct Rewritten(bool);

impl NoticeLog for Rewritten {
    fn update_by_dedupe_key(&self, _: &str, _: &str, _: Option<&str>) -> bool {
        self.0
    }
}

/// `recordSystemNotice`: one row per cause, rewritten while it lasts.
fn system_notice(app: &Weak<App>, notice: Notice) {
    let Some(app) = app.upgrade() else { return };
    tokio::spawn(async move {
        const KEY: &str = "claude-cloud";
        let (dedupe, title, body) = (format!("system:{KEY}:{}", notice.key), notice.title.clone(), notice.body.clone());
        let rewritten = app.ctx.db.write(move |c| Ok(update_notification_by_dedupe_key(c, &SystemEnv, &dedupe, &title, Some(&body)))).await;
        let Some(store) = app.services.find::<Mutex<AttentionStore>>() else {
            eprintln!("[claude-cloud] {}: {}", notice.title, notice.body);
            return;
        };
        let log = Rewritten(rewritten.unwrap_or(false));
        // The store reads and writes the database: off the async threads.
        let _ = tokio::task::spawn_blocking(move || {
            SystemNotices::default().record(&mut lock(&store), &log, KEY, &notice.key, &notice.title, Some(&notice.body));
        })
        .await;
    });
}

/// What the tray reads on the cloud row, for whoever serves the machines.
#[allow(dead_code)]
pub(crate) fn cloud_capacity_input(app: &Arc<App>) -> Option<CloudCapacityInput> {
    let lane = app.services.find::<CloudLane>()?;
    let env = lane.logins.env();
    let dirs = env.cloud_config_dirs().len();
    let switcher = if dirs > 0 { SwitcherAccounts::new(switcher_accounts_dir(&env.home), log()).list().len() } else { 0 };
    let now = js::now_ms() as f64;
    let (pace, limit) = {
        let mut brake = lock(&lane.brake);
        (brake.current(now), brake.session_limit(now))
    };
    let (measured_slots, slots_reason) = paced_slots(
        lane.node.slots().slots().and_then(|s| i64::try_from(s).ok()),
        lane.node.slots().snapshot().reason,
        limit.as_ref(),
    );
    Some(CloudCapacityInput {
        live_sessions: i64::from(lane.node.live_count()),
        accounts: lane.rotation.as_ref().map(|r| r.rows(&|a| lane.node.live_count_of(a))),
        quota_left: lane.logins.cloud_quota_left(),
        measured_slots,
        slots_reason,
        pace: pace
            .map(|p| p.accounts)
            .unwrap_or_default()
            .into_iter()
            .map(|a| topics_server_remote_agents::cloud::capacity::CloudAccountPace {
                account: a.account,
                used_pct: a.used_pct,
                rate_per_hour: a.rate_per_hour,
                allowed_per_hour: a.allowed_per_hour,
                resets_at_ms: a.resets_at_ms.map(|v| v as i64),
                over: a.over,
            })
            .collect(),
        off_reason: cloud_off_reason(
            lane.gate.enabled(),
            var("TOPICS_CLAUDE_CLOUD").as_deref() == Some("0"),
            dirs,
            lane.node.environment_ready().as_ref(),
            switcher,
        ),
    })
}

struct CpuRule;

impl CpuGate for CpuRule {
    fn closed(&self, busy_percent: f64, was_closed: bool) -> bool {
        topics_server_capacity::overflow::machines::cpu_gate_closed(busy_percent, was_closed)
    }
}

fn store(app: &Arc<App>) -> Arc<MachineStore> {
    app.services.find::<MachineStore>().unwrap_or_else(|| Arc::new(app.services.get::<Services>().machines.clone()))
}

/// `ensureCloudRow`: the machine row exists only where the cloud does. A paired
/// node that is really called «claude-cloud» keeps its address.
async fn ensure_row(app: &Arc<App>) {
    let result = async {
        let store = store(app);
        let existing = store.get_by_hostname(CLOUD_NODE_HOST).await.map_err(|_| "the machine row could not be read")?;
        let row = existing.and_then(|m| serde_json::to_value(m).ok());
        if row.as_ref().is_some_and(|r| !r["baseUrl"].as_str().is_some_and(|u| u.starts_with(CLOUD_NODE_BASE_URL))) {
            return Ok(());
        }
        let name = row.as_ref().and_then(|r| r["name"].as_str()).unwrap_or(CLOUD_NODE_NAME).to_string();
        store.upsert_node(CLOUD_NODE_HOST, &name, CLOUD_NODE_BASE_URL, None).await.map(|_| ()).map_err(|_| "riga della macchina cloud non scritta")
    };
    if let Err(why) = result.await {
        let why: &str = why;
        static SAID: AtomicBool = AtomicBool::new(false);
        if !SAID.swap(true, Ordering::Relaxed) {
            eprintln!("[claude-cloud] {why}");
        }
    }
}

/// The cloud machine sends no heartbeat: it is alive while its row is, and only
/// while the account has an active cloud environment.
async fn beat(app: &Arc<App>, lane: &Arc<CloudLane>, offline: &mut Option<String>) {
    lane.gate.recheck();
    if !lane.gate.enabled() {
        return;
    }
    let store = store(app);
    let Some(cloud) = store.get_by_hostname(CLOUD_NODE_HOST).await.ok().flatten().and_then(|m| serde_json::to_value(m).ok()) else {
        return;
    };
    if !cloud["baseUrl"].as_str().is_some_and(|u| u.starts_with(CLOUD_NODE_BASE_URL)) {
        return;
    }
    let (probing, measuring) = (lane.node.clone(), lane.node.clone());
    tokio::spawn(async move { probing.probe_environment(None).await });
    tokio::spawn(async move { measuring.slots().measure_if_due().await });
    match lane.node.environment_ready().filter(|env| !env.ok) {
        Some(env) => {
            if offline.as_deref() != Some(&env.reason) {
                eprintln!("[claude-cloud] offline: {}", env.reason);
            }
            *offline = Some(env.reason);
            if let Ok(Some(machine)) = store.mark_node_offline(cloud["id"].as_str().unwrap_or("")).await {
                app.ctx.events.publish(json!({"type": "machine:updated", "machine": machine, "payload_version": 1}));
            }
        }
        None => {
            *offline = None;
            let name = cloud["name"].as_str().unwrap_or(CLOUD_NODE_NAME);
            if store.upsert_node(CLOUD_NODE_HOST, name, CLOUD_NODE_BASE_URL, None).await.is_err() {
                eprintln!("[Heartbeat] tick failed: the cloud machine row");
            }
        }
    }
}

/// `POST /api/test/claude-cloud`: the e2e suite points the sessions API at its
/// fake and writes the machine as the boot does.
async fn play_cloud(app: Arc<App>, body: Bytes) -> Response {
    if var("TOPICS_E2E").as_deref() != Some("1") {
        return Reply::error(404, "Not found");
    }
    let asked: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let lane = app.services.get::<Services>().cloud.clone();
    let written = match &lane {
        Ok(lane) => {
            lane.base.set(asked["apiBase"].as_str());
            store(&app).upsert_node(CLOUD_NODE_HOST, CLOUD_NODE_NAME, CLOUD_NODE_BASE_URL, None).await.map_err(|_| "the cloud machine row could not be written".to_string())
        }
        Err(why) => Err(why.clone()),
    };
    match written {
        Ok(machine) => Reply::json(json!({"ok": true, "machine": machine})),
        Err(error) => Reply::error(501, &error),
    }
}

pub fn install(app: &Arc<App>) {
    let commands = Arc::new(EngineCommands::default());
    app.services.put(commands.clone());
    let deps = Deps { db: app.ctx.db.clone(), env: Arc::new(process_env()), commands };
    let cloud = build_cloud(app);
    match &cloud {
        Ok(lane) => app.services.put(lane.clone()),
        Err(why) => eprintln!("[claude-cloud] off: {why}"),
    }
    let machines = MachineStore::new(app.ctx.db.clone(), app.root.clone(), Arc::new(CpuRule));
    app.services.put(Arc::new(Services { deps, machines, cloud }));
}

pub fn router(app: &Arc<App>) -> Router<Ctx> {
    let app = app.clone();
    Router::new().route("/api/test/claude-cloud", post(move |body: Bytes| play_cloud(app.clone(), body)))
}

pub fn start(app: &Arc<App>) {
    let Ok(lane) = app.services.get::<Services>().cloud.clone() else { return };
    let weak = Arc::downgrade(app);
    let handle = tokio::runtime::Handle::current();
    lane.gate.on_enabled(move || {
        let weak = weak.clone();
        handle.spawn(async move {
            if let Some(app) = weak.upgrade() {
                ensure_row(&app).await;
            }
        });
    });
    // Quiet mode asks no cloud.
    if quiet("node and cloud heartbeat probes") {
        return;
    }
    let weak = Arc::downgrade(app);
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(HEARTBEAT);
        let mut offline = None;
        loop {
            tick.tick().await;
            let Some(app) = weak.upgrade() else { return };
            beat(&app, &lane, &mut offline).await;
        }
    });
}

/// What `wire/providers.rs` asks when it builds one of this area's providers.
pub(crate) fn build_provider(app: &Arc<App>, config: &ProviderConfig) -> Result<Arc<dyn Provider>, String> {
    let services = app.services.get::<Services>();
    match config.kind() {
        "acp" => adapter::build_acp(&Value::Object(config.0.clone()), services.deps.clone()),
        "claude-cloud" => {
            let lane = services.cloud.as_ref().map_err(Clone::clone)?;
            let commands: Arc<dyn Commands> = Arc::new(SystemCommands::default());
            let creds = Arc::new(AccountCredentials { logins: lane.logins.clone(), account: config.text("account").map(str::to_string) });
            let (db, home) = (services.deps.db.clone(), services.deps.env.get("HOME").cloned());
            let cloud = ClaudeCloudProvider::new(ClaudeCloudDeps {
                api: Arc::new(CloudApi::new(lane.base.clone(), creds.clone(), lane.http.clone())),
                creds,
                git: git(commands.clone()),
                commands,
                models: models(),
                workspace_of: Arc::new(move |session_key| topic_workspace_blocking(&db, home.as_deref(), session_key).map(PathBuf::from)),
                model: config.text("model").map(str::to_string),
                now: system_clock(),
            });
            Ok(Arc::new(adapter::Adapter::cloud(cloud)))
        }
        other => Err(format!("Unknown provider type: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use topics_server_core::{Bun, Caller, Db, Events};

    fn app() -> Arc<App> {
        let dir = std::env::temp_dir();
        let bun = Bun::new(0, "");
        let ctx = Ctx { db: Db::new(None, []), home: dir.clone(), data_dir: dir.clone(), caller: Caller::unknown(), events: Events::new(bun.clone()), bun };
        let app = Arc::new(App { ctx, root: dir, port: 0, services: Default::default() });
        install(&app);
        app
    }

    /// With no guarded browser there is no shot at all: refused, and no image left behind.
    ///
    /// @covers BROWSER-SSRF-02
    #[test]
    fn without_a_guarded_browser_the_bridge_takes_no_shot() {
        let out = std::env::temp_dir().join(format!("bridge-shot-{}.png", std::process::id()));
        let _ = std::fs::remove_file(&out);
        for url in ["https://public.invalid/", "https://127.0.0.1/"] {
            assert!(NoShooter.shoot(url, &out).is_err(), "{url}");
            assert!(!out.exists(), "{url}: an image was written");
        }
    }

    #[ignore = "defect: the server has no browser for the bridge screenshot, so the guard of the egress proxy (`accept`) has no caller (NoShooter)"]
    #[test]
    fn the_bridge_has_a_browser_behind_the_guard() {
        let out = std::env::temp_dir().join(format!("bridge-guard-{}.png", std::process::id()));
        let why = NoShooter.shoot("https://127.0.0.1/", &out).expect_err("a private address");
        assert!(!why.contains("not wired"), "{why}");
    }

    #[tokio::test]
    async fn both_kinds_are_built_under_their_names_and_the_lane_is_there() {
        let app = app();
        let mut acp = ProviderConfig::new("acp").with("name", Some("jcode".into())).with("command", Some("/nonexistent/jcode".into()));
        acp.0.insert("args".into(), json!(["acp"]));
        let built = build_provider(&app, &acp).unwrap();
        assert_eq!((built.name(), built.connected()), ("jcode", false));
        let cloud = build_provider(&app, &ProviderConfig::new("claude-cloud")).unwrap();
        assert_eq!(cloud.name(), "claude-cloud");
        cloud.start();
        assert!(cloud.connected());
        assert!(build_provider(&app, &ProviderConfig::new("codex")).is_err());
        // Nothing is on before the first read.
        assert!(!app.services.get::<CloudLane>().gate.enabled());
    }
}
