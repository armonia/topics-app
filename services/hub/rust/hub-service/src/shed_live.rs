//! Il freno vivo (R5): la sonda vera sul Mac, gli effetti veri (segnali, registro, note, diario, campione del minuto) e i
//! giri del servizio. Prima stavano nel Node dell'hub (server.mjs: shedTick 30 s, memTick 5 s, macSampler, trustTick 2 min).
//! Chi è di chi (owner.mjs), il riepilogo per WhatsApp e l'attendibilità dei processi li calcola `bin/hub-tick.mjs`, un
//! processo per giro: qui i tempi, le soglie e ogni segnale.
use hub_core::conf::Conf;
use crate::shed::{Analysis, Effects, Job, Mac, MemQuick, Probe, SampleIn, Shed, Sig, SlotFile, State, Verdict, swap_verdict};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

/// Un comando con un tempo massimo: `None` = non partito, scaduto o ucciso da un segnale; altrimenti (codice, stdout).
pub fn run_timeout(bin: &str, args: &[String], timeout: Duration, stdin: Option<&str>) -> Option<(i32, String)> {
    let mut child = Command::new(bin).args(args).stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    if let (Some(text), Some(mut w)) = (stdin, child.stdin.take()) {
        let _ = w.write_all(text.as_bytes());
    }
    let mut out = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = out.read_to_string(&mut s);
        s
    });
    let t0 = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(st)) => return st.code().map(|c| (c, reader.join().unwrap_or_default())),
            Ok(None) if t0.elapsed() < timeout => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn s(x: &str) -> String {
    x.to_string()
}

pub fn parse_vm_stat(text: &str) -> HashMap<&'static str, f64> {
    let mut m = HashMap::new();
    let page = text.split("page size of ").nth(1).and_then(|r| r.split_whitespace().next()).and_then(|x| x.parse().ok()).unwrap_or(16384.0);
    m.insert("page", page);
    for (k, label) in [("swapins", "Swapins"), ("compressor", "Pages occupied by compressor"), ("free", "Pages free"), ("inactive", "Pages inactive"), ("speculative", "Pages speculative")] {
        if let Some(v) = text.lines().find_map(|l| l.strip_prefix(label)?.strip_prefix(':')).and_then(|r| r.trim().trim_end_matches('.').parse().ok()) {
            m.insert(k, v);
        }
    }
    m
}

fn swap_mb(text: &str, key: &str) -> Option<f64> {
    text.split(&format!("{key} = ")).nth(1)?.split('M').next()?.trim().parse().ok()
}

pub fn read_mac(now: f64) -> Option<Mac> {
    let vm = run_timeout("/usr/bin/vm_stat", &[], Duration::from_secs(4), None)?.1;
    let sw = run_timeout("/usr/sbin/sysctl", &[s("-n"), s("vm.swapusage")], Duration::from_secs(4), None).map(|x| x.1).unwrap_or_default();
    let v = parse_vm_stat(&vm);
    let mut load = [0f64; 3];
    // SAFETY: getloadavg scrive al più 3 double nel buffer passato.
    let n = unsafe { libc::getloadavg(load.as_mut_ptr(), 3) };
    let cores = std::thread::available_parallelism().map(|c| c.get() as f64).unwrap_or(1.0);
    let load1 = if n >= 1 { load[0] } else { 0.0 };
    let page = v["page"];
    let avail = v.get("free").map(|f| ((f + v.get("inactive").unwrap_or(&0.0) + v.get("speculative").unwrap_or(&0.0)) * page) / 1e9);
    Some(Mac {
        at: now,
        cores,
        load1,
        load_per_core: load1 / cores,
        avail_gb: avail,
        page_size: page,
        swapins: v.get("swapins").copied(),
        compressor_pages: v.get("compressor").copied(),
        swap_used_mb: swap_mb(&sw, "used"),
        swap_total_mb: swap_mb(&sw, "total"),
    })
}

