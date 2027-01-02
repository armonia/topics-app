//! What the process census (`census`) is fed with, read from the Mac: `ps`, the responsible pid and the physical footprint
//! of every process (libproc, no Python), `lsof` for connections, ports and working folders, `launchctl` and the plists of
//! the jobs, the agents' session files, the registry of Topics commands, the gateway log, ActivityWatch, and GPU and
//! network per process. The census is kept 30 s; whoever asks while it is old gets the old one and a new one is read behind.
use super::census::{self, Row};
use super::footprint::Footprints;
use super::{Paths, out};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const CACHE: Duration = Duration::from_secs(30);
const AW_CACHE: Duration = Duration::from_secs(30 * 60);
const GPU_MAX_GAP_MS: u64 = 5 * 60_000;
const GPU_FIRST_GAP: Duration = Duration::from_millis(2000);
/// CPU is the CPU time spent over at least a minute (a single `ps` catches spikes); an older mark than ten minutes says nothing about now.
const CPU_WINDOW_MS: u64 = 60_000;
const CPU_STALE_MS: u64 = 10 * 60_000;
const CPU_MARK_GAP_MS: u64 = 20_000;
const AW_URL: &str = "http://localhost:5600";

pub fn parse_ps(text: &str) -> Vec<Row> {
    let re = Regex::new(r"^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$").expect("regex");
    text.lines()
        .filter_map(|l| {
            let m = re.captures(l)?;
            Some(Row { pid: m[1].parse().ok()?, ppid: m[2].parse().ok()?, stat: m[3].into(), user: m[4].into(), etime: m[5].into(), command: m[6].into(), ..Default::default() })
        })
        .collect()
}

/// CPU percent of every process, by pid (100 = one core): `/api/mac/cpu`, what the tray's process table
/// sums. The service runs `ps` for the desktop app, whose own threads run at background priority: a child
/// started from there can stay half started for seconds. `ps` because it is setuid root: libproc refuses
/// other users' processes.
pub async fn cpu_by_pid() -> Result<Value, String> {
    let cpu = parse_cpu(&out("/bin/ps", &["-A", "-o", "pid=,pcpu="], 8).await);
    if cpu.is_empty() {
        return Err("ps muto".into());
    }
    Ok(json!({ "cpu": cpu }))
}

/// `pid pcpu` lines; a locale may write the decimals with a comma.
pub fn parse_cpu(text: &str) -> Map<String, Value> {
    text.lines()
        .filter_map(|l| {
            let mut f = l.split_whitespace();
            let pid: u32 = f.next()?.parse().ok()?;
            let cpu: f64 = f.next()?.replace(',', ".").parse().ok()?;
            Some((pid.to_string(), json!(cpu)))
        })
        .collect()
}

/// CPU time of `ps -o time=` («12:34.56», «1:02:03») in seconds.
pub fn cpu_time_seconds(t: &str) -> Option<f64> {
    t.split(':').try_fold(0.0, |acc, part| Some(acc * 60.0 + part.replace(',', ".").parse::<f64>().ok()?))
}

type CpuMarks = VecDeque<(u64, HashMap<i64, f64>)>;

/// Average CPU percent by pid (100 = one core) against the newest mark at least a minute old, and the window in seconds.
/// A pid born (or reused) inside the window spent all its time in it. `None` until there is such a mark.
fn cpu_average(marks: &mut CpuMarks, now: u64, cur: &HashMap<i64, f64>) -> Option<(HashMap<i64, f64>, f64)> {
    let old = |at: u64| now.saturating_sub(at) >= CPU_WINDOW_MS;
    while marks.len() > 1 && old(marks[1].0) {
        marks.pop_front();
    }
    let got = marks.front().filter(|(at, _)| old(*at) && now - at <= CPU_STALE_MS).map(|(at, prev)| {
        let dt = (now - at) as f64 / 1000.0;
        let pct = cur.iter().map(|(p, t)| {
            let before = prev.get(p).copied().filter(|b| b <= t).unwrap_or(0.0);
            (*p, (t - before) / dt * 100.0)
        }).collect();
        (pct, dt)
    });
    if marks.back().is_none_or(|(at, _)| now.saturating_sub(*at) >= CPU_MARK_GAP_MS) {
        marks.push_back((now, cur.clone()));
    }
    got
}

/// `launchctl list`: the jobs that have a process (pid, label).
pub fn parse_launchctl_list(text: &str) -> Vec<(i64, String)> {
    let re = Regex::new(r"^(\S+)\s+(\S+)\s+(\S+)$").expect("regex");
    text.lines().skip(1).filter_map(|l| {
        let m = re.captures(l.trim())?;
        if &m[1] == "-" { return None; }
        Some((m[1].parse().ok()?, m[3].to_string()))
    }).collect()
}

