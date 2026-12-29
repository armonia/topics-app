//! The machines a card can run on, as the overflow and `dispatch-capacity` read
//! them (`overflowMachines`, `localCapabilities` and the cloud facts of
//! `server/boot/dispatcher.ts`).

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use serde_json::Value;
use topics_server_agents_around::services::mac_bridge::{bridge_config, bridge_covers, BridgeOptions};
use topics_server_capacity::api::{MachineInputs, Overflow, OverflowMachineRow};
use topics_server_capacity::ports as capacity;
use topics_server_core::rusqlite::OptionalExtension;
use topics_server_core::{dirs, js};
use topics_server_dispatcher::ports::{PortError, PortFuture, PortResult};
use topics_server_fleet::machine::capabilities;
use topics_server_fleet::machine::store::MachineStore;
use topics_server_fleet::ports::machine::CpuGate;
use topics_server_metering::money::hub_budget::HubBudget;
use topics_server_metering::money::ports::DeviceClock;
use topics_server_remote_agents::cloud::commands::SystemCommands;
use topics_server_remote_agents::cloud::node::is_cloud_base_url;
use topics_server_remote_agents::cloud::origin::resolve_github_slug;
use topics_server_shared::services::lifecycle_hooks::LifecycleHooks;

use topics_server_metering::money::api::CloudQuotaReader;
use super::super::host_ports::{on_main, on_thread, wait};
use crate::wire::remote_agents::CloudLane;
use crate::App;

/// `DEFAULT_WORKTREE_DISK_FLOOR_GB`.
const DISK_FLOOR_GB: f64 = 12.0;
/// How often the secret names of this machine are read again.
const SECRETS_EVERY: Duration = Duration::from_secs(10 * 60);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

struct KeepGate;

impl CpuGate for KeepGate {
    fn closed(&self, _: f64, was_closed: bool) -> bool {
        was_closed
    }
}

/// The fleet's store: the live readings of the nodes are in its memory.
pub(super) fn store(app: &App) -> Arc<MachineStore> {
    app.services.find::<MachineStore>().unwrap_or_else(|| Arc::new(MachineStore::new(app.ctx.db.clone(), app.root.clone(), Arc::new(KeepGate))))
}

/// One row of `machines` as JSON, `None` when there is none or it cannot be read.
pub(super) fn row(app: &App, machine_id: &str) -> Option<Value> {
    let found = wait(store(app).get(machine_id)).map_err(|e| eprintln!("[dispatcher] machine {machine_id}: {e}")).ok()?;
    let found = found.map_err(|e| eprintln!("[dispatcher] machine {machine_id}: {e}")).ok()??;
    serde_json::to_value(found).ok()
}

/// `projectPathForNode`: a card carries its board id, the store wants the other.
pub(super) fn project_path(app: &App, project_id: &str) -> Option<String> {
    struct Ids;
    impl topics_server_shared::ports::BoardIds for Ids {
        fn project_id_for_path(&self, path: &str) -> String {
            topics_server_tasks::pure::board_base::project_id_for_path(path)
        }
    }
    let read = app.ctx.db.read_blocking(|c| {
        Ok(topics_server_shared::api::project_path_of_any_id(
            c,
            &Ids,
            |store_id| c.query_row("SELECT path FROM projects WHERE id = ?1", [store_id], |r| r.get(0)).optional().ok().flatten(),
            project_id,
        ))
    });
    read.ok().flatten().filter(|path: &String| !path.is_empty())
}

struct Os;

impl capacity::NodeCapabilities for Os {
    fn missing(&self, caps: Option<&capacity::MachineCapabilities>, requires: &[String]) -> Vec<String> {
        let caps: Option<capabilities::MachineCapabilities> =
            caps.and_then(|c| serde_json::to_value(c).ok()).and_then(|v| serde_json::from_value(v).ok());
        capabilities::missing_capabilities(caps.as_ref(), requires)
    }
    fn os_of_platform(&self, platform: Option<&str>) -> Option<String> {
        capabilities::os_of_platform(platform).map(str::to_string)
    }
}

/// `machines_from` reads neither models nor attachments.
struct Unread;

impl capacity::TaskModels for Unread {
    fn selection(&self, value: Option<&str>) -> capacity::ModelSelection {
        capacity::ModelSelection { provider: None, model: value.map(str::to_string) }
    }
    fn is_claude_provider(&self, _: &str) -> bool {
        false
    }
}

impl capacity::CitedAttachments for Unread {
    fn cited_card_attachments(&self, _: &str) -> Option<String> {
        None
    }
}