/// Ora di partenza di più pid con un ps solo. `None` = ps non ha risposto; ps esce 1 se nessun pid è vivo (Map vuota).
pub fn start_times(pids: &[u32]) -> Option<HashMap<u32, String>> {
    let mut ids: Vec<u32> = pids.iter().copied().filter(|p| *p > 1).collect();
    ids.sort_unstable();
    ids.dedup();
    if ids.is_empty() {
        return Some(HashMap::new());
    }
    let list = ids.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(",");
    let (code, out) = run_timeout("/bin/ps", &[s("-o"), s("pid=,lstart="), s("-p"), list], Duration::from_secs(4), None)?;
    if code > 1 {
        return None;
    }
    Some(
        out.lines()
            .filter_map(|l| {
                let l = l.trim();
                let (pid, rest) = l.split_once(char::is_whitespace)?;
                Some((pid.parse().ok()?, rest.trim().to_string()))
            })
            .collect(),
    )
}

pub struct RealProbe {
    pub node: String,
    pub hub_dir: PathBuf,
    samples: Vec<Mac>,
}

impl RealProbe {
    pub fn new(node: String, hub_dir: PathBuf) -> Self {
        RealProbe { node, hub_dir, samples: Vec::new() }
    }
    fn sample(&mut self) -> Option<Mac> {
        let m = read_mac(now_ms())?;
        self.samples.retain(|x| m.at - x.at < 180000.0);
        self.samples.push(m.clone());
        Some(m)
    }
    fn slot_dir() -> PathBuf {
        PathBuf::from(std::env::var("TOPICS_GATE_SLOT_DIR").unwrap_or_else(|_| "/tmp/topics-gate-slots".into()))
    }
}

pub fn parse_analysis(text: &str) -> Option<Analysis> {
    let v: Value = serde_json::from_str(text).ok()?;
    let live = v["live"].as_array()?.iter().filter_map(|x| x.as_u64().map(|p| p as u32)).collect();
    let jobs = v["jobs"].as_array().map(|a| a.iter().filter_map(|j| serde_json::from_value::<Job>(j.clone()).ok()).collect()).unwrap_or_default();
    Some(Analysis { live, jobs, cores_by: v["coresBy"].clone(), top3: v["top3"].clone(), slots: v["slots"].clone() })
}

impl Probe for RealProbe {
    fn mac(&mut self) -> Option<Mac> {
        self.sample()
    }
    fn verdict(&mut self) -> Verdict {
        swap_verdict(&self.samples, now_ms())
    }
    fn analyze(&mut self, mem: bool) -> Option<Analysis> {
        let mut args = vec![self.hub_dir.join("bin/hub-tick.mjs").to_string_lossy().into_owned(), s("analyze")];
        if mem {
            args.push(s("--mem"));
        }
        let (code, out) = run_timeout(&self.node, &args, Duration::from_secs(25), None)?;
        if code != 0 {
            return None;
        }
        parse_analysis(&out)
    }
    fn start_times(&mut self, pids: &[u32]) -> Option<HashMap<u32, String>> {
        start_times(pids)
    }
    fn slots(&mut self) -> (u32, Vec<SlotFile>) {
        let cores = std::thread::available_parallelism().map(|c| c.get() as u32).unwrap_or(4);
        let count = std::env::var("TOPICS_GATE_SLOTS").ok().and_then(|n| n.parse::<f64>().ok()).filter(|n| *n > 0.0).map(|n| n.trunc() as u32).unwrap_or((cores / 4).max(2));
        let files = fs::read_dir(Self::slot_dir())
            .map(|d| d.flatten().filter_map(|e| e.file_name().to_str()?.strip_suffix(".pid")?.parse().ok()).map(|i| SlotFile { i }).collect())
            .unwrap_or_default();
        (count, files)
    }
    fn take_slot(&mut self, i: u32, pid: u32) -> bool {
        let dir = Self::slot_dir();
        let _ = fs::create_dir_all(&dir);
        OpenOptions::new().write(true).create_new(true).open(dir.join(format!("{i}.pid"))).and_then(|mut f| write!(f, "{pid}")).is_ok()
    }
    fn release_slot(&mut self, i: u32, pid: u32) -> bool {
        let f = Self::slot_dir().join(format!("{i}.pid"));
        fs::read_to_string(&f).ok().filter(|t| t.trim() == pid.to_string()).is_some_and(|_| fs::remove_file(&f).is_ok())
    }
    fn mem_quick(&mut self) -> Option<MemQuick> {
        let m = self.sample()?;
        Some(MemQuick {
            at: m.at,
            avail_gb: m.avail_gb,
            swap_used_gb: m.swap_used_mb.map(|x| x / 1000.0),
            compressor_gb: m.compressor_pages.map(|c| (c * m.page_size) / 1e9),
            swapins: m.swapins,
        })
    }
}

