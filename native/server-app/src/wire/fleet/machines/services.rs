//! The state of the area, built once at boot.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::{Connection, OpenFlags, OptionalExtension};
use topics_server_core::{dirs, js, Db, Events};
use topics_server_agents_around::machine::runtime_state::runtime_state_path;
use topics_server_fleet::nodes::mem_signal::{FileMemSampleStore, MemSignal};
use topics_server_fleet::api::nodes::CapabilityRevoker;
use topics_server_fleet::api::machine::{shared_tooling_dir, HealthDeps, MachineHealth, MachineSecurityRoute, MachineStore, MACHINES_HEALTH_FILE};
use topics_server_fleet::machine::alerts::SecurityAlertsRound;
use topics_server_fleet::machine::calendar::LocalCalendar;
use topics_server_fleet::machine::local::{HealthRound, ProbeDeps};
use topics_server_fleet::machine::providers::Providers;
use topics_server_fleet::nodes::client::{ClientOptions, NodeClient};
use topics_server_fleet::nodes::disk_entries::{Places, SystemTools, SPACE_ENTRIES};
use topics_server_fleet::nodes::disk_map::peers::DiskPeers;
use topics_server_fleet::nodes::disk_map::service::DiskMapService;
use topics_server_fleet::nodes::disk_service::DiskSpaceService;
use topics_server_fleet::nodes::heartbeat::NodeProbe;
use topics_server_fleet::nodes::transport::HttpTransport;
use topics_server_fleet::primary::boot_hold::{hold_grace, BootHold, HoldDeps, HOLD_GRACE_ENV};
use topics_server_fleet::primary::fence::Fence;
use topics_server_fleet::primary::markers::read_retired;
use topics_server_fleet::primary::order::vouches_signed;
use topics_server_fleet::primary::replaced::ReplacedDeps;
use topics_server_fleet::primary::replica::{replica_commands_from_env, run_replica_command};
use topics_server_fleet::primary::role::{read_local_machine_id, write_local_machine_id, PrimaryRole, RoleDeps};
use topics_server_fleet::primary::switch::Switch;
use topics_server_fleet::primary::wiring::{wire_primary_lease, Wiring};
use topics_server_fleet::primary::{fsx, lease};
use topics_server_fleet::wiring::Processes;
use topics_server_system_around::security::revocation::Running;

use super::ports::{self, NodeLink};
use crate::App;

pub type Client = NodeClient<HttpTransport, NodeLink>;
pub type DiskSpace = DiskSpaceService<SystemTools<Processes>, super::disk_map::Weigher, ports::Disk>;

/// The client keeps a claim and a token only here, never on the wire.
#[derive(Clone)]
pub struct Pairing {
    pub request_id: String,
    pub claim: String,
    pub base_url: String,
    pub expires_at: i64,
}

pub struct Machines {
    /// Weak: the app holds the registry, the registry holds this. For the
    /// neighbours asked at the moment of use.
    pub app: Weak<App>,
    pub db: Db,
    pub events: Events,
    pub state_dir: PathBuf,
    pub app_data_dir: PathBuf,
    pub secrets_dir: PathBuf,
    pub data_dir: PathBuf,
    /// The checkout or bundle the server runs from.
    pub root: PathBuf,
    pub database: PathBuf,
    pub tooling_dir: PathBuf,
    pub store: MachineStore,
    pub transport: HttpTransport,
    pub client: Arc<Client>,
    pub probe: NodeProbe<Client, ports::Registry>,
    pub role: Arc<PrimaryRole>,
    pub hold: Arc<BootHold>,
    pub fence: Arc<Fence>,
    pub security: MachineSecurityRoute,
    pub health: Arc<MachineHealth>,
    pub providers: Arc<Providers<HttpTransport>>,
    pub disk: Arc<DiskSpace>,
    /// The map of each disk of this machine, and the last one each node sent.
    pub disk_map: Arc<DiskMapService>,
    pub disk_peers: Arc<DiskPeers<HttpTransport>>,
    pub switch: Option<Switch>,
    pub revocations: Arc<Running>,
    pairings: Mutex<HashMap<String, Pairing>>,
    pub overview: super::routes::OverviewMemory,
    pub stopped: super::stopped::Stopped,
}