/// `lsof -nP -iTCP -FpnT`: per pid the listening ports and the established connections.
pub fn parse_lsof_tcp(text: &str) -> (HashMap<i64, i64>, HashMap<i64, Vec<i64>>) {
    let (mut conns, mut ports): (HashMap<i64, i64>, HashMap<i64, Vec<i64>>) = (HashMap::new(), HashMap::new());
    let (mut pid, mut name): (Option<i64>, Option<String>) = (None, None);
    let port = Regex::new(r":(\d+)$").expect("regex");
    for l in text.lines() {
        if let Some(p) = l.strip_prefix('p') {
            pid = p.parse().ok();
            name = None;
        } else if let Some(n) = l.strip_prefix('n') {
            name = Some(n.to_string());
        } else if let (Some(st), Some(pid)) = (l.strip_prefix("TST="), pid) {
            if st == "ESTABLISHED" {
                *conns.entry(pid).or_insert(0) += 1;
            } else if st == "LISTEN" {
                if let Some(p) = name.as_deref().and_then(|n| port.captures(n)).and_then(|m| m[1].parse::<i64>().ok()) {
                    let v = ports.entry(pid).or_default();
                    if !v.contains(&p) {
                        v.push(p);
                    }
                }
            }
        }
    }
    (conns, ports)
}

/// `lsof -a -d cwd -Fpn`: pid → working folder.
pub fn parse_cwds(text: &str) -> HashMap<i64, String> {
    let (mut map, mut cur) = (HashMap::new(), None);
    for l in text.lines() {
        if let Some(p) = l.strip_prefix('p') {
            cur = p.parse::<i64>().ok();
        } else if let (Some(n), Some(c)) = (l.strip_prefix('n'), cur) {
            map.insert(c, n.to_string());
        }
    }
    map
}