/// Giorno di calendario nel fuso del dispositivo (riletto a ogni uso: il servizio resta su mentre l'utente viaggia).
pub fn local_day(ms: f64) -> String {
    hub_core::fuso::local_day(ms)
}

fn round(x: Option<f64>, d: i32) -> Value {
    match x {
        Some(v) if v.is_finite() => {
            let k = 10f64.powi(d);
            json!(((v * k) + 0.5).floor() / k)
        }
        _ => Value::Null,
    }
}

/// I numeri interi come li scrive JSON.stringify (1794694278855, non 1794694278855.0): chi legge i file non deve vedere
/// la differenza fra il freno in Node e quello in Rust.
pub fn ints(v: Value) -> Value {
    match v {
        Value::Number(n) => match n.as_f64() {
            Some(f) if n.is_f64() && f.fract() == 0.0 && f.abs() < 9007199254740992.0 => json!(f as i64),
            _ => Value::Number(n),
        },
        Value::Array(a) => Value::Array(a.into_iter().map(ints).collect()),
        Value::Object(o) => Value::Object(o.into_iter().map(|(k, v)| (k, ints(v))).collect()),
        x => x,
    }
}

fn is_uuid(s: &str) -> bool {
    let parts: Vec<&str> = s.split('-').collect();
    parts.len() == 5 && parts.iter().zip([8, 4, 4, 4, 12]).all(|(p, n)| p.len() == n && p.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)))
}

pub struct RealEffects {
    pub cache: PathBuf,
    pub diary_dir: PathBuf,
    pub samples_dir: PathBuf,
    pub events: Vec<Value>,
    last_row_at: f64,
    last_actions: u64,
    thermal: (f64, Option<f64>),
}

impl RealEffects {
    pub fn new(conf: &Conf) -> Self {
        RealEffects {
            cache: conf.home.join(".cache/claude-usage-hub"),
            diary_dir: conf.diary_dir(),
            samples_dir: conf.samples_dir(),
            events: Vec::new(),
            last_row_at: f64::NEG_INFINITY,
            last_actions: 0,
            thermal: (f64::NEG_INFINITY, None),
        }
    }
    fn append(file: &Path, line: &str) {
        if let Some(d) = file.parent() {
            let _ = fs::create_dir_all(d);
        }
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(file) {
            let _ = writeln!(f, "{line}");
        }
    }
    fn write_atomic(file: &Path, text: &str) {
        if let Some(d) = file.parent() {
            let _ = fs::create_dir_all(d);
        }
        let tmp = file.with_extension(format!("{}.tmp", std::process::id()));
        if fs::write(&tmp, text).is_ok() {
            let _ = fs::rename(&tmp, file);
        }
    }
    fn thermal_limit(&mut self) -> Option<f64> {
        let now = now_ms();
        if now - self.thermal.0 > 60000.0 {
            let out = run_timeout("/usr/bin/pmset", &[s("-g"), s("therm")], Duration::from_secs(3), None).map(|x| x.1).unwrap_or_default();
            let v = out.split("CPU_Speed_Limit").nth(1).and_then(|r| r.trim_start().trim_start_matches('=').split_whitespace().next()).and_then(|x| x.parse().ok()).unwrap_or(100.0);
            self.thermal = (now, Some(v));
        }
        self.thermal.1
    }
}

