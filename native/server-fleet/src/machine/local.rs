//! This machine for real: the probe environment (`machine-security-env.ts`),
//! the route (`routes/machine-security.ts`) and the round of
//! `boot/machine-health.ts`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::Value;
use topics_server_core::{dirs, js, Db};

use super::alerts::SecurityAlertsRound;
use super::exposure::{self, MeasureMemory, TcpPortProbe};
use super::health::{self, CardRun, HealthDeps, HealthTarget, Sample};
use super::security::{self, probe_machine_security, Clock, ProbeEnv, ProbeIo, PROBE_TIMEOUT};
use super::settings::parse_machine_health_settings;
use super::store::{Machine, MachineStore};
use super::{host, metrics, ssh};
use crate::api::machine::{MachineSecurityReport, RunResult};
use crate::ports::machine::{BoundedRunner, Calendar, Fut, HostGauges, MachineSettings, MemoryPressure, NodeAccess, RoundMachines, Versions};

const ROUTE_TTL_MS: i64 = 60_000;
const REMOTE_PROBE_TIMEOUT: Duration = Duration::from_secs(30);
const REMOTE_METRICS_TIMEOUT: Duration = Duration::from_secs(5);
pub const MACHINE_SECURITY_PATH: &str = "/api/system/machine-security";

struct LocalIo(Arc<dyn BoundedRunner>);

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Option<T> + Send + 'static) -> Option<T> {
    tokio::task::spawn_blocking(work).await.ok().flatten()
}

impl ProbeIo for LocalIo {
    fn run(&self, argv: Vec<String>, timeout: Option<Duration>) -> Fut<'_, RunResult> {
        self.0.run(argv, timeout.unwrap_or(PROBE_TIMEOUT))
    }

    fn read_file(&self, path: String) -> Fut<'_, Option<String>> {
        Box::pin(blocking(move || std::fs::read(path).ok().map(|b| String::from_utf8_lossy(&b).into_owned())))
    }

    fn list_dir(&self, path: String) -> Fut<'_, Option<Vec<String>>> {
        Box::pin(blocking(move || Some(std::fs::read_dir(path).ok()?.filter_map(|e| Some(e.ok()?.file_name().to_string_lossy().into_owned())).collect())))
    }

    fn mtime_ms(&self, path: String) -> Fut<'_, Option<f64>> {
        Box::pin(blocking(move || {
            let modified = std::fs::metadata(path).ok()?.modified().ok()?;
            Some(modified.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs_f64() * 1000.0)
        }))
    }
}

/// The functions of other slices the local probes call.
#[derive(Clone)]
pub struct ProbeDeps {
    pub runner: Arc<dyn BoundedRunner>,
    pub settings: Arc<dyn MachineSettings>,
    pub calendar: Arc<dyn Calendar>,
    pub versions: Arc<dyn Versions>,
    pub pressure: Arc<dyn MemoryPressure>,
}

/// The settings are read at every probe: turning a feature on needs no restart.
pub fn local_probe_env(deps: &ProbeDeps, app_data_dir: &Path) -> ProbeEnv {
    ProbeEnv {
        platform: host::platform().into(),
        io: Arc::new(LocalIo(deps.runner.clone())),
        app_data_dir: app_data_dir.to_string_lossy().into_owned(),
        now: Arc::new(js::now_ms),
        machine_health: Some(parse_machine_health_settings(deps.settings.machine_health().as_deref())),
        home_dir: dirs::home().to_string_lossy().into_owned(),
        calendar: deps.calendar.clone(),
        versions: deps.versions.clone(),
        pressure: deps.pressure.clone(),
    }
}

pub type ProbeNow = Arc<dyn Fn() -> Fut<'static, MachineSecurityReport> + Send + Sync>;

/// `GET /api/system/machine-security`: kept for a minute, and calls while a
/// probe runs share it. One per data folder; the health round uses the same.
#[derive(Clone)]
pub struct MachineSecurityRoute {
    probe: ProbeNow,
    now: Clock,
    cache: Arc<tokio::sync::Mutex<Option<(i64, MachineSecurityReport)>>>,
}

impl MachineSecurityRoute {
    pub fn new(probe: ProbeNow, now: Clock) -> Self {
        Self { probe, now, cache: Arc::default() }
    }

    pub fn local(deps: ProbeDeps, app_data_dir: PathBuf) -> Self {
        let probe: ProbeNow = Arc::new(move || {
            let env = local_probe_env(&deps, &app_data_dir);
            Box::pin(async move { probe_machine_security(&env).await })
        });
        Self::new(probe, Arc::new(js::now_ms))
    }