const RULES: Overflow<'static> = Overflow { models: &Unread, nodes: &Os, attachments: &Unread, disk_floor_gb: DISK_FLOOR_GB };

/// `overflowMachines`: every row with an address. The cloud has no heartbeat of
/// its own: it is there while its login and environment are.
pub(in crate::wire::dispatcher) fn overflow_machines(app: &App) -> Option<PortResult<Vec<Value>>> {
    let listed = match wait(store(app).list()) {
        Ok(Ok(listed)) => listed,
        Ok(Err(error)) => return Some(Err(PortError::new(error.to_string()))),
        Err(error) => return Some(Err(PortError::new(error))),
    };
    let rows: Vec<OverflowMachineRow> = listed
        .iter()
        .filter_map(|m| serde_json::to_value(m).ok())
        .filter_map(|v| serde_json::from_value(v).map_err(|e| eprintln!("[dispatcher] a machine row cannot be read: {e}")).ok())
        .collect();
    let cloud = app.services.find::<CloudLane>();
    let inputs = MachineInputs {
        is_cloud: &|url| is_cloud_base_url(Some(url)),
        cloud_enabled: cloud.as_ref().is_some_and(|c| c.gate.enabled()),
        environment_ok: cloud.as_ref().and_then(|c| c.node.environment_ready()).map(|env| env.ok),
        wakeable: app.services.find::<LifecycleHooks>().is_some_and(|hooks| hooks.declares("node-run")),
        cloud_slots: cloud.as_ref().and_then(|c| c.node.slots().slots()).map(|n| n as f64),
    };
    Some(Ok(RULES.machines_from(&rows, &inputs).iter().filter_map(|m| serde_json::to_value(m).ok()).collect()))
}

/// Node's name of this platform.
fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// `resolveSecretsDir`.
fn secrets_dir(app: &App) -> PathBuf {
    let var = |name| std::env::var_os(name).filter(|v| !v.is_empty());
    let own_state = var("TOPICS_DATA_DIR").is_some() || var("DATA_DIR").is_some();
    match var("TOPICS_SECRETS_DIR") {
        Some(dir) if !own_state => PathBuf::from(dir),
        _ => dirs::state_dir(&app.root).join(".topics-secrets"),
    }
}

/// The names of the secrets present here, never a value.
fn present_secrets(dir: PathBuf, store: Option<Arc<topics_server_system_around::security::services::Secrets>>) -> Vec<String> {
    let Ok(raw) = std::fs::read(dir.join("allowed-secret-names.json")) else { return Vec::new() };
    let Ok(allowed) = serde_json::from_slice::<Vec<String>>(&raw) else { return Vec::new() };
    if cfg!(target_os = "macos") {
        // The attribute lookup, without `-w`: no value leaves the keychain.
        let held = |name: &String| {
            let mut find = std::process::Command::new("security");
            find.args(["find-generic-password", "-s", "topics-secrets", "-a", name]).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
            find.status().is_ok_and(|status| status.success())
        };
        return allowed.into_iter().filter(held).collect();
    }
    let Some(held) = store.and_then(|s| s.open().unpack().ok()) else { return Vec::new() };
    let names: HashSet<String> = held.into_iter().map(|(name, _)| name).collect();
    allowed.into_iter().filter(|n| names.contains(n)).collect()
}

/// The tools of this machine: the known ones found, and those the variable declares.
fn probe() -> capabilities::MachineCapabilities {
    let path = std::env::var_os("PATH");
    let which = |name: &str| capabilities::on_path(name, path.as_deref());
    capabilities::local_capabilities(platform(), &which, &[], std::env::var("TOPICS_DECLARED_TOOLS").ok().as_deref(), topics_server_core::playwright::has_playwright_browsers())
}

/// `thisMachineCapabilities`: the tools probed once, the secret names read again
/// in the background. Never waits for them.
pub(in crate::wire::dispatcher) fn local_capabilities(app: &App) -> Option<Value> {
    #[derive(Default)]
    struct Kept {
        secrets: Vec<String>,
        read_at: Option<Instant>,
    }
    static KEPT: OnceLock<Arc<Mutex<Kept>>> = OnceLock::new();
    static TOOLS: OnceLock<capabilities::MachineCapabilities> = OnceLock::new();
    let probed = TOOLS.get_or_init(probe);
    let kept = KEPT.get_or_init(Arc::default).clone();
    let mut now = lock(&kept);
    if now.read_at.is_none_or(|at| at.elapsed() >= SECRETS_EVERY) {
        now.read_at = Some(Instant::now());
        let (kept, dir, store) = (kept.clone(), secrets_dir(app), app.services.find());
        std::thread::spawn(move || {
            let mut names = present_secrets(dir, store);
            names.sort();
            lock(&kept).secrets = names;
        });
    }
    let mut caps = probed.clone();
    caps.secrets = now.secrets.clone();
    serde_json::to_value(caps).ok()
}