impl Effects for RealEffects {
    fn now(&self) -> f64 {
        now_ms()
    }
    fn signal(&mut self, pid: u32, sig: Sig) -> bool {
        let n = match sig {
            Sig::Stop => libc::SIGSTOP,
            Sig::Cont => libc::SIGCONT,
            Sig::Term => libc::SIGTERM,
            Sig::Kill => libc::SIGKILL,
        };
        // SAFETY: kill(2) su un pid scelto dal freno dopo il controllo d'identità; nessuna memoria condivisa.
        pid > 1 && unsafe { libc::kill(pid as i32, n) } == 0
    }
    fn record(&mut self, row: Value) {
        Self::append(&self.cache.join("brake.jsonl"), &hub_core::js::stringify(&ints(row)));
    }
    fn note(&mut self, session: &str, text: &str) {
        if is_uuid(session) {
            Self::append(&self.cache.join("notes").join(format!("{session}.txt")), text);
        }
    }
    fn log(&mut self, text: &str) {
        eprintln!("{text}");
    }
    fn notify(&mut self, text: &str) {
        eprintln!("{text}");
    }
    fn diary(&mut self, row: Value) {
        let ts = now_ms();
        let mut o = serde_json::Map::new();
        o.insert("ts".into(), json!(ts));
        for k in ["source", "text", "kind", "ref"] {
            if let Some(v) = row.get(k).filter(|v| !v.is_null()) {
                o.insert(k.into(), v.clone());
            }
        }
        o.insert("outcome".into(), row.get("outcome").cloned().unwrap_or(json!("ok")));
        Self::append(&self.diary_dir.join(format!("{}.jsonl", local_day(ts))), &hub_core::js::stringify(&ints(Value::Object(o))));
    }
    fn event(&mut self, e: Value) {
        self.events.push(e);
    }
    /// macsample.mjs: lo stato per offload-guard.sh e offload a ogni giro, una riga al minuto nello storico.
    fn sample(&mut self, si: &SampleIn) {
        let m = si.mac;
        let slots = &si.slots;
        let state = json!({
            "at": si.t, "loadPerCore": round(m.map(|m| m.load_per_core), 2), "strained": si.status.strained, "pressured": si.status.pressured,
            "byLoad": si.status.by_load, "byMem": si.status.by_mem, "availGB": round(m.and_then(|m| m.avail_gb), 2),
            "demandGBPerMin": round(si.mem.demand_gb_per_min, 2), "slotsHeld": slots.get("held").cloned().unwrap_or(Value::Null),
            "slotsTotal": slots.get("count").cloned().unwrap_or(Value::Null), "note": si.status.note, "by": "hub-service",
        });
        Self::write_atomic(&self.cache.join("mac-state.json"), &hub_core::js::stringify(&ints(state)));
        if si.t - self.last_row_at < 60000.0 - 2000.0 {
            return;
        }
        self.last_row_at = si.t;
        let thermal = self.thermal_limit();
        let page = m.map(|m| m.page_size).unwrap_or(16384.0);
        let top3: Vec<Value> = si.top3.as_array().map(|a| a.iter().map(|x| json!({"bucket": x["bucket"], "label": x.get("label").cloned().unwrap_or(json!("")), "cores": x["cores"]})).collect()).unwrap_or_default();
        let row = json!({
            "t": si.t, "load1": round(m.map(|m| m.load1), 2), "cores": m.map(|m| m.cores),
            "swapinPerS": round(si.verdict.pages_read_back_per_s, 1), "demandGBPerMin": round(si.mem.demand_gb_per_min, 2),
            "swapUsedGB": round(m.and_then(|m| m.swap_used_mb).map(|x| x / 1024.0), 2), "swapTotalGB": round(m.and_then(|m| m.swap_total_mb).map(|x| x / 1024.0), 2),
            "availGB": round(m.and_then(|m| m.avail_gb), 2), "compressorGB": round(m.and_then(|m| m.compressor_pages).map(|c| (c * page) / 1e9), 2),
            "thermalLimit": thermal, "psOk": si.ps_ok, "coresBy": si.cores_by, "top3": top3, "brake": si.brake,
            "actions": si.actions.saturating_sub(self.last_actions),
        });
        self.last_actions = si.actions;
        Self::append(&self.samples_dir.join(format!("{}.jsonl", local_day(si.t))), &hub_core::js::stringify(&ints(row)));
    }
    fn save(&mut self, st: &State) {
        if let Ok(text) = serde_json::to_value(st).map(|v| hub_core::js::stringify(&ints(v))) {
            Self::write_atomic(&self.cache.join("paused.json"), &text);
        }
    }
}