    /// Callers queue on the lock: whoever arrives during a probe reads its answer.
    pub async fn report(&self) -> MachineSecurityReport {
        let mut cache = self.cache.lock().await;
        if let Some((at, report)) = cache.as_ref() {
            if (self.now)() - at < ROUTE_TTL_MS {
                return report.clone();
            }
        }
        let at = (self.now)();
        let report = (self.probe)().await;
        *cache = Some((at, report.clone()));
        report
    }

    /// The body of the answer, when the request is this route's.
    pub async fn handle(&self, method: &str, path: &str) -> Option<String> {
        if method != "GET" || path != MACHINE_SECURITY_PATH {
            return None;
        }
        Some(js::stringify(&serde_json::to_value(self.report().await).unwrap_or(Value::Null)))
    }
}

/// Where the tray and the node tooling keep their files, whatever the data folder.
pub fn shared_tooling_dir() -> PathBuf {
    std::env::var_os("TOPICS_TOOLING_DIR").filter(|v| !v.is_empty()).map_or_else(|| dirs::home().join(".topics"), PathBuf::from)
}

#[derive(Default)]
struct Seen {
    ssh_servers: Vec<(String, ssh::SshServer)>,
    base_urls: HashMap<String, Option<String>>,
    last_ssh: HashMap<String, MachineSecurityReport>,
}

/// The dependencies of the health round as `startMachineHealth` wires them.
pub struct HealthRound {
    pub store: MachineStore,
    pub db: Db,
    pub app_data_dir: PathBuf,
    pub tooling_dir: PathBuf,
    pub probes: ProbeDeps,
    pub route: MachineSecurityRoute,
    pub nodes: Arc<dyn NodeAccess>,
    pub gauges: Arc<dyn HostGauges>,
    pub alerts: SecurityAlertsRound,
    seen: Mutex<Seen>,
    exposure: MeasureMemory,
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or("").to_string()
}

impl HealthRound {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        store: MachineStore,
        db: Db,
        app_data_dir: PathBuf,
        tooling_dir: PathBuf,
        probes: ProbeDeps,
        route: MachineSecurityRoute,
        nodes: Arc<dyn NodeAccess>,
        gauges: Arc<dyn HostGauges>,
        alerts: SecurityAlertsRound,
    ) -> Self {
        Self { store, db, app_data_dir, tooling_dir, probes, route, nodes, gauges, alerts, seen: Mutex::default(), exposure: Mutex::default() }
    }

    fn seen(&self) -> MutexGuard<'_, Seen> {
        self.seen.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn ssh_server(&self, id: &str) -> Option<ssh::SshServer> {
        self.seen().ssh_servers.iter().find(|(k, _)| k == id).map(|(_, s)| s.clone())
    }

    fn base_url(&self, id: &str) -> String {
        self.seen().base_urls.get(id).cloned().flatten().unwrap_or_default()
    }

    fn pool_state(&self) -> Option<String> {
        std::fs::read_to_string(self.tooling_dir.join("node-pool").join("state.json")).ok()
    }

    /// A paired node with no seat in the cloud pool: the only one with a minute log.
    fn is_home_pc(&self, machine_id: &str) -> bool {
        let Some(state) = self.pool_state().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { return true };
        !state["slots"].as_object().is_some_and(|slots| slots.values().any(|s| s["machine_id"] == machine_id))
    }

    fn is_cloud(&self, machine: &Machine) -> bool {
        machine.base_url.as_str().is_some_and(|u| self.nodes.is_cloud_base_url(u))
    }

    async fn node_json(&self, id: &str, path: &str, timeout: Duration) -> Option<Value> {
        let base = self.base_url(id);
        let (status, body) = self.nodes.get_json(id, &base, path, timeout).await?;
        ((200..300).contains(&status)).then_some(body)
    }
}