impl Machines {
    pub fn pairings(&self) -> MutexGuard<'_, HashMap<String, Pairing>> {
        let mut map = self.pairings.lock().unwrap_or_else(|p| p.into_inner());
        let now = js::now_ms();
        map.retain(|_, p| p.expires_at > now);
        map
    }

    pub fn emit(&self, kind: &str, machine: Value) {
        self.events.publish(json!({ "type": kind, "machine": machine, "payload_version": 1 }));
    }
}

/// `resolveSecretsDir`.
fn secrets_dir(state_dir: &Path) -> PathBuf {
    let var = |name| std::env::var_os(name).filter(|v| !v.is_empty());
    let own_state = var("TOPICS_DATA_DIR").is_some() || var("DATA_DIR").is_some();
    match var("TOPICS_SECRETS_DIR") {
        Some(dir) if !own_state => PathBuf::from(dir),
        _ => state_dir.join(".topics-secrets"),
    }
}

/// `SERVER_VERSION`.
pub(super) fn server_version(root: &Path) -> String {
    version_from(root, |name| std::env::var(name).ok())
}

/// The desktop shell names its own version (`TOPICS_APP_VERSION`): an installed
/// app has no `package.json` under its root.
fn version_from(root: &Path, env: impl Fn(&str) -> Option<String>) -> String {
    let told = ["TOPICS_PINNED_APP_VERSION", "TOPICS_APP_VERSION"].into_iter().filter_map(env).map(|v| v.trim().to_string()).find(|v| !v.is_empty());
    if let Some(version) = told {
        return version;
    }
    std::fs::read_to_string(root.join("package.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|p| p["version"].as_str().map(str::to_string))
        .unwrap_or_else(|| "dev".into())
}

/// A store call during `install`, which is not async: on a runtime of its own.
fn run_now<T: Send>(future: impl std::future::Future<Output = T> + Send) -> Option<T> {
    std::thread::scope(|scope| {
        scope.spawn(|| tokio::runtime::Builder::new_current_thread().enable_all().build().ok().map(|rt| rt.block_on(future))).join().ok().flatten()
    })
}

fn writer(path: &Path) -> Result<Connection, String> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
    db.pragma_update(None, "foreign_keys", true).map_err(|e| e.to_string())?;
    Ok(db)
}

/// A row of this computer: a node's row has an address.
fn own_row(db: &Db, id: &str) -> bool {
    db.read_blocking(|c| c.query_row("SELECT 1 FROM machines WHERE id = ?1 AND base_url IS NULL", [id], |_| Ok(())).optional()).ok().flatten().is_some()
}

fn build(app: &Arc<App>) -> Result<Machines, String> {
    let db = app.ctx.db.clone();
    let database = db
        .read_blocking(|c| Ok(c.path().map(PathBuf::from)))
        .map_err(|e| e.to_string())?
        .ok_or("the database has no path")?;
    let state_dir = dirs::state_dir(&app.root);
    // The two-minute memory window (`boot/dispatch-prep.ts`), parked on disk
    // between restarts. Capacity takes the samples and reads them.
    let samples = runtime_state_path(&state_dir.to_string_lossy(), "mem-samples.json");
    let measurable = cfg!(any(target_os = "linux", target_os = "macos"));
    app.services.put(Arc::new(MemSignal::new(measurable, Some(Arc::new(FileMemSampleStore(samples.into()))), None)));
    // The tests of this crate share one environment: who commands is recorded beside
    // the database of each, never in the folder of whoever runs them.
    let app_data_dir = if cfg!(test) { app.root.clone() } else { dirs::app_data_dir() };
    let tooling_dir = shared_tooling_dir();
    let store = MachineStore::new(db.clone(), app.root.clone(), Arc::new(ports::Cpu));
    // A server that handed the primary over refuses the write: its row is read.
    let local = match run_now(store.upsert_local()).ok_or("no runtime for the local machine row")? {
        Ok(row) => row,
        Err(error) => run_now(store.get_local()).and_then(Result::ok).flatten().ok_or_else(|| error.to_string())?,
    };
    // The row is found by hostname, which changes with the network: the primary was
    // recorded under the id of an earlier boot, and must still be itself.
    let named = local.id.as_str().unwrap_or_default().to_string();
    // It is kept beside the database, which is whose it is. The folder of Topics, where
    // it was before, can hold what another server wrote.
    let beside = database.parent().map_or_else(|| app_data_dir.clone(), Path::to_path_buf);
    let local_id = [&beside, &app_data_dir].into_iter().filter_map(|dir| read_local_machine_id(dir)).find(|id| own_row(&db, id)).unwrap_or(named);
    write_local_machine_id(&beside, &local_id, &|line| eprintln!("{line}"));

    let id = local_id.clone();
    let mut deps = RoleDeps::new(Arc::new(Mutex::new(writer(&database)?)), app_data_dir.join("primary-state.json"), move || id.clone());
    // An epoch heard from another computer is believed only with the person's order.
    let signer = Arc::downgrade(app);
    deps.vouches = vouches_signed(move |order| signer.upgrade().is_some_and(|app| crate::wire::chat_around::signed_order(&app, order)));
    let role = Arc::new(PrimaryRole::new(deps)?);
    let hold = Arc::new(BootHold::new(role.clone()));
    let fence = Arc::new(Fence::new(role.clone(), hold.clone(), Arc::new(ports::Server(Arc::downgrade(app))), app_data_dir.clone()));
    // The boot half already applied the pending change: what the marker says now holds.
    fence.set(read_retired(&app_data_dir));
    // A server that sent its switch commit stays a secondary, whatever its epoch file says.
    fence.hold_retired_role(&|line| eprintln!("{line}"));

    let (node_db, node_state) = (db.clone(), state_dir.clone());
    let replaced = Arc::new(ReplacedDeps {
        fence: fence.clone(),
        machine_for: Box::new(move |url| ports::node_of_url(&node_db, &node_state, url)),
        stop_replica: Some(Box::new(|| {
            if ports::quiet_mode() {
                return None;
            }
            let stop = replica_commands_from_env(&ports::lease_settings()).stop?;
            run_replica_command("stop", &stop, &|line| eprintln!("{line}"))
        })),
        now: Box::new(fsx::now_iso),
        log: Box::new(|line| eprintln!("{line}")),
    });
    let link = NodeLink { role: role.clone(), hold: hold.clone(), replaced };
    let transport = HttpTransport::new()?;
    let version = server_version(&app.root);
    let hostname = topics_server_fleet::machine::host::hostname();
    let client = Arc::new(NodeClient::new(transport.clone(), link.clone(), ClientOptions::new(version.clone(), hostname.clone())));
    // A short deadline of its own: a hung tunnel must not hold a round for ever.
    let mut short = ClientOptions::new(version, hostname);
    short.timeout = Duration::from_secs(5);
    let probe = NodeProbe::new(
        Arc::new(NodeClient::new(transport.clone(), link, short)),
        Arc::new(ports::Registry { store: store.clone(), state_dir: state_dir.clone(), events: app.ctx.events.clone() }),
    );

    let zone_db = db.clone();
    let probes = ProbeDeps {
        runner: Arc::new(Processes),
        settings: Arc::new(ports::Settings(db.clone())),
        calendar: Arc::new(LocalCalendar::new(move || ports::setting(&zone_db, "time_zone"))),
        versions: Arc::new(ports::VersionOrder),
        pressure: Arc::new(ports::Pressure),
    };
    let security = MachineSecurityRoute::local(probes.clone(), app_data_dir.clone());
    let round: Arc<dyn HealthDeps> = Arc::new(HealthRound::new(
        store.clone(),
        db.clone(),
        app_data_dir.clone(),
        tooling_dir.clone(),
        probes,
        security.clone(),
        Arc::new(ports::Nodes { transport: transport.clone(), state_dir: state_dir.clone() }),
        Arc::new(ports::Gauges(db.clone())),
        SecurityAlertsRound {
            board: Arc::new(ports::Alerts(Arc::downgrade(app))),
            settings: Arc::new(ports::Settings(db.clone())),
            state_path: tooling_dir.join("machines-security-alerts.json"),
            now: Arc::new(js::now_ms),
        },
    ));
    let health = Arc::new(MachineHealth::new(round, tooling_dir.join(MACHINES_HEALTH_FILE), tooling_dir.join("machines-health-history.json")));

    let places = Places {
        home: dirs::home(),
        media_dir: app_data_dir.join("media"),
        env: ports::lease_settings(),
        rust: Some(ports::rust_places(db.clone(), app.ctx.home.clone(), tooling_dir.join("disk-space-empty-package"))),
    };
    let disk = Arc::new(DiskSpaceService::new(
        app_data_dir.clone(),
        SPACE_ENTRIES.to_vec(),
        places,
        SystemTools { runner: Processes, home: dirs::home() },
        super::disk_map::Weigher { runner: super::disk_map::runner(), app_data_dir: app_data_dir.clone() },
        ports::Disk { db: db.clone(), app_data_dir: app_data_dir.clone(), role: role.clone() },
    ));
    let disk_map = super::disk_map::service(app, app_data_dir.clone());
    let disk_peers = super::disk_map::peers(db.clone(), state_dir.clone(), app_data_dir.clone(), transport.clone());
    let switch = Switch::new(Arc::new(ports::InstanceList)).map_err(|e| eprintln!("[primary] the switch is not available: {e}")).ok();
    let providers = Arc::new(Providers::new(state_dir.clone(), transport.clone()));
    let machines = Machines {
        app: Arc::downgrade(app),
        events: app.ctx.events.clone(),
        secrets_dir: secrets_dir(&state_dir),
        data_dir: dirs::data_dir(&app.root),
        root: app.root.clone(),
        state_dir,
        app_data_dir,
        database,
        tooling_dir,
        store,
        transport,
        client,
        probe,
        role,
        hold,
        fence,
        security,
        health,
        providers,
        disk,
        disk_map,
        disk_peers,
        switch,
        revocations: Arc::default(),
        pairings: Mutex::default(),
        overview: Default::default(),
        stopped: Default::default(),
        db,
    };
    start_primary(&machines, &local_id);
    Ok(machines)
}

/// `boot/core.ts`: with the lease the boot waits for the lease, without it a
/// returning primary waits for its paired nodes.
fn start_primary(m: &Machines, local_id: &str) {
    let on_change = || {
        let events = m.events.clone();
        Box::new(move |hold: &topics_server_fleet::api::primary::PrimaryHoldStatus| {
            events.publish(json!({ "type": "primary:hold", "hold": hold, "payload_version": 1 }));
        })
    };
    let mut chosen = m.role.is_primary();
    let mut leased = false;
    if !ports::quiet_mode() {
        let secrets = Arc::new(ports::SecretFiles(m.app.clone()));
        let deps = lease::deps_from_env(&ports::lease_settings(), local_id, secrets);
        let wiring = Wiring {
            role: m.role.clone(),
            hold: m.hold.clone(),
            host: Arc::new(ports::Server(m.app.clone())),
            app_data_dir: m.app_data_dir.clone(),
            on_hold_change: on_change(),
            log: Arc::new(|line: &str| eprintln!("{line}")),
        };
        match wire_primary_lease(wiring, deps) {
            Ok(found) => leased = found.is_some(),
            Err(error) => eprintln!("[primary] the lease could not start: {error}"),
        }
    }
    let nodes = |db: &Db, state_dir: &Path, local: &str| {
        ports::paired_nodes(db, state_dir, local)
            .into_iter()
            .map(|(id, name)| topics_server_fleet::api::primary::PrimaryHoldNode { id, name })
            .collect::<Vec<_>>()
    };
    // With the lease, the store says who the primary is.
    if !leased && !ports::quiet_mode() {
        super::first_epoch::at_boot(&m.db, &m.role, !nodes(&m.db, &m.state_dir, local_id).is_empty());
        chosen = m.role.is_primary();
    }
    // Epoch 1 only records who was always the primary: the wait is for one that
    // moved, by a switch or a claim.
    if !leased && chosen && m.role.epoch() > 1 && !nodes(&m.db, &m.state_dir, local_id).is_empty() && !ports::quiet_mode() {
        let (db, state_dir, local) = (m.db.clone(), m.state_dir.clone(), local_id.to_string());
        let (db2, state_dir2) = (m.db.clone(), m.state_dir.clone());
        m.hold.start(HoldDeps {
            paired_nodes: Box::new(move || nodes(&db, &state_dir, &local)),
            node_for: Box::new(move |url| {
                ports::node_of_url(&db2, &state_dir2, url).map(|(id, name)| topics_server_fleet::api::primary::PrimaryHoldNode { id, name })
            }),
            on_change: on_change(),
            log: Box::new(|line| eprintln!("{line}")),
            on_released_by_hand: None,
        });
        let (hold, grace) = (m.hold.clone(), hold_grace(std::env::var(HOLD_GRACE_ENV).ok().as_deref()));
        std::thread::spawn(move || {
            std::thread::sleep(grace);
            hold.release_silent_nodes();
        });
        eprintln!("[primary] waiting for every paired node to confirm this epoch before writing (the banner or POST /api/machines/primary-hold/release end the wait by hand)");
    }
    if !chosen {
        eprintln!("[primary] this server is NOT the primary (epoch {})", m.role.epoch());
        if let Some(primary) = super::stopped::by(m) {
            eprintln!("[primary] it launched cards until a day ago and nobody ordered a move: nothing starts here while it takes {primary} for the primary");
        }
    }
}

pub fn install(app: &Arc<App>) {
    match build(app) {
        Ok(machines) => {
            app.services.put(Arc::new(machines.store.clone()));
            app.services.put(machines.role.clone());
            app.services.put(machines.hold.clone());
            app.services.put(machines.fence.clone());
            let machines = Arc::new(machines);
            let origin = machines.clone();
            app.services.put(Arc::new(CapabilityRevoker(Box::new(move |capability| {
                let m = origin.clone();
                Box::pin(async move { super::routes_delegated::revoke_capability(&m, &capability).await })
            }))));
            app.services.put(machines);
        }
        // Without its state the area answers 501 rather than a made-up list.
        Err(error) => eprintln!("[fleet] the machines area did not start: {error}"),
    }
}

/// The local row, if the database has one.
pub fn local_row(db: &Db) -> Option<String> {
    let host = topics_server_fleet::machine::host::hostname();
    db.read_blocking(move |c| c.query_row("SELECT id FROM machines WHERE hostname = ?", [&host], |r| r.get(0)).optional()).ok().flatten()
}

#[cfg(test)]
mod version_tests {
    use super::*;

    /// @covers RUSTSRV-13
    #[test]
    fn the_shell_names_the_version_of_an_installed_app() {
        let nowhere = Path::new("no-such-root");
        let shell = |name: &str| (name == "TOPICS_APP_VERSION").then(|| " 9.8.7 ".to_string());
        assert_eq!(version_from(nowhere, shell), "9.8.7");
        assert_eq!(version_from(nowhere, |_| None), "dev");
    }
}