pub struct Brake {
    pub shed: Shed,
    pub probe: RealProbe,
    pub fx: RealEffects,
    /// Il posto è di un altro worker. Un giro già in coda sul blocco quando si scongela lo prenderebbe dopo (un mutex non
    /// ha un ordine) e fermerebbe un processo che nessuno riprende più: lo trova chiuso e non fa niente.
    pub closed: bool,
}

pub type Shared = Arc<Mutex<Brake>>;

/// Il freno dell'hub, con le soglie di `config.json` (`shed.enabled`, `shed.limits`), come lo accendeva server.mjs.
pub fn open(conf: &Conf, node: String) -> Shared {
    let hub_dir = conf.hub_dir.as_path();
    let cfg: Value = fs::read_to_string(std::env::var("USAGE_HUB_CONFIG").map(PathBuf::from).unwrap_or_else(|_| hub_dir.join("config.json")))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(Value::Null);
    let enabled = cfg.pointer("/shed/enabled").and_then(Value::as_bool) == Some(true);
    let limits = crate::shed::Limits::default().with(cfg.pointer("/shed/limits").unwrap_or(&Value::Null));
    let fx = RealEffects::new(conf);
    let st = fs::read_to_string(fx.cache.join("paused.json")).map(|t| State::parse(&t)).unwrap_or_default();
    Arc::new(Mutex::new(Brake { shed: Shed::new(limits, enabled, st), probe: RealProbe::new(node.clone(), hub_dir.to_path_buf()), fx, closed: false }))
}

fn with<R: Send + 'static>(b: &Shared, f: impl FnOnce(&mut Brake) -> R + Send + 'static) -> impl std::future::Future<Output = Option<R>> {
    let b = b.clone();
    async move {
        tokio::task::spawn_blocking(move || {
            let mut g = b.lock().unwrap_or_else(|e| e.into_inner());
            f(&mut g)
        })
        .await
        .ok()
    }
}

pub async fn thaw_all(b: &Shared, why: &'static str) {
    with(b, move |g| {
        let Brake { shed, probe, fx, .. } = g;
        shed.thaw_all(probe, fx, why);
    })
    .await;
}

/// Riprende tutto e non ferma più niente, nello stesso blocco.
pub async fn close(b: &Shared, why: &'static str) {
    with(b, move |g| {
        let Brake { shed, probe, fx, closed } = g;
        if !std::mem::replace(closed, true) {
            shed.thaw_all(probe, fx, why);
        }
    })
    .await;
}

/// Il posto è tornato qui: il successore non ha fatto girare il suo freno, lo stato buono è ancora questo.
pub async fn reopen(b: &Shared) {
    with(b, |g| g.closed = false).await;
}

