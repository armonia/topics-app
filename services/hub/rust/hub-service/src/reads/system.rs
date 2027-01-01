//! The system reads of the hub service: which paths are answered here and how long each answer is kept.
//! Native: `/api/machines`, `/api/services`, `/api/pc`, `/api/mac/trust`. Not here, and why:
//! - `/api/mac/procs` (the process census) is native too (`census_read`, `census`): copy of 30 s, read when somebody asks.
//! - `/api/mac`: each agent tree carries a `project` name that comes from the same project resolution (`place.mjs`,
//!   `jcode.mjs`, the chats index of the channels service). The machines card does not need the trees, so it is native.
use super::hetzner::{self, Node, Reader};
use super::macstate::{self, Effort, Extras, History, View};
use super::macview;
use super::{Paths, Ttl, footprint::Footprints, machines, now_ms, out};
use crate::shed::Mac;
use serde_json::{Value, json};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

/// What one reading of the Mac gives.
struct Measure {
    now: u64,
    sample: crate::shed::Mac,
    verdict: crate::shed::Verdict,
    mem: Option<Value>,
    swap_used_mb: Option<f64>,
    swap_total_mb: Option<f64>,
    disk: Option<(f64, f64)>,
    effort: Effort,
    history: Value,
}

pub struct System {
    pub paths: Paths,
    pub procs: std::sync::Arc<super::census_read::Procs>,
    fp: Footprints,
    pc: Ttl<Value>,
    services: Ttl<Value>,
    machines: Ttl<Value>,
    node: std::sync::Arc<Node>,
    hz: std::sync::Arc<Reader>,
    // Stale-while-revalidate wrappers: the slow sources (ssh probe, hetzner tool) are refreshed in the background
    // so a recompute of the machines list never waits for them.
    node_slot: Ttl<Value>,
    hz_slot: Ttl<(Option<Value>, Option<String>)>,
    samples: Mutex<Vec<Mac>>,
    history: Mutex<History>,
    /// The last `/api/mac`: waited for once older than 20 s, never served stale (the tray may not have asked for hours).
    mac: tokio::sync::Mutex<Option<(std::time::Instant, Value)>>,
    ticks: Mutex<Option<(f64, f64)>>,
    host_name: OnceLock<String>,
    mem_total: OnceLock<f64>,
}

impl System {
    pub fn new(paths: Paths) -> System {
        let node = Node::new(&paths);
        System {
            procs: std::sync::Arc::new(super::census_read::Procs::new(paths.clone(), paths.topics_scripts.clone(), paths.gateway_log.clone())),
            paths,
            fp: Footprints::default(),
            pc: Ttl::default(),
            services: Ttl::default(),
            machines: Ttl::default(),
            node: std::sync::Arc::new(node),
            hz: std::sync::Arc::new(Reader::default()),
            node_slot: Ttl::default(),
            hz_slot: Ttl::default(),
            samples: Mutex::new(Vec::new()),
            history: Mutex::new(History::default()),
            mac: Default::default(),
            // the first read already has an interval to measure
            ticks: Mutex::new(macstate::cpu_ticks()),
            host_name: OnceLock::new(),
            mem_total: OnceLock::new(),
        }
    }

    fn pc_tool(&self) -> std::path::PathBuf {
        std::env::var_os("HUB_PC_STATE").map(Into::into).unwrap_or_else(|| self.paths.bin("pc-state"))
    }

    /// pc-state, kept 50 s (not 60: the minute round of the history finds the copy already old and reads again).
    async fn pc_state(&self) -> Value {
        let tool = self.pc_tool();
        self.pc.get(Duration::from_secs(50), || async move { super::pc::read(&tool).await }).await
    }

    /// The answer of a path served natively, or `None` when it goes to the bridge.
    pub async fn serve(self: &std::sync::Arc<Self>, path: &str, query: Option<&str>) -> Option<Value> {
        match path {
            // the copy of the round the service launches every two minutes; with no round yet the Node module scans once
            "/api/mac/trust" => {
                let all = query.is_some_and(|q| q.split('&').any(|kv| kv == "all=1"));
                let text = std::fs::read_to_string(self.paths.cache.join("trust-state.json")).ok()?;
                super::trust::report(&serde_json::from_str::<Value>(&text).ok()?, all)
            }
            // the census of the Mac's processes; `fresh=1` waits for a new one (the tray, after it has drawn)
            "/api/mac/procs" => self.procs.get(query.is_some_and(|q| q.split('&').any(|kv| kv == "fresh=1"))).await.ok(),
            "/api/pc" => Some(self.pc_state().await),
            "/api/services" => {
                let file = self.paths.hub_dir.join("services.json");
                let me = self.clone();
                Some(self.services.get(Duration::from_secs(60), move || async move { super::services::snapshot(&file, &me.fp, &me.paths.service_names).await }).await)
            }
            "/api/machines" => {
                let me = self.clone();
                Some(self.machines.get(Duration::from_secs(15), move || async move { me.machines_now().await }).await)
            },
            _ => None,
        }
    }

