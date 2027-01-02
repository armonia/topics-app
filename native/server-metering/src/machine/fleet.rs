//! What the processes of Topics take from the machine (`scripts/lib/usage/fleet-usage.ts`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use super::detached_lineage::{read_env_session_key, DetachedLineage, LineageHead};
use super::ports::{FleetHost, FleetSummaryInput};
use super::reaped_cpu::{read_child_cpu_seconds, ReapedCpu};
use super::util::{lock, now_ms};

const FLEET_TTL_MS: f64 = 4000.0;
const PS_TIMEOUT: Duration = Duration::from_millis(5000);
const FLEET_LOAD_MAX_AGE_MS: f64 = 30_000.0;
const FLEET_LOAD_STALE_GRACE_MS: f64 = 60_000.0;

/// One line of `ps`, as `parsePsRows` reads it.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PsRow {
    pub pid: i64,
    pub ppid: i64,
    #[serde(rename = "rssKB")]
    pub rss_kb: f64,
    pub cpu: f64,
    pub cpu_seconds: f64,
    pub command: String,
    #[serde(rename = "footprintKB")]
    pub footprint_kb: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OtherByProject {
    pub project_path: Value,
    pub process_count: Value,
    #[serde(rename = "memoryMB")]
    pub memory_mb: Value,
    pub core_units: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetLoadReading {
    pub core_units: f64,
    pub cores: f64,
    pub scripts_core_units: f64,
    pub other_core_units: f64,
    pub other_by_project: Vec<OtherByProject>,
    #[serde(rename = "memGB")]
    pub mem_gb: f64,
    pub at: f64,
}

#[cfg(target_os = "macos")]
mod mac {
    extern "C" {
        fn responsibility_get_pid_responsible_for_pid(pid: libc::pid_t) -> libc::pid_t;
    }

    fn rusage(pid: i64) -> Option<libc::rusage_info_v2> {
        let pid = i32::try_from(pid).ok()?;
        // SAFETY: the kernel fills a struct of the flavor asked for.
        unsafe {
            let mut info: libc::rusage_info_v2 = std::mem::zeroed();
            let pointer = std::ptr::addr_of_mut!(info).cast::<libc::rusage_info_t>();
            (libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, pointer) == 0).then_some(info)
        }
    }

    pub fn footprint(pid: i64) -> Option<f64> {
        rusage(pid).map(|i| i.ri_phys_footprint).filter(|b| *b > 0).map(|b| (b / 1024) as f64)
    }

    pub fn resident(pid: i64) -> Option<f64> {
        rusage(pid).map(|i| i.ri_resident_size).filter(|b| *b > 0).map(|b| (b / 1024) as f64)
    }

    pub fn disk_bytes(pid: i64) -> Option<f64> {
        rusage(pid).map(|i| i.ri_diskio_bytesread.saturating_add(i.ri_diskio_byteswritten) as f64)
    }

    pub fn started_at(pid: i64) -> Option<i64> {
        // The start time is in mach units since boot.
        let start = rusage(pid)?.ri_proc_start_abstime;
        #[allow(deprecated)]
        // SAFETY: both calls only read the clock and fill the struct given.
        let (now, ms_per_unit) = unsafe {
            let mut base = libc::mach_timebase_info { numer: 0, denom: 0 };
            libc::mach_timebase_info(&mut base);
            let ratio = if base.denom == 0 { 1.0 } else { f64::from(base.numer) / f64::from(base.denom) };
            (libc::mach_absolute_time(), ratio / 1e6)
        };
        Some((super::now_ms() - now.saturating_sub(start) as f64 * ms_per_unit).round() as i64)
    }

    pub fn responsible(pid: i64) -> Option<i64> {
        let pid = i32::try_from(pid).ok()?;
        // SAFETY: takes a pid, returns a pid or a negative number.
        let owner = unsafe { responsibility_get_pid_responsible_for_pid(pid) };
        (owner > 0).then_some(i64::from(owner))
    }

    pub fn cwd(pid: i64) -> Option<String> {
        const PATH_AT: usize = 152;
        let pid = i32::try_from(pid).ok()?;
        let mut buffer = [0u8; 2352]; // sizeof(struct proc_vnodepathinfo)
        // SAFETY: the buffer is as large as the size passed.
        let got = unsafe { libc::proc_pidinfo(pid, 9, 0, buffer.as_mut_ptr().cast(), buffer.len() as libc::c_int) };
        if got < PATH_AT as i32 + 1 {
            return None;
        }
        let path = &buffer[PATH_AT..PATH_AT + 1024];
        let end = path.iter().position(|b| *b == 0).unwrap_or(path.len());
        (end > 0).then(|| String::from_utf8_lossy(&path[..end]).into_owned())
    }
}