/// I giri: freno ogni 30 s (il primo dopo 2 s), memoria ogni 5 s, riepilogo per WhatsApp quando serve, trust ogni 2 min.
pub fn spawn(b: Shared, node: String, hub_dir: PathBuf) -> Vec<tokio::task::JoinHandle<()>> {
    let mut tasks = Vec::new();
    let tick_script = hub_dir.join("bin/hub-tick.mjs").to_string_lossy().into_owned();
    {
        let b = b.clone();
        let node = node.clone();
        tasks.push(tokio::spawn(async move {
            thaw_all(&b, "avvio del hub").await;
            tokio::time::sleep(Duration::from_secs(2)).await;
            let digest_busy = Arc::new(AtomicBool::new(false));
            let mut digest_open = false;
            let mut last_calm = f64::NEG_INFINITY;
            let open_flag = Arc::new(AtomicBool::new(false));
            loop {
                let r = with(&b, |g| {
                    let Brake { shed, probe, fx, closed } = g;
                    if *closed {
                        return None;
                    }
                    let st = shed.tick(probe, fx);
                    Some((st, std::mem::take(&mut fx.events)))
                })
                .await
                .flatten();
                if let Some((st, events)) = r {
                    digest_open = digest_open || open_flag.load(Ordering::Relaxed);
                    let t = now_ms();
                    let calm_due = t - last_calm >= 10.0 * 60000.0;
                    let want = st.strained || !events.is_empty() || digest_open || calm_due;
                    if want && !digest_busy.swap(true, Ordering::SeqCst) {
                        if !st.strained {
                            last_calm = t;
                        }
                        let input = json!({"at": t, "status": {"strained": st.strained, "byLoad": st.by_load, "byMem": st.by_mem}, "events": events}).to_string();
                        let (node, script, busy, open_flag) = (node.clone(), tick_script.clone(), digest_busy.clone(), open_flag.clone());
                        tokio::task::spawn_blocking(move || {
                            let out = run_timeout(&node, &[script, s("digest")], Duration::from_secs(120), Some(&input));
                            let open = out.and_then(|(_, o)| serde_json::from_str::<Value>(&o).ok()).and_then(|v| v["open"].as_bool()).unwrap_or(false);
                            open_flag.store(open, Ordering::Relaxed);
                            busy.store(false, Ordering::SeqCst);
                        });
                        digest_open = false;
                    } else if want && !events.is_empty() {
                        // riepilogo ancora in volo: gli eventi tornano in fila per il prossimo
                        with(&b, move |g| {
                            let mut ev = events;
                            ev.append(&mut g.fx.events);
                            g.fx.events = ev;
                        })
                        .await;
                    }
                }
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        }));
    }
    {
        let b = b.clone();
        tasks.push(tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                with(&b, |g| {
                    let Brake { shed, probe, fx, closed } = g;
                    if !*closed {
                        shed.mem_tick(probe, fx);
                    }
                })
                .await;
            }
        }));
    }
    {
        let script = hub_dir.join("bin/hub-tick.mjs").to_string_lossy().into_owned();
        tasks.push(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(15)).await;
            loop {
                let (node, script) = (node.clone(), script.clone());
                let _ = tokio::task::spawn_blocking(move || run_timeout(&node, &[script, s("trust")], Duration::from_secs(110), None)).await;
                tokio::time::sleep(Duration::from_secs(120)).await;
            }
        }));
    }
    tasks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integers_are_written_like_js() {
        assert_eq!(hub_core::js::stringify(&ints(json!({"at": 1794694278855.0, "l": 1.27, "c": [12.0]}))), r#"{"at":1794694278855,"l":1.27,"c":[12]}"#);
    }

    #[test]
    fn uuid_only_for_notes() {
        assert!(is_uuid("0d7bf654-9202-4ed4-884f-11daa505f311"));
        assert!(!is_uuid("../../etc/passwd"));
    }
}