    /// The name of this Mac as macOS gives it, or the host name.
    async fn computer_name(&self) -> String {
        if let Some(n) = self.host_name.get() {
            return n.clone();
        }
        let n = out("/usr/sbin/scutil", &["--get", "ComputerName"], 2).await.trim().to_string();
        let n = if n.is_empty() { host_name() } else { n };
        self.host_name.get_or_init(|| n).clone()
    }

    async fn mem_total(&self) -> f64 {
        if let Some(t) = self.mem_total.get() {
            return *t;
        }
        let t = out("/usr/sbin/sysctl", &["-n", "hw.memsize"], 2).await.trim().parse::<f64>().unwrap_or(0.0);
        *self.mem_total.get_or_init(|| t)
    }

    /// One measure of the Mac: what the machines card and `/api/mac` both read.
    async fn measure(&self) -> Option<Measure> {
        let (vm_out, swap_out, gpu_out, lvl_out) = tokio::join!(
            out("/usr/bin/vm_stat", &[], 4),
            out("/usr/sbin/sysctl", &["-n", "vm.swapusage"], 4),
            out("/usr/sbin/ioreg", &["-r", "-d", "1", "-c", "IOAccelerator"], 3),
            out("/usr/sbin/sysctl", &["-n", "kern.memorystatus_level"], 4)
        );
        if vm_out.is_empty() {
            return None;
        }
        let vm = macstate::parse_vm(&vm_out, &swap_out);
        let cores = std::thread::available_parallelism().map(|c| c.get()).unwrap_or(1);
        let mut load = [0f64; 3];
        // SAFETY: getloadavg writes at most 3 doubles into the buffer.
        let n = unsafe { libc::getloadavg(load.as_mut_ptr(), 3) };
        let load1 = if n >= 1 { load[0] } else { 0.0 };
        let now = now_ms();
        let sample = macstate::to_sample(&vm, now as f64, cores as f64, load1);
        let verdict = {
            let mut s = self.samples.lock().unwrap_or_else(|e| e.into_inner());
            s.retain(|x| now as f64 - x.at < 180_000.0);
            if s.last().is_none_or(|l| now as f64 - l.at >= 5_000.0) {
                s.push(sample.clone());
            }
            crate::shed::swap_verdict(&s, now as f64)
        };
        let ticks = macstate::cpu_ticks();
        let cpu_pct = {
            let mut prev = self.ticks.lock().unwrap_or_else(|e| e.into_inner());
            let p = macstate::ticks_to_pct(*prev, ticks);
            if ticks.is_some() {
                *prev = ticks;
            }
            p
        };
        let disk = macstate::disk();
        let extras = Extras {
            cpu_pct,
            gpu_pct: macstate::parse_gpu(&gpu_out),
            mem_pressure_pct: lvl_out.trim().parse::<f64>().ok().map(|free| 100.0 - free),
            disk_used_pct: disk.map(|d| d.0),
            disk_free_gb: disk.map(|d| d.1),
            disk_total_gb: disk.map(|d| d.2),
        };
        let effort = macstate::effort(Some(sample.load_per_core), verdict.sustained, &extras);
        let history = {
            let mut h = self.history.lock().unwrap_or_else(|e| e.into_inner());
            h.push(now / 1000, &effort);
            h.series()
        };
        Some(Measure { now, sample, verdict, mem: macstate::mem_breakdown(&vm, self.mem_total().await), swap_used_mb: vm.swap_used_mb, swap_total_mb: vm.swap_total_mb, disk: disk.map(|d| (d.1, d.2)), effort, history })
    }

