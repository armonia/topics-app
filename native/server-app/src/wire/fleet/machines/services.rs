//! The state of the area, built once at boot.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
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
use topics_server_fleet::primary::boot_hold::{BootHold, HoldDeps};
use topics_server_fleet::primary::fence::Fence;
use topics_server_fleet::primary::replaced::ReplacedDeps;
use topics_server_fleet::primary::markers::{read_retired, RetiredPhase};
use topics_server_fleet::primary::replica::{replica_commands_from_env, run_replica_command};
use topics_server_fleet::primary::role::{write_local_machine_id, PrimaryRole, RoleDeps};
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
    pub switch: Option<Arc<Switch>>,
    pub host: Arc<ports::Server>,
    /// One claim and one switch at a time.
    pub claiming: AtomicBool,
    pub switching: AtomicBool,
    pub revocations: Arc<Running>,
    pairings: Mutex<HashMap<String, Pairing>>,
    pub overview: super::routes::OverviewMemory,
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
    let pinned = std::env::var("TOPICS_PINNED_APP_VERSION").unwrap_or_default().trim().to_string();
    if !pinned.is_empty() {
        return pinned;
    }
    std::fs::read_to_string(root.join("package.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|p| p["version"].as_str().map(str::to_string))
        // A packaged build has no `package.json`: the shell that starts the
        // server says its version.
        .or_else(|| std::env::var("TOPICS_APP_VERSION").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()))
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
    let app_data_dir = dirs::app_data_dir();
    let tooling_dir = shared_tooling_dir();
    let store = MachineStore::new(db.clone(), app.root.clone(), Arc::new(ports::Cpu));
    // A server fenced by the marker writes nothing: it reads the row it has, so
    // that the way out (`primary reclaim`) is there.
    let fenced = read_retired(&app_data_dir).is_some_and(|marker| marker.phase != RetiredPhase::SetAside);
    let local = if fenced {
        run_now(store.get_local()).ok_or("no runtime for the local machine row")?.map_err(|e| e.to_string())?.ok_or("no local machine row")?
    } else {
        run_now(store.upsert_local()).ok_or("no runtime for the local machine row")?.map_err(|e| e.to_string())?
    };
    let local_id = local.id.as_str().unwrap_or_default().to_string();
    write_local_machine_id(&app_data_dir, &local_id, &|line| eprintln!("{line}"));

    let id = local_id.clone();
    let role = Arc::new(PrimaryRole::new(RoleDeps::new(
        Arc::new(Mutex::new(writer(&database)?)),
        app_data_dir.join("primary-state.json"),
        move || id.clone(),
    ))?);
    let hold = Arc::new(BootHold::new(role.clone()));
    let host = Arc::new(ports::Server::new(Arc::downgrade(app), database.clone()));
    let fence = Arc::new(Fence::new(role.clone(), hold.clone(), host.clone(), app_data_dir.clone()));
    // The fence of the marker is up from the start (`bootPrimaryChange`).
    fence.set(read_retired(&app_data_dir));
    host.booted();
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
    let switch = Switch::new(Arc::new(ports::InstanceList)).map_err(|e| eprintln!("[primary] the switch is not available: {e}")).ok().map(Arc::new);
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
        host,
        claiming: AtomicBool::new(false),
        switching: AtomicBool::new(false),
        revocations: Arc::default(),
        pairings: Mutex::default(),
        overview: Default::default(),
        db,
    };
    start_primary(&machines, &local_id);
    Ok(machines)
}

fn hold_announcer(events: Events) -> impl Fn(&topics_server_fleet::api::primary::PrimaryHoldStatus) + Send + Sync + 'static {
    move |hold| events.publish(json!({ "type": "primary:hold", "hold": hold, "payload_version": 1 }))
}

/// `boot/core.ts`: with the lease the boot waits for the lease, without it a
/// returning primary waits for its paired nodes.
fn start_primary(m: &Machines, local_id: &str) {
    let on_change = || Box::new(hold_announcer(m.events.clone()));
    let chosen = m.role.is_primary();
    let mut leased = false;
    if !ports::quiet_mode() {
        let secrets = Arc::new(ports::SecretFiles(m.app.clone()));
        let deps = lease::deps_from_env(&ports::lease_settings(), local_id, secrets);
        let wiring = Wiring {
            role: m.role.clone(),
            hold: m.hold.clone(),
            host: m.host.clone(),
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
    if !leased && chosen && m.role.epoch() > 0 && !nodes(&m.db, &m.state_dir, local_id).is_empty() && !ports::quiet_mode() {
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
        eprintln!("[primary] waiting for every paired node to confirm this epoch before writing (the banner or POST /api/machines/primary-hold/release end the wait by hand)");
    }
    if !chosen {
        eprintln!("[primary] this server is NOT the primary (epoch {})", m.role.epoch());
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
mod env_tests {
    use super::*;

    #[test]
    fn the_version_is_pinned_then_read_then_told_by_the_shell() {
        let root = std::env::temp_dir().join(format!("server-version-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::env::set_var("TOPICS_APP_VERSION", " 3.2.1 ");
        assert_eq!(server_version(&root), "3.2.1");
        std::fs::write(root.join("package.json"), r#"{"version":"1.0.0"}"#).unwrap();
        assert_eq!(server_version(&root), "1.0.0");
        std::env::set_var("TOPICS_PINNED_APP_VERSION", "9.9.9");
        assert_eq!(server_version(&root), "9.9.9");
        std::env::remove_var("TOPICS_PINNED_APP_VERSION");
        std::env::remove_var("TOPICS_APP_VERSION");
        let _ = std::fs::remove_dir_all(root);
    }
}

#[cfg(test)]
mod frame_tests {
    use super::*;
    use topics_server_fleet::api::primary::PrimaryHoldNode;

    #[tokio::test(flavor = "multi_thread")]
    async fn a_primary_waiting_for_its_nodes_says_so_to_the_windows() {
        let (app, heard) = crate::wire::nodes::heard_app("primary-hold").await;
        let hold = app.services.get::<BootHold>();
        hold.start(HoldDeps {
            paired_nodes: Box::new(|| vec![PrimaryHoldNode { id: "n".into(), name: "node".into() }]),
            node_for: Box::new(|_| None),
            on_change: Box::new(hold_announcer(app.ctx.events.clone())),
            log: Box::new(|_| {}),
            on_released_by_hand: None,
        });
        let frame = heard.first("primary:hold").await;
        assert_eq!((frame["payload_version"].as_i64(), frame["hold"]["active"].as_bool()), (Some(1), Some(true)), "{frame}");
    }
}