/// `macBridge.covers`; `None` while the bridge is off.
pub(in crate::wire::dispatcher) fn mac_bridge_covers(app: &App, task: &Value, roots: &[String]) -> Option<bool> {
    let env: HashMap<String, String> = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect();
    if env.get("TOPICS_MAC_BRIDGE").map(String::as_str) != Some("1") {
        return None;
    }
    let home = app.ctx.home.to_string_lossy().into_owned();
    // Only the rules are asked: the key signs nothing here.
    let cfg = bridge_config(BridgeOptions { env: &env, home: &home, extra_roots: &[], secret: Some(Vec::new()) })
        .map_err(|e| eprintln!("[dispatcher] mac bridge: {e}"))
        .ok()?;
    if !cfg.enabled {
        return None;
    }
    let text = |key: &str| task.get(key).and_then(Value::as_str);
    Some(bridge_covers(&cfg, text("text"), text("description"), text("bar"), roots))
}

/// Bun gives the dispatcher no credit reading: the pace brake is the limit.
pub(in crate::wire::dispatcher) fn cloud_credit(_app: &App) -> Option<bool> {
    None
}

pub(in crate::wire::dispatcher) fn cloud_paced(app: &App, task: &Value) -> Option<bool> {
    app.services.find::<CloudLane>().map(|_| cloud_pace_reason(app, task).is_some())
}

/// The GitHub repository of each project, learnt from its origin.
type Slugs = Mutex<HashMap<(PathBuf, String), Option<String>>>;

fn slugs() -> &'static Slugs {
    static SLUGS: OnceLock<Slugs> = OnceLock::new();
    SLUGS.get_or_init(Slugs::default)
}

/// The known repository of a project; unknown is looked up in the background.
fn slug_of_project(app: &App, project_id: &str) -> Option<String> {
    let key = (app.root.clone(), project_id.to_string());
    let mut known = lock(slugs());
    if let Some(slug) = known.get(&key) {
        return slug.clone();
    }
    let path = project_path(app, project_id)?;
    let Ok(runtime) = tokio::runtime::Handle::try_current() else { return None };
    known.insert(key.clone(), None);
    runtime.spawn(async move {
        let origin = tokio::task::spawn_blocking(move || topics_server_worktrees::branches::origin_url_of(path.as_ref())).await;
        let Ok(Some(origin)) = origin else { return };
        let slug = resolve_github_slug(&origin, &SystemCommands::default()).await;
        lock(slugs()).insert(key, slug);
    });
    None
}

/// `cloudHold`: why this card waits on the cloud's pace, or `None`.
pub(in crate::wire::dispatcher) fn cloud_pace_reason(app: &App, task: &Value) -> Option<String> {
    let cloud = app.services.find::<CloudLane>()?;
    let clock = app.services.find::<Box<dyn DeviceClock>>()?;
    let project_id = task.get("projectId").and_then(Value::as_str).unwrap_or_default();
    let now = js::now_ms() as f64;
    let path = project_path(app, project_id);
    let client = app.services.find::<HubBudget>().is_some_and(|hub| hub.is_client_folder(path.as_deref(), now));
    let slug = slug_of_project(app, project_id);
    let mut brake = lock(&cloud.brake);
    brake.hold_reason(task.get("priority").and_then(Value::as_f64), now, client, slug.as_deref(), clock.as_ref().as_ref())
}

/// The weekly verdict of the placement tool (`cloud-quota.ts`): the last answer
/// at once, refreshed on a thread of its own. `TOPICS_PLACEMENT_BIN` names it.
pub(in crate::wire::dispatcher) fn cloud_quota(app: &App) -> Option<Value> {
    // One per tool: the answer is cached, and belongs to the program that gave it.
    static READERS: OnceLock<Mutex<std::collections::HashMap<std::path::PathBuf, Arc<CloudQuotaReader>>>> = OnceLock::new();
    let named = std::env::var("TOPICS_PLACEMENT_BIN").ok();
    let bin = CloudQuotaReader::default_bin(named.as_deref(), &app.ctx.home);
    let reader = lock(READERS.get_or_init(Default::default)).entry(bin.clone()).or_insert_with(|| Arc::new(CloudQuotaReader::new(bin))).clone();
    Some(reader.read().as_str().into())
}