/// Physical footprint of a process. macOS only.
pub fn proc_footprint_kb(pid: i64) -> Option<f64> {
    #[cfg(target_os = "macos")]
    return mac::footprint(pid);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = pid;
        None
    }
}

/// Resident size of a process. macOS only.
pub fn proc_resident_kb(pid: i64) -> Option<f64> {
    #[cfg(target_os = "macos")]
    return mac::resident(pid);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = pid;
        None
    }
}

/// Bytes a process has read from and written to the disk since it started;
/// `None` where the kernel does not say.
pub fn proc_disk_bytes(pid: i64) -> Option<f64> {
    #[cfg(target_os = "macos")]
    return mac::disk_bytes(pid);
    #[cfg(target_os = "linux")]
    {
        let text = std::fs::read_to_string(format!("/proc/{pid}/io")).ok()?;
        let field = |name: &str| text.lines().find_map(|l| l.strip_prefix(name)?.trim().parse::<f64>().ok());
        Some(field("read_bytes:")? + field("write_bytes:")?)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// The app macOS holds responsible for a process. macOS only.
pub fn responsible_pid(pid: i64) -> Option<i64> {
    #[cfg(target_os = "macos")]
    return mac::responsible(pid);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = pid;
        None
    }
}

/// Working folder of a process: Linux and macOS.
pub fn proc_cwd(pid: i64) -> Option<String> {
    #[cfg(target_os = "linux")]
    return std::fs::read_link(format!("/proc/{pid}/cwd")).ok().map(|p| p.to_string_lossy().into_owned());
    #[cfg(target_os = "macos")]
    return mac::cwd(pid);
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// Linux counts process times in ticks of 1/100 s (`USER_HZ`).
#[cfg(target_os = "linux")]
const TICKS_PER_SECOND: f64 = 100.0;

/// The fields of `/proc/<pid>/stat` after the command name, which may hold spaces; index 0 is the state.
#[cfg(target_os = "linux")]
fn stat_fields(pid: i64) -> Option<Vec<String>> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    Some(stat.get(stat.rfind(')')? + 2..)?.split(' ').map(str::to_string).collect())
}

/// utime + stime in seconds; `None` off Linux, where `ps` already counts hundredths.
pub fn proc_cpu_seconds(pid: i64) -> Option<f64> {
    #[cfg(target_os = "linux")]
    {
        let fields = stat_fields(pid)?;
        Some((fields.get(11)?.parse::<f64>().ok()? + fields.get(12)?.parse::<f64>().ok()?) / TICKS_PER_SECOND)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        None
    }
}

/// When a pid started, epoch ms; `None` where the kernel does not say (another
/// user's process on macOS, Windows).
pub fn process_started_at(pid: i64) -> Option<i64> {
    #[cfg(target_os = "linux")]
    {
        let boot = std::fs::read_to_string("/proc/stat").ok()?;
        let boot: f64 = boot.lines().find_map(|l| l.strip_prefix("btime "))?.trim().parse().ok()?;
        let ticks: f64 = stat_fields(pid)?.get(19)?.parse().ok()?;
        Some((boot * 1000.0 + (ticks / TICKS_PER_SECOND) * 1000.0).round() as i64)
    }
    #[cfg(target_os = "macos")]
    {
        mac::started_at(pid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// CPU milliseconds this process has used so far (`process.cpuUsage`); `None`
/// where `getrusage` is not there.
pub fn own_cpu_ms() -> Option<f64> {
    #[cfg(unix)]
    {
        // SAFETY: getrusage fills the struct it is given.
        unsafe {
            let mut usage: libc::rusage = std::mem::zeroed();
            if libc::getrusage(libc::RUSAGE_SELF, &mut usage) != 0 {
                return None;
            }
            let ms = |t: libc::timeval| t.tv_sec as f64 * 1000.0 + t.tv_usec as f64 / 1000.0;
            Some(ms(usage.ru_utime) + ms(usage.ru_stime))
        }
    }
    #[cfg(not(unix))]
    None
}

/// CPU seconds of the children that already ended (`getrusage`).
fn children_cpu_seconds() -> Option<f64> {
    #[cfg(unix)]
    {
        // SAFETY: getrusage fills the struct it is given.
        unsafe {
            let mut usage: libc::rusage = std::mem::zeroed();
            if libc::getrusage(libc::RUSAGE_CHILDREN, &mut usage) != 0 {
                return None;
            }
            let seconds = |t: libc::timeval| t.tv_sec as f64 + t.tv_usec as f64 / 1e6;
            Some(seconds(usage.ru_utime) + seconds(usage.ru_stime))
        }
    }
    #[cfg(not(unix))]
    None
}

/// Runs `ps`; a probe that hangs is killed after five seconds.
pub fn ps_output() -> std::io::Result<String> {
    let mut child = std::process::Command::new("ps")
        .args(["-axo", "pid=,ppid=,rss=,pcpu=,time=,command="])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    let Some(mut stdout) = child.stdout.take() else { return Err(std::io::Error::other("no stdout")) };
    let (done, finished) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let read = std::io::Read::read_to_end(&mut stdout, &mut bytes).map(|_| bytes);
        let _ = done.send(read);
    });
    let answer = finished.recv_timeout(PS_TIMEOUT);
    if answer.is_err() {
        let _ = child.kill();
    }
    let _ = child.wait();
    let bytes = answer.map_err(|_| std::io::Error::other("ps probe timed out"))??;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[derive(Clone)]
struct Sample {
    at: f64,
    by_pid: HashMap<i64, f64>,
}

fn sample(at: f64, rows: &[PsRow]) -> Sample {
    Sample { at, by_pid: rows.iter().map(|r| (r.pid, r.cpu_seconds)).collect() }
}

fn instant_cpu(base: Option<&Sample>, now: f64) -> Option<impl Fn(&PsRow) -> Option<f64> + '_> {
    let base = base?;
    let dt = (now - base.at) / 1000.0;
    if dt <= 0.0 {
        return None;
    }
    Some(move |row: &PsRow| {
        let before = *base.by_pid.get(&row.pid)?;
        let d = row.cpu_seconds - before;
        Some(if d > 0.0 { (d / dt) * 100.0 } else { 0.0 })
    })
}

/// The last table read, for whoever needs the rows.
#[derive(Clone)]
pub struct FleetTable {
    pub at: f64,
    pub rows: Vec<PsRow>,
    /// Percent of one core per pid since the previous reading (`instantCpu`);
    /// a pid without a base to compare with is absent.
    pub instant_cpu: std::collections::HashMap<i64, f64>,
    /// What the registered probe read at the same instant (`setFleetTableProbe`).
    pub probed: Option<TableProbe>,
    /// The CPU of what was born and gone since the previous reading.
    pub gone: super::heat::GoneCpu,
}

/// What a reader that must see the machine at the same instant as `ps` asks for
/// (the consumption tree).
#[derive(Debug, Clone, Default)]
pub struct TableProbe {
    /// The machine's CPU ticks, `(busy, total)`: the total the rows are checked against.
    pub ticks: Option<(f64, f64)>,
    /// CPU seconds of the children each pid has reaped.
    pub child_seconds: Option<HashMap<i64, f64>>,
}

type Probe = Arc<dyn Fn(&[PsRow]) -> TableProbe + Send + Sync>;

type Source<T> = Option<Box<dyn Fn() -> Vec<T> + Send>>;
/// Shared, so that it can be called with nothing held.
type SharedSource<T> = Option<Arc<dyn Fn() -> Vec<T> + Send + Sync>>;

#[derive(Default)]
struct State {
    /// In registration order; a second registration keeps the place.
    sockets: Vec<(String, String)>,
    sessions: Source<Value>,
    scripts: Source<Value>,
    projects: SharedSource<String>,
    cached: Option<Value>,
    cached_at: f64,
    previous: Option<Sample>,
    children: Option<(f64, f64)>,
    last_table: Option<FleetTable>,
    lineage: DetachedLineage,
    /// The processes each chat left detached, as of the last reading.
    detached: BTreeMap<String, Vec<i64>>,
    reaped: ReapedCpu,
    reaped_at: Option<f64>,
    probe: Option<Probe>,
}

type Take = Box<dyn Fn() -> Result<Vec<PsRow>, String> + Send + Sync>;

/// The module state of the Bun file, held by whoever wires the slice.
pub struct Fleet {
    host: Arc<dyn FleetHost>,
    state: Mutex<State>,
    /// One probe at a time: whoever waits finds its answer in the cache.
    reading: Mutex<()>,
    take: Take,
    now: Box<dyn Fn() -> f64 + Send + Sync>,
    children: Box<dyn Fn() -> Option<f64> + Send + Sync>,
    pid: i64,
}

impl Fleet {
    pub fn new(host: Arc<dyn FleetHost>) -> Self {
        let parser = host.clone();
        Self {
            take: Box::new(move || {
                parser.record_spawn();
                let text = ps_output().map_err(|e| e.to_string())?;
                let mut rows = parser.parse_ps_rows(&text);
                for row in &mut rows {
                    if let Some(footprint) = proc_footprint_kb(row.pid) {
                        row.footprint_kb = Some(footprint);
                    }
                    // Linux `ps time=` counts whole seconds: the kernel's own counter has hundredths.
                    if let Some(cpu) = proc_cpu_seconds(row.pid) {
                        row.cpu_seconds = cpu;
                    }
                }
                Ok(rows)
            }),
            host,
            state: Mutex::default(),
            reading: Mutex::new(()),
            now: Box::new(now_ms),
            children: Box::new(children_cpu_seconds),
            pid: i64::from(std::process::id()),
        }
    }

    /// For tests: the probe, the clock, the ended children and the server's pid.
    pub fn with_sources(
        mut self,
        take: impl Fn() -> Result<Vec<PsRow>, String> + Send + Sync + 'static,
        now: impl Fn() -> f64 + Send + Sync + 'static,
        children: impl Fn() -> Option<f64> + Send + Sync + 'static,
        pid: i64,
    ) -> Self {
        self.take = Box::new(take);
        self.now = Box::new(now);
        self.children = Box::new(children);
        self.pid = pid;
        self
    }

    pub fn register_socket(&self, kind: &str, path: &str) {
        if path.is_empty() {
            return;
        }
        let mut state = lock(&self.state);
        match state.sockets.iter_mut().find(|(k, _)| k == kind) {
            Some(entry) => entry.1 = path.to_string(),
            None => state.sockets.push((kind.to_string(), path.to_string())),
        }
    }

    pub fn register_session_source(&self, source: impl Fn() -> Vec<Value> + Send + 'static) {
        lock(&self.state).sessions = Some(Box::new(source));
    }

    pub fn register_script_source(&self, source: impl Fn() -> Vec<Value> + Send + 'static) {
        lock(&self.state).scripts = Some(Box::new(source));
    }

    pub fn register_project_source(&self, source: impl Fn() -> Vec<String> + Send + Sync + 'static) {
        lock(&self.state).projects = Some(Arc::new(source));
    }

    /// The source reads the database, and whoever holds a reader of the database may be
    /// waiting for this table: nothing of the fleet is held while it is asked.
    fn known_projects(&self) -> Vec<String> {
        let source = lock(&self.state).projects.clone();
        source.map(|ask| ask()).unwrap_or_default()
    }

    pub fn set_table_probe(&self, probe: impl Fn(&[PsRow]) -> TableProbe + Send + Sync + 'static) {
        lock(&self.state).probe = Some(Arc::new(probe));
    }

    pub fn socket_paths(&self) -> Vec<String> {
        lock(&self.state).sockets.iter().map(|(_, path)| path.clone()).collect()
    }

    pub fn socket_path(&self, kind: &str) -> Option<String> {
        lock(&self.state).sockets.iter().find(|(k, _)| k == kind).map(|(_, path)| path.clone())
    }

    pub fn roots(&self, rows: &[PsRow], self_pid: i64) -> Vec<(String, i64)> {
        roots(&lock(&self.state).sockets, rows, self_pid)
    }

    pub fn last_table(&self) -> Option<FleetTable> {
        lock(&self.state).last_table.clone()
    }

    /// What each chat left detached: more heads for whoever bills by tree.
    pub fn detached_pids(&self) -> BTreeMap<String, Vec<i64>> {
        lock(&self.state).detached.clone()
    }

    pub fn cpu_cores(&self) -> f64 {
        self.host.machine_cores()
    }

    fn short_lived_percent(&self, state: &mut State, now: f64, cores: f64) -> f64 {
        let Some(seconds) = (self.children)().filter(|s| s.is_finite()) else { return 0.0 };
        let Some((at, before)) = state.children.replace((now, seconds)) else { return 0.0 };
        let dt = (now - at) / 1000.0;
        let d = seconds - before;
        if dt <= 0.0 || d <= 0.0 {
            return 0.0;
        }
        (d / dt / cores.max(1.0)) * 100.0
    }

    /// CPU reaped by the processes under our sidecars and sessions since the
    /// last reading, on the machine's 0-100 scale.
    fn reaped_percent(&self, state: &mut State, rows: &[PsRow], sessions: &[Value], now: f64, cores: f64) -> f64 {
        let mut children: HashMap<i64, Vec<i64>> = HashMap::new();
        for r in rows {
            children.entry(r.ppid).or_default().push(r.pid);
        }
        let mut stack: Vec<i64> = roots(&state.sockets, rows, self.pid).into_iter().map(|(_, pid)| pid).collect();
        stack.extend(sessions.iter().filter_map(|s| s["pid"].as_i64()));
        let mut ours = HashSet::new();
        while let Some(pid) = stack.pop() {
            if ours.insert(pid) {
                stack.extend(children.get(&pid).into_iter().flatten());
            }
        }
        // The server's own reaped children are already in `short_lived_percent`.
        ours.remove(&self.pid);
        let seconds = state.reaped.seconds(rows, &ours, &read_child_cpu_seconds);
        let dt = state.reaped_at.replace(now).map_or(0.0, |at| (now - at) / 1000.0);
        if dt <= 0.0 {
            return 0.0;
        }
        (seconds / dt / cores.max(1.0)) * 100.0
    }

    fn finish(&self, rows: Vec<PsRow>, base: Option<&Sample>, now: f64, project_paths: Vec<String>) -> Value {
        let mut state = lock(&self.state);
        let mut sessions = state.sessions.as_ref().map(|s| s()).unwrap_or_default();
        state.detached = with_detached(&mut state.lineage, &mut sessions, &rows);
        let scripts = state.scripts.as_ref().map(|s| s()).unwrap_or_default();
        let reaped = self.reaped_percent(&mut state, &rows, &sessions, now, self.host.machine_cores());
        let instant = instant_cpu(base, now);
        let mut usage = self.host.summarize(FleetSummaryInput {
            rows: &rows,
            roots: roots(&state.sockets, &rows, self.pid),
            instant_cpu: instant.as_ref().map(|f| f as &dyn Fn(&PsRow) -> Option<f64>),
            cores: self.host.machine_cores(),
            sessions,
            scripts,
            responsible_pid: cfg!(target_os = "macos").then_some(&responsible_pid as &dyn Fn(i64) -> Option<i64>),
            cwd_of: &proc_cwd,
            project_paths,
        });
        let instant_cpu = instant.as_ref().map(|of| rows.iter().filter_map(|r| Some((r.pid, of(r)?))).collect()).unwrap_or_default();
        drop(instant);
        let cores = number(&usage, "cpuCores");
        // The same for what the sidecars and the agents' CLIs reaped: their children are not ours to wait for.
        let short_lived = self.short_lived_percent(&mut state, now, cores);
        let cpu = number(&usage, "cpuPercent") + short_lived + reaped;
        // `/proc` and Mach ticks give a floor for what the others take.
        let other = match self.host.machine_cpu_percent().filter(|m| m.is_finite()) {
            Some(machine) => number(&usage, "otherCpuPercent").max(machine - cpu - number(&usage, "scriptsCpuPercent")),
            None => number(&usage, "otherCpuPercent"),
        };
        if let Value::Object(map) = &mut usage {
            map.insert("supported".into(), true.into());
            map.insert("cpuPercent".into(), cpu.into());
            map.insert("otherCpuPercent".into(), other.into());
        }
        let probed = state.probe.clone().map(|probe| probe(&rows));
        let gone = super::heat::GoneCpu { server: short_lived * cores.max(1.0), agents: reaped * self.host.machine_cores().max(1.0) };
        state.last_table = Some(FleetTable { at: now, rows, instant_cpu, probed, gone });
        state.cached = Some(usage.clone());
        state.cached_at = (self.now)();
        usage
    }

    fn unsupported(&self) -> Value {
        json!({
            "processCount": 0, "memoryMB": 0, "cpuPercent": 0, "cpuCores": self.host.machine_cores(), "memMetric": "rss",
            "roots": [], "sessions": [], "scriptsMB": 0, "scriptsProcessCount": 0, "scriptsCpuPercent": 0,
            "otherCpuPercent": 0, "otherByProject": [], "supported": false,
        })
    }

    fn fresh(&self, max_age_ms: f64) -> Option<Value> {
        let state = lock(&self.state);
        state.cached.clone().filter(|_| (self.now)() - state.cached_at < max_age_ms)
    }

    /// `getFleetUsage`. Blocking: call it from a blocking thread.
    pub fn usage(&self) -> Value {
        self.usage_within(FLEET_TTL_MS)
    }

    /// `usage`, with a reading no older than `max_age_ms`.
    pub fn usage_within(&self, max_age_ms: f64) -> Value {
        if cfg!(windows) {
            return self.unsupported();
        }
        if let Some(cached) = self.fresh(max_age_ms) {
            return cached;
        }
        let projects = self.known_projects();
        let _one = lock(&self.reading);
        if let Some(cached) = self.fresh(max_age_ms) {
            return cached;
        }
        self.read(projects).unwrap_or_else(|_| lock(&self.state).cached.clone().unwrap_or_else(|| self.unsupported()))
    }

    fn read(&self, projects: Vec<String>) -> Result<Value, String> {
        let now = (self.now)();
        let rows = (self.take)()?;
        if rows.is_empty() {
            return Ok(lock(&self.state).cached.clone().unwrap_or_else(|| self.unsupported()));
        }
        let base = lock(&self.state).previous.clone();
        if base.is_none() {
            std::thread::sleep(Duration::from_millis(200));
            let second = (self.take)()?;
            if !second.is_empty() {
                let base = sample(now, &rows);
                let at = (self.now)();
                lock(&self.state).previous = Some(sample(at, &second));
                return Ok(self.finish(second, Some(&base), at, projects));
            }
        }
        let current = sample(now, &rows);
        let usage = self.finish(rows, base.as_ref(), now, projects);
        let mut state = lock(&self.state);
        state.previous = Some(current);
        state.cached_at = (self.now)();
        Ok(usage)
    }

    /// The load for admission: a stale cache starts a refresh and answers with
    /// what it has, or nothing past the grace.
    pub fn load(self: &Arc<Self>) -> Option<FleetLoadReading> {
        if cfg!(windows) {
            return None;
        }
        let (cached, at) = {
            let state = lock(&self.state);
            (state.cached.clone(), state.cached_at)
        };
        let age = (self.now)() - at;
        if cached.is_none() || age >= FLEET_LOAD_MAX_AGE_MS {
            let fleet = self.clone();
            std::thread::spawn(move || fleet.usage());
            if cached.is_none() || age >= FLEET_LOAD_STALE_GRACE_MS {
                return None;
            }
        }
        let cached = cached.filter(|c| c["supported"].as_bool() == Some(true))?;
        let cores = number(&cached, "cpuCores").max(1.0);
        let units = |percent: f64| (percent / 100.0) * cores;
        Some(FleetLoadReading {
            core_units: units(number(&cached, "cpuPercent")),
            cores,
            scripts_core_units: units(number(&cached, "scriptsCpuPercent")),
            other_core_units: units(number(&cached, "otherCpuPercent")),
            other_by_project: cached["otherByProject"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|p| OtherByProject {
                    project_path: p["projectPath"].clone(),
                    process_count: p["processCount"].clone(),
                    memory_mb: p["memoryMB"].clone(),
                    core_units: units(number(p, "cpuPercent")),
                })
                .collect(),
            mem_gb: (number(&cached, "memoryMB") + number(&cached, "scriptsMB")) / 1024.0,
            at,
        })
    }

    pub fn session_core_units(&self) -> Vec<f64> {
        let state = lock(&self.state);
        let Some(cached) = state.cached.as_ref().filter(|c| c["supported"].as_bool() == Some(true)) else { return Vec::new() };
        let cores = number(cached, "cpuCores").max(1.0);
        cached["sessions"].as_array().into_iter().flatten().filter_map(|s| s["cpuPercent"].as_f64()).map(|p| (p / 100.0) * cores).collect()
    }
}

/// Adds to each session what it left detached, and a session for a chat that
/// has only that left.
fn with_detached(lineage: &mut DetachedLineage, sessions: &mut Vec<Value>, rows: &[PsRow]) -> BTreeMap<String, Vec<i64>> {
    let head = |s: &Value| Some(LineageHead { session_key: s["sessionId"].as_str()?.to_string(), pid: s["pid"].as_i64()? });
    let heads: Vec<LineageHead> = sessions.iter().filter_map(head).collect();
    let detached = lineage.observe(rows, &heads, &read_env_session_key);
    for (session_key, pids) in &detached {
        match sessions.iter_mut().find(|s| s["sessionId"].as_str() == Some(session_key)) {
            Some(session) => session["extraPids"] = json!(pids),
            None => sessions.push(json!({ "sessionId": session_key, "name": session_key, "pid": pids[0], "extraPids": &pids[1..] })),
        }
    }
    detached
}

fn number(value: &Value, key: &str) -> f64 {
    value[key].as_f64().unwrap_or(0.0)
}

fn roots(sockets: &[(String, String)], rows: &[PsRow], self_pid: i64) -> Vec<(String, i64)> {
    let mut out = vec![("server".to_string(), self_pid)];
    for (kind, socket) in sockets {
        if let Some(hit) = rows.iter().find(|r| r.pid != self_pid && r.command.contains(socket.as_str())) {
            out.push((kind.clone(), hit.pid));
        }
    }
    out
}

#[cfg(all(test, unix))]
mod tests {
    use std::sync::mpsc;

    use topics_server_core::{rusqlite, Db};

    use super::*;

    struct OneRow;

    impl FleetHost for OneRow {
        fn parse_ps_rows(&self, _text: &str) -> Vec<PsRow> {
            Vec::new()
        }
        fn summarize(&self, input: FleetSummaryInput<'_>) -> Value {
            json!({ "cpuCores": 1, "cpuPercent": 0, "otherCpuPercent": 0, "scriptsCpuPercent": 0, "projects": input.project_paths })
        }
        fn machine_cores(&self) -> f64 {
            1.0
        }
        fn machine_cpu_percent(&self) -> Option<f64> {
            None
        }
    }

    /// Every reader of the database held by a reading that needs the table, while the
    /// table needs a reader to know the projects: nobody would give anything back.
    ///
    /// @covers RUSTSRV-10
    #[test]
    fn the_table_of_the_processes_is_not_kept_while_the_projects_are_read() {
        const SOON: Duration = Duration::from_secs(20);
        const READERS: usize = 4;
        let file = std::env::temp_dir().join(format!("metering-fleet-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&file);
        rusqlite::Connection::open(&file).unwrap().execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE projects (path TEXT); INSERT INTO projects VALUES ('/w/acme')").unwrap();
        let db = Db::new(Some(file), []);
        let row = PsRow { pid: 1, command: "init".into(), ..PsRow::default() };
        let fleet = Arc::new(Fleet::new(Arc::new(OneRow)).with_sources(move || Ok(vec![row.clone()]), || 0.0, || None, 1));

        let (asked, asks) = mpsc::channel();
        let (go_on, wait) = mpsc::channel::<()>();
        let (source, wait) = (db.clone(), Mutex::new(wait));
        fleet.register_project_source(move || {
            let _ = asked.send(());
            // Until the test lets go of its end.
            let _ = lock(&wait).recv();
            source.read_blocking(|c| c.query_row("SELECT path FROM projects", [], |r| r.get(0))).map(|path| vec![path]).unwrap_or_default()
        });
        let (told, ended) = mpsc::channel();
        std::thread::spawn({
            let (fleet, told) = (fleet.clone(), told.clone());
            move || told.send(fleet.usage())
        });
        asks.recv_timeout(SOON).unwrap();
        let (held, holds) = mpsc::channel();
        for _ in 0..READERS {
            let (db, fleet, told, held) = (db.clone(), fleet.clone(), told.clone(), held.clone());
            std::thread::spawn(move || {
                let usage = db.read_blocking(|_| {
                    held.send(()).unwrap();
                    Ok(fleet.usage())
                });
                told.send(usage.unwrap())
            });
        }
        (0..READERS).for_each(|_| holds.recv_timeout(SOON).unwrap());
        drop(go_on);
        for _ in 0..=READERS {
            let usage = ended.recv_timeout(Duration::from_secs(8)).expect("the readers and the table wait for each other");
            assert_eq!(usage["projects"], json!(["/w/acme"]));
        }
    }
}