impl HealthDeps for HealthRound {
    fn targets(&self) -> Fut<'_, Vec<HealthTarget>> {
        Box::pin(async move {
            // Servers without Topics, read every round so an edit needs no restart.
            let mut servers: Vec<(String, ssh::SshServer)> = Vec::new();
            for server in ssh::read_ssh_servers(&self.app_data_dir) {
                let id = ssh::ssh_server_id(&server);
                match servers.iter_mut().find(|(k, _)| *k == id) {
                    Some(entry) => entry.1 = server,
                    None => servers.push((id, server)),
                }
            }
            let mut targets = Vec::new();
            let mut base_urls = HashMap::new();
            match self.store.upsert_local().await {
                Ok(local) => {
                    let local_id = text(&local.id);
                    targets.push(HealthTarget { id: local_id.clone(), name: text(&local.name), kind: "local" });
                    for m in self.store.list().await.unwrap_or_default() {
                        let url = text(&m.base_url);
                        if text(&m.id) != local_id && !url.is_empty() && !self.is_cloud(&m) {
                            targets.push(HealthTarget { id: text(&m.id), name: text(&m.name), kind: "remote" });
                            base_urls.insert(text(&m.id), Some(url));
                        }
                    }
                }
                Err(error) => self.log(&format!("[machines-health] machines not read: {error}")),
            }
            targets.extend(servers.iter().map(|(id, s)| HealthTarget { id: id.clone(), name: s.host.clone(), kind: "remote" }));
            let mut seen = self.seen();
            seen.ssh_servers = servers;
            seen.base_urls = base_urls;
            targets
        })
    }

    fn read_metrics<'a>(&'a self, target: &'a HealthTarget) -> Fut<'a, Option<(Option<f64>, Option<f64>)>> {
        Box::pin(async move {
            if self.ssh_server(&target.id).is_some() {
                return None;
            }
            if target.kind == "local" {
                let local = metrics::read_local_metrics(js::now_ms(), self.gauges.as_ref());
                return Some((local.cpu_pct, local.mem_pct));
            }
            let answer = self.node_json(&target.id, "/api/system/machine-metrics", REMOTE_METRICS_TIMEOUT).await?;
            let found = answer.get("metrics").filter(|m| m.is_object())?;
            let cpu = found["cpuPct"].as_f64();
            if !found["memPct"].is_null() {
                return Some((cpu, found["memPct"].as_f64()));
            }
            // An old node cannot read its own memory: its process list stands in.
            let readout = self.node_json(&target.id, "/api/system/machine-readout", REMOTE_METRICS_TIMEOUT).await;
            Some((cpu, readout.as_ref().and_then(metrics::mem_pct_from_readout)))
        })
    }

    fn external_samples<'a>(&'a self, target: &'a HealthTarget, since_s: i64) -> Fut<'a, Vec<Sample>> {
        Box::pin(async move {
            if target.kind == "local" || self.ssh_server(&target.id).is_some() || !self.is_home_pc(&target.id) {
                return Vec::new();
            }
            let log = self.tooling_dir.join("usage-history").join("pc-history.jsonl");
            std::fs::read_to_string(log).map(|t| health::samples_from_minute_log(&t, since_s)).unwrap_or_default()
        })
    }

    fn probe<'a>(&'a self, target: &'a HealthTarget) -> Fut<'a, Option<MachineSecurityReport>> {
        Box::pin(async move {
            if target.kind == "local" {
                return Some(self.route.report().await);
            }
            if let Some(server) = self.ssh_server(&target.id) {
                let control = ssh::resolve_ssh_control_dir(&self.app_data_dir);
                let base = local_probe_env(&self.probes, &self.app_data_dir);
                let last = self.seen().last_ssh.get(&target.id).cloned();
                let report = ssh::probe_ssh_server(&base, &server, self.probes.runner.clone(), control, last).await;
                self.seen().last_ssh.insert(target.id.clone(), report.clone());
                return Some(report);
            }
            let base = self.base_url(&target.id);
            let (status, body) = self.nodes.get_json(&target.id, &base, MACHINE_SECURITY_PATH, REMOTE_PROBE_TIMEOUT).await?;
            // A 404 means the node's build predates the route: an answer worth recording.
            let report = if status == 404 {
                security::probe_unavailable_report(js::now_ms())
            } else if (200..300).contains(&status) {
                serde_json::from_value(body).ok()?
            } else {
                return None;
            };
            let public = self.pool_state().and_then(|s| exposure::pool_ip_of(&s, &target.id));
            Some(exposure::apply_exposure(report, public.as_deref(), Arc::new(TcpPortProbe), js::now_ms(), &self.exposure).await)
        })
    }

    fn attempts_today(&self, since_ms: i64) -> Fut<'_, Vec<CardRun>> {
        Box::pin(async move {
            self.db.read(move |db| health::card_runs_today(db, since_ms)).await.unwrap_or_else(|error| {
                self.log(&format!("[machines-health] cards not read: {error}"));
                Vec::new()
            })
        })
    }

    fn attribute<'a>(&'a self, machine_id: Option<&'a str>) -> Fut<'a, Option<String>> {
        Box::pin(async move {
            let local = text(&self.store.upsert_local().await.ok()?.id);
            let Some(id) = machine_id.filter(|id| *id != local) else { return Some(local) };
            let row = self.store.get(id).await.ok()??;
            if self.is_cloud(&row) {
                return None;
            }
            // A row without an address is an old name of this same computer.
            Some(if text(&row.base_url).is_empty() { local } else { text(&row.id) })
        })
    }

    fn on_round(&self, machines: RoundMachines) -> Fut<'_, Result<(), String>> {
        Box::pin(async move { self.alerts.run(&machines).await })
    }

    fn now(&self) -> i64 {
        js::now_ms()
    }

    fn calendar(&self) -> &dyn Calendar {
        self.probes.calendar.as_ref()
    }

    fn log(&self, line: &str) {
        eprintln!("{line}");
    }
}