/// Cloud Claude clones only from GitHub: the overflow asks before choosing it.
pub(in crate::wire::dispatcher) fn github_origin_of(app: &App, project_id: &str) -> Option<PortFuture<PortResult<bool>>> {
    let cloud = app.services.find::<CloudLane>();
    let path = project_path(app, project_id);
    let key = (app.root.clone(), project_id.to_string());
    let origin = on_thread(move || Ok(path.and_then(|p| topics_server_worktrees::branches::origin_url_of(p.as_ref()))));
    Some(Box::pin(async move {
        let Some(origin) = origin.await? else {
            lock(slugs()).remove(&key);
            return Ok(false);
        };
        on_main(async move {
            let slug = resolve_github_slug(&origin, &SystemCommands::default()).await;
            if let (Some(cloud), Some(slug)) = (&cloud, &slug) {
                cloud.node.note_repo(slug);
            }
            let found = slug.is_some();
            lock(slugs()).insert(key, slug);
            Ok(found)
        })
        .await
    }))
}

pub(in crate::wire::dispatcher) fn cloud_refuses_project(app: &App, project_id: &str) -> Option<Value> {
    let cloud = app.services.find::<CloudLane>()?;
    let slug = lock(slugs()).get(&(app.root.clone(), project_id.to_string())).cloned().flatten()?;
    serde_json::to_value(cloud.node.repo_refusal(&slug)?).ok()
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use topics_server_core::Ctx;
    use topics_server_fleet::machine::store::Reported;

    use super::*;

    #[test]
    fn every_row_with_an_address_is_listed_with_what_the_node_reported() {
        // Leaked: `set_main_runtime` keeps the first one for the whole process.
        let server: &'static _ = Box::leak(Box::new(tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap()));
        let _entered = server.enter();
        let folder = std::env::temp_dir().join(format!("remote-machines-{}", std::process::id()));
        let data = folder.join("data");
        let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
        drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
        let bun = topics_server_core::Bun::new(1, "test");
        let ctx = Ctx {
            db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
            home: folder.join("home"),
            data_dir: data,
            caller: topics_server_core::Caller::unknown(),
            events: topics_server_core::Events::new(bun.clone()),
            bun,
        };
        let app = App::build(ctx, folder.clone(), 1);
        crate::wire::dispatcher::host_ports::set_main_runtime(server.handle().clone());

        let store = store(&app);
        let pc = server.block_on(store.upsert_node("pc.invalid", "pc", "http://pc.invalid", None)).unwrap();
        let id = pc.id.as_str().unwrap().to_string();
        let capabilities = serde_json::from_value(json!({ "os": "linux", "tools": ["git"], "secrets": [] })).unwrap();
        let reported = Reported { capabilities: Some(capabilities), resource_report: Some(true), ..Default::default() };
        server.block_on(store.record_reported(&id, reported)).unwrap();

        let listed = overflow_machines(&app).unwrap().unwrap();
        let nodes: Vec<&Value> = listed.iter().filter(|m| m["kind"] == "node").collect();
        assert_eq!(nodes.len(), 1, "the local row has no address: {listed:?}");
        assert_eq!((nodes[0]["name"].as_str(), nodes[0]["online"].as_bool()), (Some("pc"), Some(true)), "{listed:?}");
        assert_eq!(nodes[0]["capabilities"]["tools"], json!(["git"]), "{listed:?}");
        assert!(mac_bridge_covers(&app, &json!({}), &[]).is_none() || std::env::var("TOPICS_MAC_BRIDGE").is_ok());
        assert!(local_capabilities(&app).unwrap()["os"].is_string());

        // The placement tool named by the variable is the one asked.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let tool = folder.join("placement");
            std::fs::write(&tool, "#!/bin/sh\necho '{\"ok\":false}'\n").unwrap();
            std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::env::set_var("TOPICS_PLACEMENT_BIN", &tool);
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while cloud_quota(&app) != Some(json!("over")) {
                assert!(std::time::Instant::now() < deadline, "no verdict: {:?}", cloud_quota(&app));
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            std::env::remove_var("TOPICS_PLACEMENT_BIN");
        }
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[cfg(unix)]
    #[test]
    fn a_tool_declared_in_the_variable_is_one_of_this_machine() {
        std::env::set_var("TOPICS_DECLARED_TOOLS", "sh, no-such-tool-here");
        // A name the person declares is taken as theirs, found or not.
        let told = serde_json::to_value(probe()).unwrap()["tools"].to_string();
        std::env::remove_var("TOPICS_DECLARED_TOOLS");
        assert!(told.contains(r#""sh""#) && told.contains(r#""no-such-tool-here""#), "{told}");
    }
}