    /// One measure of the Mac, shaped for the card.
    async fn mac_view(&self) -> Option<View> {
        let m = self.measure().await?;
        let registry = std::fs::read_to_string(self.paths.cache.join("paused.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(Value::Null);
        Some(View {
            cores: m.sample.cores as u32,
            effort: m.effort,
            history: m.history,
            swap_used_gb: m.swap_used_mb.map(|x| x / 1024.0),
            swap_total_gb: m.swap_total_mb.map(|x| x / 1024.0),
            swap_sustained: m.verdict.sustained,
            mem: m.mem,
            disk: m.disk,
            paused: macstate::paused_labels(&registry),
        })
    }

    /// `GET /api/mac` without the backup (the service adds it), computed at most every 20 s; callers that arrive
    /// together share one measure. `None` where `vm_stat` does not answer.
    pub async fn mac(&self, config: &Value, root: &std::path::Path) -> Option<Value> {
        let mut last = self.mac.lock().await;
        if let Some((_, v)) = last.as_ref().filter(|(at, _)| at.elapsed() < Duration::from_secs(20)) {
            return Some(v.clone());
        }
        let v = self.mac_now(config, root).await?;
        *last = Some((std::time::Instant::now(), v.clone()));
        Some(v)
    }

    async fn mac_now(&self, config: &Value, root: &std::path::Path) -> Option<Value> {
        let (m, ps) = tokio::join!(self.measure(), out("/bin/ps", &["-axo", "pid=,ppid=,pcpu=,rss=,etime=,command="], 6));
        let m = m?;
        let table = macview::parse_table(&ps);
        let home = &self.paths.home;
        let read = |f: std::path::PathBuf| std::fs::read_to_string(f).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(Value::Null);
        let place = super::place::Place::new(home, root, config, &read(crate::settings::budgets_file()));
        let trees = macview::trees(&table, &place, || super::chats::Chats::read(home, &config["jarvis"], &self.paths.cache.join("discord-parents.json"))).await;
        let fps = macview::footprints(&table, &macview::wanted_pids(&table, &trees), &self.paths.cache_new, m.now).await;
        let registry = std::fs::read_to_string(self.paths.cache.join("paused.json")).unwrap_or_default();
        let note = read(self.paths.cache.join("mac-state.json"))["note"].as_str().unwrap_or("").to_string();
        let reason = macview::strain(m.sample.load_per_core, &m.verdict);
        let gb = |x: Option<f64>| x.map_or(Value::Null, |x| super::num(x / 1024.0));
        let opt = |x: Option<f64>| x.map_or(Value::Null, super::num);
        Some(json!({
            "at": now_ms(), "cores": m.sample.cores as u32, "load1": super::num(m.sample.load1), "loadPerCore": super::num(m.sample.load_per_core),
            "maxLoadPerCore": macstate::MAX_LOAD_PER_CORE, "swapUsedGB": gb(m.swap_used_mb), "swapTotalGB": gb(m.swap_total_mb),
            "swapSustained": m.verdict.sustained, "pagesReadBackPerS": opt(m.verdict.pages_read_back_per_s), "debtGBPerMin": opt(m.verdict.debt_gb_per_min),
            "strained": !reason.is_empty(), "reason": reason, "hogs": macview::hogs(&table, &fps), "effort": macview::effort_json(&m.effort), "history": m.history,
            "mem": m.mem, "disk": m.disk.map(|(free, total)| json!({ "freeGB": super::num(free), "totalGB": super::num(total) })),
            "trees": macview::trees_json(trees, &fps), "paused": macview::paused(&registry), "note": note,
        }))
    }

    /// The `pcName` of the hub's config file, or «PC».
    fn pc_name(&self) -> String {
        let candidates = [std::env::var_os("USAGE_HUB_CONFIG").map(std::path::PathBuf::from), Some(self.paths.hub_dir.join("config.json")), Some(self.paths.user_config.clone())];
        candidates.into_iter().flatten().find(|f| f.exists()).and_then(|f| serde_json::from_str::<Value>(&std::fs::read_to_string(f).ok()?).ok()).and_then(|c| c["pcName"].as_str().filter(|n| !n.is_empty()).map(str::to_string)).unwrap_or_else(|| "PC".into())
    }

    /// Mac, PC and cloud server as one list. The census of the Mac's processes is the native one (30 s copy).
    async fn machines_now(self: &std::sync::Arc<Self>) -> Value {
        let now = now_ms();
        let bin: std::path::PathBuf = std::env::var_os("HUB_HETZNER_TOOL").map(Into::into).unwrap_or_else(|| self.paths.bin("cloud-server-state"));
        // The slow sources (process census, PC over the bridge, cloud server) run as detached tasks: a cold read can
        // take seconds under load, so the recompute waits for each at most `COLD_WAIT` and the task keeps filling its
        // cache behind, for the next recompute.
        const COLD_WAIT: Duration = Duration::from_millis(1200);
        let me = self.clone();
        let census = tokio::spawn(async move { me.procs.get(false).await.ok() });
        let me = self.clone();
        let pc = tokio::spawn(async move { me.pc_state().await });
        let me = self.clone();
        let hz = tokio::spawn(async move {
            let hz_src = me.hz.clone();
            me.hz_slot.get(Duration::from_secs(5), move || async move { hz_src.get(&bin).await }).await
        });
        let node_src = self.node.clone();
        let node_read = self.node_slot.get(Duration::from_secs(5), move || async move { node_src.get().await });
        async fn waited<T>(h: tokio::task::JoinHandle<T>, wait: Duration) -> Option<T> {
            tokio::time::timeout(wait, h).await.ok().and_then(|r| r.ok())
        }
        let (mac, pc, census, node, hz) = tokio::join!(self.mac_view(), waited(pc, COLD_WAIT), waited(census, COLD_WAIT), node_read, waited(hz, COLD_WAIT));
        let pc = pc.unwrap_or(Value::Null);
        let census = census.flatten();
        let (data, error) = hz.unwrap_or((None, Some("lettura in corso".to_string())));
        let jobs: Vec<Value> = machines::offload_jobs(&self.paths.offload.join("running")).into_iter().filter(|j| !j["local"].as_bool().unwrap_or(false)).collect();
        let on_server = |j: &&Value| j["where"] == "hetzner";
        let mut list: Vec<Value> = Vec::new();
        if let Some(v) = &mac {
            list.push(machines::mac_machine(v, &self.computer_name().await, &machines::mac_procs(census.as_ref()), machines::mac_procs_total(census.as_ref())));
        }
        let rows = machines::PcRows::load(&self.paths.pc_history, now);
        let pc_jobs: Vec<Value> = jobs.iter().filter(|j| !on_server(j)).cloned().collect();
        if let Some(m) = machines::pc_machine(&pc, &self.pc_name(), &pc_jobs, now, &rows.series(now), &rows.timeline(now)) {
            list.push(m);
        }
        let server_jobs: Vec<Value> = jobs.iter().filter(|j| on_server(j)).cloned().collect();
        let runs = hetzner::runs(&hetzner::tail(&self.paths.offload.join("runs.jsonl"), 400_000), now);
        let cancelled = hetzner::cancelled(&hetzner::tail(&self.paths.offload.join("hetzner.log"), 200_000), now);
        list.push(hetzner::machine(data.as_ref(), &server_jobs, &runs, &cancelled, now, error.as_deref(), Some(&node)));
        json!(list)
    }
}

fn host_name() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: gethostname fills the buffer with a NUL-terminated name.
    let ok = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) } == 0;
    let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
    let n = if ok { String::from_utf8_lossy(&buf[..end]).into_owned() } else { String::new() };
    n.trim_end_matches(".local").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use hub_core::conf::Conf;
    use std::sync::Arc;

    fn system(dir: &std::path::Path) -> Arc<System> {
        Arc::new(System::new(Paths::from_conf(&Conf::under(dir))))
    }

    #[tokio::test]
    async fn trust_reads_the_rounds_copy_and_falls_back_without_one() {
        let dir = std::env::temp_dir().join(format!("reads-sys-trust-{}", std::process::id()));
        let cache = dir.join(".cache/claude-usage-hub");
        std::fs::create_dir_all(&cache).unwrap();
        let sys = system(&dir);
        assert!(sys.serve("/api/mac/trust", None).await.is_none(), "no round yet: the bridge scans once");
        std::fs::write(cache.join("trust-state.json"), r#"{"last":{"at":9,"items":[{"pid":1,"level":"ok","cpu":0},{"pid":2,"level":"grave","cpu":1}]}}"#).unwrap();
        let v = sys.serve("/api/mac/trust", None).await.unwrap();
        assert_eq!((v["counts"]["grave"].clone(), v["items"].as_array().unwrap().len()), (json!(1), 1));
        assert_eq!(sys.serve("/api/mac/trust", Some("all=1")).await.unwrap()["items"].as_array().unwrap().len(), 2);
        assert!(sys.serve("/api/board", None).await.is_none());
        assert!(sys.serve("/api/mac", None).await.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn machines_in_an_empty_home_still_answer_with_the_three_cards() {
        let dir = std::env::temp_dir().join(format!("reads-sys-machines-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let sys = system(&dir);
        // no node, no bridge script, no tools: every source is missing and the list is still well-formed
        let v = sys.serve("/api/machines", None).await.unwrap();
        let ids: Vec<&str> = v.as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap()).collect();
        #[cfg(target_os = "macos")]
        assert_eq!(ids, vec!["local", "pc", "hetzner"]);
        #[cfg(not(target_os = "macos"))]
        assert_eq!(ids, vec!["pc", "hetzner"]);
        let pc = v.as_array().unwrap().iter().find(|m| m["id"] == "pc").unwrap();
        assert_eq!((pc["state"].clone(), pc["name"].clone()), (json!("non risponde"), json!("PC")));
        let hz = v.as_array().unwrap().iter().find(|m| m["id"] == "hetzner").unwrap();
        assert_eq!(hz["state"], "non risponde");
        assert!(hz["lines"][0].as_str().unwrap().starts_with("Il nodo fisso non risponde"));
        #[cfg(target_os = "macos")]
        {
            let mac = &v[0];
            assert_eq!((mac["os"].clone(), mac["local"].clone()), (json!("macOS"), json!(true)));
            assert!(mac["caption"].as_str().unwrap().ends_with("core · ultime 24 h"));
            assert!(mac["metrics"].as_array().unwrap().iter().any(|m| m["key"] == "cpu"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