/// Per pid the GPU time (ns) of the Metal clients, from `ioreg -r -c AGXDeviceUserClient -l -d 1`.
pub fn parse_gpu_clients(text: &str) -> HashMap<i64, f64> {
    let (creator, acc) = (Regex::new(r#""IOUserClientCreator" = "pid (\d+),"#).expect("regex"), Regex::new(r#""accumulatedGPUTime"=(\d+)"#).expect("regex"));
    let mut out: HashMap<i64, f64> = HashMap::new();
    let mut starts: Vec<usize> = text.match_indices("\n+-o ").map(|(i, _)| i + 1).collect();
    starts.insert(0, 0);
    starts.push(text.len());
    for w in starts.windows(2) {
        let block = &text[w[0]..w[1]];
        let Some(pid) = creator.captures(block).and_then(|m| m[1].parse::<i64>().ok()).filter(|p| *p != 0) else { continue };
        let ns: f64 = acc.captures_iter(block).filter_map(|m| m[1].parse::<f64>().ok()).sum();
        *out.entry(pid).or_insert(0.0) += ns;
    }
    out
}

/// `nettop -x -J bytes_in,bytes_out` lines «name.pid,in,out,».
pub fn parse_nettop(text: &str) -> HashMap<i64, (f64, f64)> {
    let re = Regex::new(r"\.(\d+),(\d+),(\d+),?\s*$").expect("regex");
    text.lines().filter_map(|l| {
        let m = re.captures(l)?;
        Some((m[1].parse().ok()?, (m[2].parse().ok()?, m[3].parse().ok()?)))
    }).collect()
}

struct GpuSnap {
    at: u64,
    gpu: HashMap<i64, f64>,
    net: HashMap<i64, (f64, f64)>,
}

type GpuNet = (HashMap<i64, f64>, HashMap<i64, (f64, f64)>, Option<f64>);

/// Speeds between two readings: a counter that goes down (pid reused, sockets closed) is not negative traffic: zero.
fn rates(prev: &GpuSnap, cur: &GpuSnap) -> GpuNet {
    let (mut gpu, mut net) = (HashMap::new(), HashMap::new());
    if cur.at <= prev.at {
        return (gpu, net, None);
    }
    let dt = (cur.at - prev.at) as f64;
    for (pid, ns) in &cur.gpu {
        let d = ns - prev.gpu.get(pid).copied().unwrap_or(*ns);
        if d > 0.0 {
            gpu.insert(*pid, (d / (dt * 1e6) * 100.0).min(100.0));
        }
    }
    for (pid, (i, o)) in &cur.net {
        let Some(p) = prev.net.get(pid) else { continue };
        let (din, dout) = (i - p.0, o - p.1);
        let (a, b) = (if din > 0.0 { din / (dt / 1000.0) } else { 0.0 }, if dout > 0.0 { dout / (dt / 1000.0) } else { 0.0 });
        if a > 0.0 || b > 0.0 {
            net.insert(*pid, (a, b));
        }
    }
    (gpu, net, Some(dt / 1000.0))
}

/// Per pid the pid macOS says is responsible and the physical footprint in bytes (the «Memory» column of Activity
/// Monitor). A process of another user is refused by libproc: footprint 0.
#[cfg(target_os = "macos")]
fn libproc(pids: &[i64]) -> HashMap<i64, (i64, f64)> {
    #[repr(C)]
    struct RUsage {
        uuid: [u8; 16],
        counters: [u64; 10],
    }
    unsafe extern "C" {
        fn proc_pid_rusage(pid: i32, flavor: i32, buffer: *mut std::ffi::c_void) -> i32;
        fn responsibility_get_pid_responsible_for_pid(pid: i32) -> i32;
    }
    pids.iter().map(|&p| {
        let mut r = RUsage { uuid: [0; 16], counters: [0; 10] };
        // SAFETY: flavor 0 fills a rusage_info_v0 (16 bytes of uuid and ten u64), the struct above has exactly that size
        let ok = unsafe { proc_pid_rusage(p as i32, 0, &mut r as *mut RUsage as *mut std::ffi::c_void) } == 0;
        // SAFETY: a plain call with an int, no pointers
        let resp = unsafe { responsibility_get_pid_responsible_for_pid(p as i32) } as i64;
        (p, (resp, if ok { r.counters[7] as f64 } else { 0.0 }))
    }).collect()
}

#[cfg(not(target_os = "macos"))]
fn libproc(_pids: &[i64]) -> HashMap<i64, (i64, f64)> {
    HashMap::new()
}

fn wants_cwd(r: &Row, me: &str) -> bool {
    if r.user != me {
        return false;
    }
    let py_app = Regex::new(r"/Python\.app/Contents/MacOS/Python\b").expect("regex");
    if r.command.contains(".app/Contents/") && !py_app.is_match(&r.command) {
        return false;
    }
    r.ppid <= 1 || census::agent_kind(&r.command).is_some() || census::dev_server_kind(&r.command).is_some()
        || Regex::new(r"(^|/)(node|bun|python3?|deno|Python)\s").expect("regex").is_match(&r.command)
}

#[derive(Default)]
struct State {
    cache: Option<(Instant, Value)>,
    busy: bool,
    streaks: HashMap<i64, i64>,
    cwds: HashMap<i64, (String, Option<String>)>,
    plists: HashMap<String, Value>,
    gpu_last: Option<GpuSnap>,
    cpu_marks: CpuMarks,
    aw: Option<Map<String, Value>>,
    aw_at: Option<Instant>,
    aw_busy: bool,
    aw_loaded: bool,
    titles: Option<(Instant, Value)>,
    titles_busy: bool,
}

pub struct Procs {
    paths: Paths,
    topics_scripts: Option<PathBuf>,
    gateway_log: Option<PathBuf>,
    fp: Footprints,
    st: Mutex<State>,
}

impl Procs {
    pub fn new(paths: Paths, topics_scripts: Option<PathBuf>, gateway_log: Option<PathBuf>) -> Procs {
        Procs { paths, topics_scripts, gateway_log, fp: Footprints::default(), st: Mutex::new(State::default()) }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.st.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The census: the copy if it is under 30 s old; an older one is served at once and read again behind, except for
    /// whoever asks `fresh` and the very first read.
    pub async fn get(self: &Arc<Self>, fresh: bool) -> Result<Value, String> {
        let cached = self.lock().cache.clone();
        if let Some((at, v)) = &cached {
            if at.elapsed() < CACHE {
                return Ok(v.clone());
            }
            if !fresh {
                let start = { let mut s = self.lock(); !std::mem::replace(&mut s.busy, true) };
                if start {
                    let me = self.clone();
                    tokio::spawn(async move {
                        let _ = me.refresh().await;
                    });
                }
                return Ok(v.clone());
            }
        }
        let r = self.refresh().await;
        match (r, cached) {
            (Ok(v), _) => Ok(v),
            (Err(_), Some((_, v))) => Ok(v),
            (Err(e), None) => Err(e),
        }
    }

    async fn refresh(self: &Arc<Self>) -> Result<Value, String> {
        let r = self.read_all().await;
        let mut s = self.lock();
        s.busy = false;
        if let Ok(v) = &r {
            s.cache = Some((Instant::now(), v.clone()));
        }
        r
    }

    async fn read_all(self: &Arc<Self>) -> Result<Value, String> {
        let home = self.paths.home.to_string_lossy().into_owned();
        let me = out("/usr/bin/id", &["-un"], 3).await.trim().to_string();
        let ps_text = out("/bin/ps", &["-axo", "pid=,ppid=,stat=,user=,etime=,command="], 8).await;
        let mut rows = parse_ps(&ps_text);
        if rows.is_empty() {
            return Err("ps muto".into());
        }
        let alive: Vec<i64> = rows.iter().filter(|r| !r.stat.contains('Z')).map(|r| r.pid).collect();
        let pids_all: Vec<i64> = rows.iter().map(|r| r.pid).collect();
        let (lib, lsof, launch, rss_text, gn) = tokio::join!(
            async { let p = pids_all.clone(); tokio::task::spawn_blocking(move || libproc(&p)).await.unwrap_or_default() },
            out("/usr/sbin/lsof", &["-nP", "-iTCP", "-FpnT"], 8),
            out("/bin/launchctl", &["list"], 8),
            out("/bin/ps", &["-axo", "pid=,rss=,time="], 8),
            self.sample_gpu_net(),
        );
        let mut fps: HashMap<i64, f64> = lib.iter().filter(|(_, v)| v.1 > 0.0).map(|(p, v)| (*p, v.1 / 1_048_576.0)).collect();
        let rss: HashMap<i64, f64> = rss_text.lines().filter_map(|l| { let mut t = l.split_whitespace(); Some((t.next()?.parse().ok()?, t.next()?.parse().ok()?)) }).collect();
        let cpu_time: HashMap<i64, f64> = rss_text.lines().filter_map(|l| { let mut t = l.split_whitespace(); Some((t.next()?.parse().ok()?, cpu_time_seconds(t.nth(1)?)?)) }).collect();
        let cpu = cpu_average(&mut self.lock().cpu_marks, super::now_ms(), &cpu_time);
        // the ones libproc cannot read (root's): footprint or top, only for the 12 biggest by RSS
        let mut missing: Vec<i64> = alive.iter().copied().filter(|p| !fps.contains_key(p)).collect();
        missing.sort_by(|a, b| rss.get(b).unwrap_or(&0.0).partial_cmp(rss.get(a).unwrap_or(&0.0)).unwrap_or(std::cmp::Ordering::Equal));
        missing.truncate(12);
        if !missing.is_empty() {
            let m: Vec<u32> = missing.iter().map(|p| *p as u32).collect();
            for (p, mb) in self.fp.map(&m).await {
                fps.insert(p as i64, mb);
            }
        }
        // the working folder only for who is named from there (agents, servers, interpreters, orphans)
        let want: Vec<i64> = rows.iter().filter(|r| !r.stat.contains('Z') && wants_cwd(r, &me)).map(|r| r.pid).take(400).collect();
        let cwds = self.cached_cwds(&want, &rows).await;
        let conns_unknown = lsof.trim().is_empty();
        let (conns, ports) = parse_lsof_tcp(&lsof);
        for r in rows.iter_mut() {
            r.fp_mb = fps.get(&r.pid).copied().unwrap_or(0.0);
            r.resp = lib.get(&r.pid).map(|v| v.0).filter(|x| *x != 0).unwrap_or(r.pid);
            r.cwd = cwds.get(&r.pid).cloned().unwrap_or_default();
        }
        let cwd_gone: Vec<i64> = cwds.iter().filter(|(_, d)| !Path::new(d.as_str()).exists() || d.contains("/.Trash/")).map(|(p, _)| *p).collect();
        let launchd = self.launchd_info(&launch, &home).await;
        let live: HashSet<i64> = alive.iter().copied().collect();
        let quiet = {
            let mut s = self.lock();
            if conns_unknown {
                s.streaks.clone()
            } else {
                for p in &live {
                    let n = if conns.get(p).copied().unwrap_or(0) == 0 { s.streaks.get(p).copied().unwrap_or(0) + 1 } else { 0 };
                    s.streaks.insert(*p, n);
                }
                s.streaks.retain(|p, _| live.contains(p));
                s.streaks.clone()
            }
        };
        let procs: Vec<Value> = rows.iter().map(|r| json!({
            "pid": r.pid, "ppid": r.ppid, "command": r.command, "user": r.user, "etime": r.etime, "stat": r.stat,
            "fpMB": r.fp_mb, "resp": r.resp, "cwd": if r.cwd.is_empty() { Value::Null } else { json!(r.cwd) },
        })).collect();
        let mut input = json!({
            "now": super::now_ms(), "home": home, "me": me, "procs": procs, "launchd": launchd, "connsUnknown": conns_unknown,
            "loginItems": [],
            "sessions": read_sessions(&self.paths.home.join(".claude/sessions"), &live),
            "topicsScripts": self.topics_scripts.as_deref().map(read_topics_scripts).unwrap_or_default(),
            "topicTitles": self.cached_titles(),
            "conns": map_of(&conns, |v| json!(v)), "ports": map_of(&ports, |v| json!(v)),
            "cwdGone": cwd_gone, "quietStreak": map_of(&quiet, |v| json!(v)),
            "mcpCalls": self.gateway_log.as_deref().map(mcp_calls).unwrap_or_else(|| json!({})),
        });
        input["cpu"] = cpu.as_ref().map_or(Value::Null, |c| map_of(&c.0, |v| json!(v)));
        input["cpuWindowS"] = cpu.as_ref().map_or(Value::Null, |c| json!(c.1));
        if let Some(aw) = self.cached_aw() {
            input["awHours"] = Value::Object(aw);
        }
        if let Some(w) = gn.2 {
            input["gpu"] = map_of(&gn.0, |v| json!(v));
            input["net"] = map_of(&gn.1, |v| json!([v.0, v.1]));
            input["gpuNetWindowS"] = json!(w);
        }
        Ok(census::build(&input))
    }

    async fn cached_cwds(&self, pids: &[i64], rows: &[Row]) -> HashMap<i64, String> {
        let key_of: HashMap<i64, String> = rows.iter().map(|r| (r.pid, format!("{}|{}", r.command, r.etime.split(['-', ':']).count()))).collect();
        let fresh: Vec<i64> = {
            let s = self.lock();
            pids.iter().copied().filter(|p| s.cwds.get(p).map(|c| &c.0) != key_of.get(p)).collect()
        };
        if !fresh.is_empty() {
            let list = fresh.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(",");
            let got = parse_cwds(&out("/usr/sbin/lsof", &["-a", "-d", "cwd", "-Fpn", "-p", &list], 5).await);
            let mut s = self.lock();
            for p in &fresh {
                s.cwds.insert(*p, (key_of.get(p).cloned().unwrap_or_default(), got.get(p).cloned()));
            }
        }
        let mut s = self.lock();
        s.cwds.retain(|p, _| key_of.contains_key(p));
        pids.iter().filter_map(|p| s.cwds.get(p).and_then(|c| c.1.clone()).map(|d| (*p, d))).collect()
    }

    /// The jobs launchd runs with their plist details (keep alive, interval, sockets), kept for the life of the service.
    async fn launchd_info(&self, list: &str, home: &str) -> Vec<Value> {
        let skip = Regex::new(r"^(com\.apple\.|application\.|anonymous\.)").expect("regex");
        let mut out_v = Vec::new();
        for (pid, label) in parse_launchctl_list(list).into_iter().filter(|(_, l)| !skip.is_match(l)) {
            let known = self.lock().plists.get(&label).cloned();
            let info = match known {
                Some(i) => i,
                None => {
                    let mut info = json!({});
                    for dir in [format!("{home}/Library/LaunchAgents"), "/Library/LaunchAgents".into(), "/Library/LaunchDaemons".into()] {
                        let f = format!("{dir}/{label}.plist");
                        if !Path::new(&f).exists() {
                            continue;
                        }
                        if let Ok(j) = serde_json::from_str::<Value>(&out("/usr/bin/plutil", &["-convert", "json", "-o", "-", &f], 3).await) {
                            info = json!({ "keepAlive": truthy(&j["KeepAlive"]), "runAtLoad": truthy(&j["RunAtLoad"]), "interval": j["StartInterval"].as_f64().unwrap_or(0.0), "sockets": truthy(&j["Sockets"]), "plist": f });
                        }
                        break;
                    }
                    self.lock().plists.insert(label.clone(), info.clone());
                    info
                }
            };
            let mut v = json!({ "pid": pid, "label": label });
            if let (Some(o), Some(i)) = (v.as_object_mut(), info.as_object()) {
                o.extend(i.clone());
            }
            out_v.push(v);
        }
        out_v
    }

    async fn sample_gpu_net(&self) -> GpuNet {
        async fn read() -> (GpuSnap, bool) {
            let (io, nt) = tokio::join!(
                out("/usr/sbin/ioreg", &["-r", "-c", "AGXDeviceUserClient", "-l", "-d", "1"], 4),
                // `-n`: senza, nettop chiede al DNS il nome di ogni indirizzo collegato, e il router di casa blocca chi chiede troppo.
                out("/usr/bin/nettop", &["-n", "-P", "-L", "1", "-x", "-t", "external", "-J", "bytes_in,bytes_out"], 4),
            );
            (GpuSnap { at: super::now_ms(), gpu: parse_gpu_clients(&io), net: parse_nettop(&nt) }, !io.trim().is_empty() || !nt.trim().is_empty())
        }
        let (mut cur, ok) = read().await;
        if !ok {
            return (HashMap::new(), HashMap::new(), None);
        }
        let prev = self.lock().gpu_last.take();
        let prev = match prev {
            Some(p) if cur.at.saturating_sub(p.at) <= GPU_MAX_GAP_MS && cur.at.saturating_sub(p.at) >= 500 => p,
            _ => {
                tokio::time::sleep(GPU_FIRST_GAP).await;
                let first = std::mem::replace(&mut cur, read().await.0);
                first
            }
        };
        let r = rates(&prev, &cur);
        self.lock().gpu_last = Some(cur);
        r
    }

    /// Card titles by topic id (the owner of a Topics command is the card that launched it). Kept 5 minutes and read
    /// behind: the first answer has no titles and the owner says the session key, as with Topics off.
    fn cached_titles(self: &Arc<Self>) -> Value {
        let (start, cur) = {
            let mut s = self.lock();
            let due = s.titles.as_ref().is_none_or(|(at, _)| at.elapsed() > Duration::from_secs(300));
            (due && !std::mem::replace(&mut s.titles_busy, true), s.titles.as_ref().map(|t| t.1.clone()))
        };
        if start {
            let (me, ca) = (self.clone(), self.paths.topics_ca.clone());
            tokio::spawn(async move {
                let tasks = match ca { Some(ca) => fetch_topic_tasks(&ca).await, None => vec![] };
                let mut s = me.st.lock().unwrap_or_else(|e| e.into_inner());
                s.titles_busy = false;
                // a failed read keeps the last titles and tries again after the same wait
                let prev = s.titles.as_ref().map(|t| t.1.clone()).unwrap_or_else(|| json!({}));
                s.titles = Some((Instant::now(), if tasks.is_empty() { prev } else { titles_from_tasks(&tasks) }));
            });
        }
        cur.unwrap_or_else(|| json!({}))
    }

    /// Hours in the foreground per app in the last 14 days (ActivityWatch): the last good reading, even from disk; the
    /// new one starts behind every 30 minutes (2 if it failed), never waited for.
    fn cached_aw(self: &Arc<Self>) -> Option<Map<String, Value>> {
        let file = self.paths.cache.join("aw-hours.json");
        let start = {
            let mut s = self.lock();
            if !s.aw_loaded {
                s.aw_loaded = true;
                s.aw = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v["hours"].as_object().cloned());
            }
            let due = s.aw_at.is_none_or(|a| a.elapsed() > AW_CACHE);
            due && !std::mem::replace(&mut s.aw_busy, true)
        };
        if start {
            let me = self.clone();
            tokio::spawn(async move {
                let v = read_aw_hours(AW_URL).await;
                let mut s = me.st.lock().unwrap_or_else(|e| e.into_inner());
                s.aw_busy = false;
                match v {
                    Some(h) => {
                        s.aw_at = Some(Instant::now());
                        let _ = std::fs::create_dir_all(file.parent().unwrap_or(Path::new(".")));
                        let _ = std::fs::write(&file, json!({ "at": super::now_ms(), "hours": h }).to_string());
                        s.aw = Some(h);
                    }
                    None => s.aw_at = Some(Instant::now().checked_sub(AW_CACHE - Duration::from_secs(120)).unwrap_or_else(Instant::now)),
                }
            });
        }
        self.lock().aw.clone()
    }
}

/// `assignedTopicId` → the card text without the «[tag]» prefix, one line, 60 characters.
pub fn titles_from_tasks(tasks: &[Value]) -> Value {
    let (tag, ws) = (Regex::new(r"^\[[^\]]+\]\s*").expect("regex"), Regex::new(r"\s+").expect("regex"));
    let mut out = Map::new();
    for t in tasks {
        let (Some(id), Some(text)) = (t["assignedTopicId"].as_str().filter(|x| !x.is_empty()), t["text"].as_str().filter(|x| !x.is_empty())) else { continue };
        let flat = ws.replace_all(&tag.replace(text, ""), " ").trim().chars().take(60).collect::<String>();
        out.insert(id.to_string(), json!(flat));
    }
    Value::Object(out)
}

/// The cards of every board, from the local Topics server (the certificate is the one of the owner's install).
async fn fetch_topic_tasks(ca: &Path) -> Vec<Value> {
    // A locked keychain would answer `security` with a dialog on every census tick.
    if crate::sb::cred::keychain_locked() {
        return vec![];
    }
    let token = out("/usr/bin/security", &["find-generic-password", "-s", "topics", "-a", "agent-token", "-w"], 5).await.trim().to_string();
    let Ok(pem) = std::fs::read(ca) else { return vec![] };
    if token.is_empty() {
        return vec![];
    }
    let Ok(cert) = reqwest::Certificate::from_pem(&pem) else { return vec![] };
    let Ok(client) = reqwest::Client::builder().add_root_certificate(cert).timeout(Duration::from_secs(4)).build() else { return vec![] };
    let Ok(r) = client.get("https://127.0.0.1:3333/api/all-boards/tasks").header("x-agent-token", token).send().await else { return vec![] };
    let Ok(j) = r.text().await.map(|t| serde_json::from_str::<Value>(&t).unwrap_or(Value::Null)) else { return vec![] };
    j.as_array().or_else(|| j["tasks"].as_array()).cloned().unwrap_or_default()
}

fn truthy(v: &Value) -> bool {
    !matches!(v, Value::Null | Value::Bool(false)) && v.as_f64() != Some(0.0) && v.as_str() != Some("")
}

fn map_of<T>(m: &HashMap<i64, T>, f: impl Fn(&T) -> Value) -> Value {
    Value::Object(m.iter().map(|(k, v)| (k.to_string(), f(v))).collect())
}

/// The agents' session files (`~/.claude/sessions/*.json`) of the processes that are still alive.
pub fn read_sessions(dir: &Path, alive: &HashSet<i64>) -> Vec<Value> {
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    rd.filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| serde_json::from_str::<Value>(&std::fs::read_to_string(e.path()).ok()?).ok())
        .filter(|j| j["pid"].as_i64().is_some_and(|p| alive.contains(&p)))
        .map(|j| json!({ "pid": j["pid"], "cwd": j["cwd"], "sessionId": j["sessionId"], "kind": j["kind"], "entrypoint": j["entrypoint"] }))
        .collect()
}

/// The registry of Topics commands (running and recent), as the census reads it.
pub fn read_topics_scripts(file: &Path) -> Vec<Value> {
    let Some(j) = std::fs::read_to_string(file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { return vec![] };
    ["running", "recent"].iter().flat_map(|k| j[*k].as_array().cloned().unwrap_or_default()).map(|s| json!({
        "processId": s["processId"], "scriptName": s["scriptName"], "command": s["command"], "pid": s["pid"], "pidLstart": s["pidLstart"], "startedAt": s["startedAt"],
        "status": s["status"], "topicId": s["cmd"]["topicId"], "sessionKey": s["cmd"]["sessionKey"], "projectPath": s["projectPath"],
    })).collect()
}

/// «[mcp-gateway] wigolo.search ok 140ms» lines: calls per child, over the last 8 MB of the log.
pub fn mcp_calls(file: &Path) -> Value {
    use std::io::{Read, Seek, SeekFrom};
    let mut calls: Map<String, Value> = Map::new();
    let Ok(mut f) = std::fs::File::open(file) else { return json!({}) };
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    let len = size.min(8 * 1024 * 1024);
    let mut buf = vec![0u8; len as usize];
    if f.seek(SeekFrom::Start(size - len)).is_err() || f.read_exact(&mut buf).is_err() {
        return json!({});
    }
    let re = Regex::new(r"\[mcp-gateway\] ([\w-]+)\.[\w.-]+ (?:ok|err|error)\b").expect("regex");
    for m in re.captures_iter(&String::from_utf8_lossy(&buf)) {
        let n = calls.get(&m[1]).and_then(Value::as_i64).unwrap_or(0) + 1;
        calls.insert(m[1].to_string(), json!(n));
    }
    Value::Object(calls)
}

/// Window and presence buckets paired by the name of the Mac they end with: ActivityWatch opens new ones when the Mac
/// changes name, and a window of one name crossed with the presence of another is empty.
pub fn aw_pairs(buckets: &Value) -> Vec<(String, String)> {
    let Some(all) = buckets.as_object() else { return vec![] };
    let mut pairs: Vec<(String, String)> = all.keys().filter_map(|w| {
        let afk = format!("aw-watcher-afk_{}", w.strip_prefix("aw-watcher-window_")?);
        all.contains_key(&afk).then(|| (w.clone(), afk))
    }).collect();
    pairs.sort();
    pairs
}

/// Hours per app summed over every name the Mac had. `None` when nothing was measured: no use is never written as zero.
async fn read_aw_hours(url: &str) -> Option<Map<String, Value>> {
    let now = super::now_ms() as i64;
    let iso = |t: i64| chrono::DateTime::from_timestamp_millis(t).map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()).unwrap_or_default();
    let period = format!("{}/{}", iso(now - 14 * 86_400_000), iso(now));
    let c = reqwest::Client::builder().timeout(Duration::from_secs(180)).build().ok()?;
    let buckets: Value = serde_json::from_str(&c.get(format!("{url}/api/0/buckets/")).send().await.ok()?.text().await.ok()?).ok()?;
    let mut out: Map<String, Value> = Map::new();
    for (win, afk) in aw_pairs(&buckets) {
        let body = json!({ "timeperiods": [period], "query": [
            format!("win = flood(query_bucket({}));", json!(win)),
            format!("afk = flood(query_bucket({}));", json!(afk)),
            "win = filter_period_intersect(win, filter_keyvals(afk, \"status\", [\"not-afk\"]));",
            "win = merge_events_by_keys(win, [\"app\"]);",
            "RETURN = sort_by_duration(win);"] });
        let text = c.post(format!("{url}/api/0/query/")).header("content-type", "application/json").body(body.to_string()).send().await.ok()?.text().await.ok()?;
        let r: Value = serde_json::from_str(&text).ok()?;
        for e in r.get(0)?.as_array()? {
            if let Some(app) = e["data"]["app"].as_str().filter(|a| !a.is_empty()) {
                let cur = out.get(app).and_then(Value::as_f64).unwrap_or(0.0);
                out.insert(app.to_string(), json!(cur + e["duration"].as_f64().unwrap_or(0.0) / 3600.0));
            }
        }
    }
    (!out.is_empty()).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tables_read_like_the_node_ones() {
        let ps = parse_ps("  1     0 Ss   root     10-02:03:04 /sbin/launchd\n 99     1 S    me          05:00 node /x/y z\n");
        assert_eq!((ps.len(), ps[1].pid, ps[1].ppid, ps[1].user.as_str(), ps[1].command.as_str()), (2, 99, 1, "me", "node /x/y z"));
        assert_eq!(parse_launchctl_list("PID\tStatus\tLabel\n100\t0\tcom.x.a\n-\t0\tcom.x.b\n"), vec![(100, "com.x.a".to_string())]);
        let (c, p) = parse_lsof_tcp("p10\nn*:8080\nTST=LISTEN\nn192.0.2.4:5->198.51.100.9:443\nTST=ESTABLISHED\np11\nn*:9229\nTST=LISTEN\n");
        assert_eq!((c.get(&10).copied(), p.get(&10).cloned(), p.get(&11).cloned()), (Some(1), Some(vec![8080]), Some(vec![9229])));
        assert_eq!(parse_cwds("p5\nfcwd\nn/tmp/a\np6\nn/b").get(&6).map(String::as_str), Some("/b"));
        let io = "+-o AGXDeviceUserClient  <class>\n  | \"IOUserClientCreator\" = \"pid 42, node\"\n  | {\"accumulatedGPUTime\"=100}\n+-o AGXDeviceUserClient <class>\n  | \"IOUserClientCreator\" = \"pid 42, node\"\n  | {\"accumulatedGPUTime\"=50}\n";
        assert_eq!(parse_gpu_clients(io).get(&42), Some(&150.0));
        assert_eq!(parse_nettop("node.77,1000,2000,\nbad line\n").get(&77), Some(&(1000.0, 2000.0)));
        let (a, b) = (GpuSnap { at: 0, gpu: HashMap::from([(1, 0.0)]), net: HashMap::from([(1, (100.0, 200.0))]) }, GpuSnap { at: 2000, gpu: HashMap::from([(1, 1e9)]), net: HashMap::from([(1, (300.0, 100.0))]) });
        let (g, n, w) = rates(&a, &b);
        assert_eq!((g.get(&1).map(|x| x.round()), n.get(&1).copied(), w), (Some(50.0), Some((100.0, 0.0)), Some(2.0)));
    }

    /// A stand-in ActivityWatch with the Mac under two names: each pair answers its own hours.
    #[tokio::test]
    async fn two_names_of_the_mac_add_up_and_an_empty_reading_is_not_zero() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        async fn serve(buckets: &'static str) -> String {
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", l.local_addr().unwrap());
            tokio::spawn(async move {
                while let Ok((mut s, _)) = l.accept().await {
                    let (mut req, mut buf) = (String::new(), [0u8; 4096]);
                    // the request is whole when the headers ended and, for a query, the body closed
                    while !(req.contains("\r\n\r\n") && (req.starts_with("GET") || req.ends_with('}'))) {
                        let n = s.read(&mut buf).await.unwrap();
                        if n == 0 { break; }
                        req.push_str(&String::from_utf8_lossy(&buf[..n]));
                    }
                    let body = if req.starts_with("GET") { buckets.to_string() }
                        else if req.contains("window_Old") && req.contains("afk_Old") { r#"[[{"duration":3600,"data":{"app":"Discord"}},{"duration":7200,"data":{"app":"Helium"}}]]"#.into() }
                        else if req.contains("window_New") && req.contains("afk_New") { r#"[[{"duration":1800,"data":{"app":"Discord"}}]]"#.into() }
                        else { "[[]]".into() };
                    let _ = s.write_all(format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
                }
            });
            url
        }
        let two = serve(r#"{"aw-watcher-window_Old.local":{},"aw-watcher-window_New.home":{},"aw-watcher-afk_Old.local":{},"aw-watcher-afk_New.home":{},"aw-stopwatch":{}}"#).await;
        let h = read_aw_hours(&two).await.expect("hours");
        assert_eq!((h["Discord"].as_f64(), h["Helium"].as_f64()), (Some(1.5), Some(2.0)));
        let crossed = serve(r#"{"aw-watcher-window_Old.local":{},"aw-watcher-afk_New.home":{}}"#).await;
        assert!(read_aw_hours(&crossed).await.is_none());
    }

    #[test]
    fn cpu_is_the_average_over_at_least_a_minute() {
        assert_eq!((cpu_time_seconds("2:03.50"), cpu_time_seconds("1:00:00")), (Some(123.5), Some(3600.0)));
        let mut m = CpuMarks::new();
        assert!(cpu_average(&mut m, 1_000, &HashMap::from([(1, 10.0)])).is_none());
        assert!(cpu_average(&mut m, 31_000, &HashMap::from([(1, 30.0)])).is_none());
        let (pct, w) = cpu_average(&mut m, 101_000, &HashMap::from([(1, 60.0), (2, 25.0)])).unwrap();
        assert_eq!((w, pct[&1].round(), pct[&2]), (70.0, 43.0, 25.0 / 70.0 * 100.0));
        assert!(cpu_average(&mut m, 101_000 + CPU_STALE_MS + 1, &HashMap::new()).is_none());
    }

    #[test]
    fn card_titles_lose_their_tag_and_stay_short() {
        let t = titles_from_tasks(&[json!({ "assignedTopicId": "t1", "text": "[bug]  Titolo   della\ncard" }), json!({ "text": "senza topic" }), json!({ "assignedTopicId": "t2", "text": "x".repeat(90) })]);
        assert_eq!(t["t1"], "Titolo della card");
        assert_eq!(t["t2"].as_str().unwrap().len(), 60);
        assert!(t.get("t3").is_none());
    }

    #[test]
    fn sessions_and_topics_commands_come_from_files() {
        let d = std::env::temp_dir().join(format!("census-read-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("a.json"), r#"{"pid":7,"cwd":"/w","sessionId":"s1"}"#).unwrap();
        std::fs::write(d.join("b.json"), r#"{"pid":8,"cwd":"/x"}"#).unwrap();
        assert_eq!(read_sessions(&d, &HashSet::from([7])).len(), 1);
        std::fs::write(d.join("scripts.json"), r#"{"running":[{"processId":"p1","pid":5,"cmd":{"topicId":"t"}}],"recent":[{"processId":"p2","pid":6}]}"#).unwrap();
        let s = read_topics_scripts(&d.join("scripts.json"));
        assert_eq!((s.len(), s[0]["topicId"].as_str()), (2, Some("t")));
        std::fs::write(d.join("gw.log"), "[mcp-gateway] wigolo.search ok 1ms\n[mcp-gateway] wigolo.fetch err 2ms\nnoise\n").unwrap();
        assert_eq!(mcp_calls(&d.join("gw.log"))["wigolo"], 2);
        let _ = std::fs::remove_dir_all(&d);
    }
}

#[cfg(test)]
mod live_titles {
    /// Needs the owner's Topics running: `HUB_TEST_TOPICS_CA=<ca-cert.pem> cargo test live_titles -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn the_local_topics_server_answers_with_cards() {
        let ca = std::env::var("HUB_TEST_TOPICS_CA").expect("HUB_TEST_TOPICS_CA");
        let tasks = super::fetch_topic_tasks(std::path::Path::new(&ca)).await;
        assert!(!tasks.is_empty(), "no cards read");
    }
}
