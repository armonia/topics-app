//! The cloud server card of `/api/machines`: the pay-per-use servers (offload, CI runners, Topics nodes) read from
//! `cloud-server-state json`, and the fixed node read over one ssh in read-only mode. Same texts and timeline as `machines.mjs`,
//! `hetzner.mjs` and `node-probe.mjs`. The key, the host and the pool are the user's: nothing of them is written here, the
//! address comes from the pool's state file and the paths from the home folder (or `HUB_NODE_POOL` / `HUB_NODE_KEY` / `HUB_NODE_CACHE`).
use super::machines::{job_text, top_procs};
use super::{cap, fixed_it, js_round, now_ms, num};
use crate::reads::macstate::LIMITS;
use regex::Regex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

pub const TTL_OFF: Duration = Duration::from_secs(60);
pub const TTL_ON: Duration = Duration::from_secs(15);
pub const NODE_TTL_MS: u64 = 50_000;
const DAY_S: f64 = 86400.0;
const DAY_MS: u64 = 86_400_000;
const NODE_GAP_S: f64 = 180.0;
const NODE_BUSY_PCT: f64 = 15.0;
pub const PROBE_TOP: usize = 30;

/// One round on the node: /proc/stat before and after `top` gives the total CPU over the same window as the per-process
/// %CPU; the candidates are the top 30 by CPU and by memory; the last «A n kB» line is the total of the processes.
pub fn probe_script() -> String {
    [
        "head -1 /proc/stat".to_string(),
        format!("T=$(top -bn2 -d0.5 -o %CPU -w 512 | awk '/^ *PID/{{n++;next}} n==2 && $1~/^[0-9]+$/ && $9>0 {{print $1, $9; if(++k=={PROBE_TOP}) exit}}')"),
        "head -1 /proc/stat".to_string(),
        "echo \"T $T\" | tr \"\\n\" \",\" ; echo".to_string(),
        "echo \"N $(nproc)\"".to_string(),
        "grep -E '^(MemTotal|MemAvailable):' /proc/meminfo".to_string(),
        "df -Pk / | tail -1 | sed 's/^/D /'".to_string(),
        format!("L=$({{ echo \"$T\" | awk '{{print $1}}'; ps -eo pid= --sort=-rss | head -{PROBE_TOP}; }} | awk 'NF{{print $1}}' | sort -u | paste -sd, -)"),
        "[ -n \"$L\" ] && ps -o pid=,rss=,comm=,args= -p \"$L\" | sed 's/^/P /'".to_string(),
        "ps -N --ppid 2 -p 2 -o rss= | awk '{n++; s+=$1} END {print \"A\", n+0, s+0}'".to_string(),
    ]
    .join("\n")
}

/// The text of one round → {cpu, mem, disk, diskFreeGB, cores, memTotalGB, procs, procsTotal}. A missing part stays null.
pub fn parse_node_probe(text: &str) -> Value {
    let lines: Vec<&str> = text.lines().collect();
    let stats: Vec<Vec<f64>> = lines.iter().filter(|l| l.starts_with("cpu") && l[3..].starts_with(char::is_whitespace)).map(|l| l.split_whitespace().skip(1).map(|x| x.parse().unwrap_or(f64::NAN)).collect()).collect();
    let mut cpu = Value::Null;
    if stats.len() >= 2 {
        let (a, b) = (&stats[0], &stats[1]);
        let tot = |v: &Vec<f64>| v.iter().sum::<f64>();
        let idle = |v: &Vec<f64>| v.get(3).copied().unwrap_or(0.0) + v.get(4).copied().unwrap_or(0.0);
        let dt = tot(b) - tot(a);
        if dt > 0.0 {
            cpu = json!(js_round((1.0 - (idle(b) - idle(a)) / dt) * 100.0).clamp(0.0, 100.0) as i64);
        }
    }
    let kv = |k: &str| lines.iter().find_map(|l| l.strip_prefix(k)?.strip_prefix(':')?.split_whitespace().next()?.parse::<f64>().ok());
    let (total, avail) = (kv("MemTotal"), kv("MemAvailable"));
    let mem = total.filter(|t| *t > 0.0).map(|t| js_round((1.0 - avail.unwrap_or(t) / t) * 100.0) as i64);
    let (mut disk, mut free) = (Value::Null, Value::Null);
    if let Some(d) = lines.iter().find(|l| l.starts_with("D ")).map(|l| l.split_whitespace().collect::<Vec<_>>()).filter(|d| d.len() >= 5) {
        let (used, av) = (d[3].parse::<f64>().unwrap_or(0.0), d[4].parse::<f64>().unwrap_or(0.0));
        if used + av > 0.0 {
            disk = json!(js_round(used / (used + av) * 100.0) as i64);
            free = num(av / 1_048_576.0);
        }
    }
    let cores = lines.iter().find(|l| l.starts_with("N ")).and_then(|l| l[2..].trim().parse::<i64>().ok()).filter(|c| *c != 0);
    let mut cpu_of: HashMap<String, f64> = HashMap::new();
    if let Some(t) = lines.iter().find(|l| l.starts_with("T ")) {
        for part in t[2..].split(',') {
            let mut w = part.split_whitespace();
            if let Some(pid) = w.next().filter(|p| p.chars().all(|c| c.is_ascii_digit())) {
                cpu_of.insert(pid.to_string(), w.next().map(|x| x.replace(',', ".")).and_then(|x| x.parse::<f64>().ok()).unwrap_or(0.0));
            }
        }
    }
    let boring = Regex::new(r"^(MainThread|Thread|tokio-runtime|node-MainThread)").unwrap();
    let line_p = Regex::new(r"^P\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$").unwrap();
    let (mut seen, mut procs) = (std::collections::HashSet::new(), Vec::new());
    for l in &lines {
        let Some(m) = line_p.captures(l) else { continue };
        if m[1] == *"1" || !seen.insert(m[1].to_string()) {
            continue;
        }
        let (rss, comm, args) = (m[2].parse::<f64>().unwrap_or(0.0), &m[3], m[4].trim_end());
        // «MainThread» is the name of node's thread, not of the program: the real name is the executable
        let name = if boring.is_match(comm) && !args.is_empty() { args.split_whitespace().next().unwrap_or("").rsplit('/').next().unwrap_or("").to_string() } else { comm.to_string() };
        let mut p = json!({ "name": name, "cpu_pct": num(cpu_of.get(&m[1]).copied().unwrap_or(0.0)), "mem_mb": js_round(rss / 1024.0) as i64 });
        if !args.is_empty() {
            p["cmd"] = json!(args.chars().take(200).collect::<String>());
        }
        procs.push(p);
    }
    // «A <n> <rss kB>»: when the line is missing or cut, the total is not guessed
    let procs_total = lines.iter().find_map(|l| {
        let w: Vec<&str> = l.split_whitespace().collect();
        if w.len() == 3 && w[0] == "A" { Some((w[1].parse::<f64>().ok()?, w[2].parse::<f64>().ok()?)) } else { None }
    }).filter(|(n, _)| *n > 0.0).map(|(n, rss)| json!({ "n": num(n), "memMB": js_round(rss / 1024.0) as i64 }));
    json!({ "cpu": cpu, "mem": mem, "disk": disk, "diskFreeGB": free, "cores": cores, "memTotalGB": total.map(|t| num(t / 1_048_576.0)), "procs": procs, "procsTotal": procs_total })
}

/// The fixed node in the pool's registry: the slot marked `fixed`, its address and its known_hosts.
pub fn permanent_node(pool: &Path) -> Option<(String, String, PathBuf)> {
    let st: Value = serde_json::from_str(&std::fs::read_to_string(pool.join("state.json")).ok()?).ok()?;
    let s = st["slots"].as_object()?.values().find(|x| x["fixed"].as_bool().unwrap_or(false) && x["ip"].as_str().is_some_and(|i| !i.is_empty()))?;
    let ip = s["ip"].as_str()?.to_string();
    let id = s["server_id"].as_str().map(str::to_string).or_else(|| s["server_id"].as_i64().map(|i| i.to_string())).unwrap_or_else(|| "x".into());
    Some((s["name"].as_str().filter(|n| !n.is_empty()).unwrap_or("nodo fisso").to_string(), ip.clone(), pool.join("known").join(format!("{ip}-{id}"))))
}

/// A master that died leaves its socket behind. With the file still there, `ControlMaster=yes` gives up multiplexing
/// and `-fN` keeps a plain connection alive forever: one leaked ssh per read (1600 on 08/12, 1.6 GB).
/// A socket that refuses connections is dead, so it goes before a new master is started.
fn clear_dead_sockets(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if e.file_name().to_string_lossy().starts_with("pn-") && std::os::unix::net::UnixStream::connect(&p).is_err() {
            let _ = std::fs::remove_file(&p);
        }
    }
}

pub struct Node {
    pub pool: PathBuf,
    pub key: PathBuf,
    /// The shared copy: the Node modules write the same file, so a read made by one is not repeated by the other.
    pub cache: PathBuf,
    pub socket_dir: PathBuf,
    state: Mutex<()>,
}

impl Node {
    pub fn new(paths: &super::Paths) -> Node {
        let env = |k: &str| std::env::var_os(k).map(PathBuf::from);
        Node {
            pool: env("HUB_NODE_POOL").unwrap_or_else(|| paths.node_pool.clone()),
            key: env("HUB_NODE_KEY").unwrap_or_else(|| paths.node_key.clone()),
            cache: env("HUB_NODE_CACHE").unwrap_or_else(|| paths.cache_new.join("permanent-node.json")),
            socket_dir: paths.cache_new.clone(),
            state: Mutex::new(()),
        }
    }

    fn base_args(&self, known: &Path) -> Vec<String> {
        let o = |k: &str| ["-o".to_string(), k.to_string()];
        let mut a: Vec<String> = vec!["-i".into(), self.key.display().to_string()];
        for k in ["IdentitiesOnly=yes", "BatchMode=yes", "ConnectTimeout=8", "StrictHostKeyChecking=yes"] {
            a.extend(o(k));
        }
        a.extend(o(&format!("UserKnownHostsFile={}", known.display())));
        for k in ["LogLevel=ERROR".to_string(), "ServerAliveInterval=15".to_string(), format!("ControlPath={}", self.socket_dir.join("pn-%C").display())] {
            a.extend(o(&k));
        }
        a
    }

    /// One shared connection kept for 10 minutes (ControlPersist): ssh into a loaded node costs 2-16 s just to enter.
    /// The master starts detached with closed stdio, or the read would never end waiting for its pipe.
    async fn ensure_master(&self, ip: &str, known: &Path, secs: u64) {
        let target = format!("root@{ip}");
        let mut check = self.base_args(known);
        check.extend(["-O".into(), "check".into(), target.clone()]);
        let refs: Vec<&str> = check.iter().map(String::as_str).collect();
        if super::run("ssh", &refs, 3).await.is_some_and(|r| r.0 == 0) {
            return;
        }
        let _ = std::fs::create_dir_all(&self.socket_dir);
        clear_dead_sockets(&self.socket_dir);
        let mut a = self.base_args(known);
        a.extend(["-o".into(), "ControlMaster=yes".into(), "-o".into(), "ControlPersist=600".into(), "-fN".into(), target]);
        let _ = tokio::task::spawn_blocking(move || {
            use std::os::unix::process::CommandExt;
            let Ok(mut child) = std::process::Command::new("ssh").args(&a).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).process_group(0).spawn() else { return };
            let t0 = Instant::now();
            while t0.elapsed() < Duration::from_secs(secs) {
                if child.try_wait().ok().flatten().is_some() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            let _ = child.kill();
        })
        .await;
    }

    async fn ssh_run(&self, ip: &str, known: &Path, secs: u64) -> Result<String, String> {
        self.ensure_master(ip, known, secs).await;
        let mut a = self.base_args(known);
        a.extend(["-o".into(), "ControlMaster=no".into(), format!("root@{ip}"), probe_script()]);
        let refs: Vec<&str> = a.iter().map(String::as_str).collect();
        match super::run("ssh", &refs, secs).await {
            Some((_, out)) if out.contains("MemTotal") => Ok(out),
            Some(_) => Err("ssh fallito".into()),
            None => Err(format!("non risponde entro {secs} s")),
        }
    }

    fn load(&self) -> Option<Value> {
        serde_json::from_str(&std::fs::read_to_string(&self.cache).ok()?).ok()
    }

    fn save(&self, v: &Value) {
        if let Some(d) = self.cache.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let tmp = self.cache.with_extension("json.tmp");
        if std::fs::write(&tmp, v.to_string()).is_ok() {
            let _ = std::fs::rename(&tmp, &self.cache);
        }
    }

    /// `{at, name, data, error, history:{cpu,mem,disk:[{t,v}]}}`; never an error: a failure comes back as a sentence.
    pub async fn get(&self) -> Value {
        let _one = self.state.lock().await;
        let cached = self.load();
        let now = now_ms();
        if let Some(c) = cached.as_ref().filter(|c| now.saturating_sub(c["at"].as_u64().unwrap_or(0)) < NODE_TTL_MS) {
            return c.clone();
        }
        let prev = cached.unwrap_or_else(|| json!({ "history": { "cpu": [], "mem": [], "disk": [] } }));
        let mut out = prev.clone();
        let Some((name, ip, known)) = permanent_node(&self.pool) else {
            out["at"] = json!(now);
            out["data"] = Value::Null;
            out["error"] = json!("nodo fisso non trovato nel pool di Topics");
            self.save(&out);
            return out;
        };
        match self.ssh_run(&ip, &known, 25).await {
            Ok(text) => {
                let data = parse_node_probe(&text);
                let t = now_ms();
                let mut history = serde_json::Map::new();
                for k in ["cpu", "mem", "disk"] {
                    let mut h: Vec<Value> = prev["history"][k].as_array().cloned().unwrap_or_default().into_iter().filter(|p| p["t"].as_u64().unwrap_or(0) + DAY_MS > t).collect();
                    if let Some(v) = data[k].as_i64() {
                        h.push(json!({ "t": t, "v": v }));
                    }
                    history.insert(k.into(), Value::Array(h));
                }
                out = json!({ "at": t, "name": name, "data": data, "error": null, "history": history });
            }
            // an old copy is not «now»: the history stays, the measures go empty
            Err(e) => {
                out["at"] = json!(now_ms());
                out["name"] = json!(name);
                out["data"] = Value::Null;
                out["error"] = json!(e);
            }
        }
        self.save(&out);
        out
    }
}

/// `cloud-server-state json` with a copy: 60 s with nothing on, 15 s with a server on (the state changes: a run ends, the guard
/// deletes). Whoever asks during a read waits for that one.
pub struct Reader {
    slot: Mutex<Option<(Instant, Option<Value>, Option<String>)>>,
}

impl Default for Reader {
    fn default() -> Self {
        Reader { slot: Mutex::new(None) }
    }
}

impl Reader {
    /// (data, error): on a failed read the previous data stays with the reason.
    pub async fn get(&self, bin: &Path) -> (Option<Value>, Option<String>) {
        let mut g = self.slot.lock().await;
        if let Some((at, data, err)) = &*g {
            let on = data.as_ref().and_then(|d| d["accesi"].as_array()).is_some_and(|a| !a.is_empty());
            if at.elapsed() < if on { TTL_ON } else { TTL_OFF } {
                return (data.clone(), err.clone());
            }
        }
        let prev = g.as_ref().and_then(|c| c.1.clone());
        let read = match bin.to_str() {
            Some(b) => super::run(b, &["json"], 30).await,
            None => None,
        };
        let (data, err) = match read.and_then(|(_, t)| serde_json::from_str::<Value>(t.trim()).ok()) {
            Some(v) => (Some(v), None),
            None => (prev, Some("cloud-server-state non risponde".to_string())),
        };
        *g = Some((Instant::now(), data.clone(), err.clone()));
        (data, err)
    }
}

/// The real ends from the log of offload-hetzner: «2026-11-09 13:49:47 cancellato offload-… id=175295240: …» → id → seconds.
pub fn cancelled(text: &str, now_ms: u64) -> HashMap<String, f64> {
    let re = Regex::new(r"(?m)^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) cancellato (?:\S+ )?id=(\d+)").unwrap();
    let mut out = HashMap::new();
    for m in re.captures_iter(text) {
        use chrono::TimeZone;
        let Ok(t) = chrono::NaiveDateTime::parse_from_str(&m[1], "%Y-%m-%d %H:%M:%S") else { continue };
        let Some(t) = chrono::Local.from_local_datetime(&t).earliest().map(|d| d.timestamp() as f64) else { continue };
        if t > now_ms as f64 / 1000.0 - 2.0 * 86400.0 {
            out.insert(m[2].to_string(), t);
        }
    }
    out
}

/// The tail of a file (the last `max` bytes), as text.
pub fn tail(file: &Path, max: u64) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = std::fs::File::open(file) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let n = len.min(max);
    let mut buf = vec![0u8; n as usize];
    if f.seek(SeekFrom::Start(len - n)).is_err() || f.read_exact(&mut buf).is_err() {
        return String::new();
    }
    String::from_utf8_lossy(&buf).into_owned()
}

/// The offload runs finished on the server in the last 7 days (`where: "hetzner"`).
pub fn runs(text: &str, now_ms: u64) -> Vec<Value> {
    text.lines().filter(|l| l.contains("\"hetzner\"")).filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|r| r["where"] == "hetzner" && r["at"].as_f64().is_some_and(|a| a > now_ms as f64 - 7.0 * 86_400_000.0)).collect()
}

fn is_runner(s: &Value) -> bool {
    s["nome"].as_str().is_some_and(|n| n.starts_with("gh-runner")) || s["labels"].as_object().is_some_and(|l| l.contains_key("gh-runner") || l["type"] == "github-runner")
}

fn is_topics_node(s: &Value) -> bool {
    s["nome"].as_str().is_some_and(|n| n.starts_with("topics-node")) || s["labels"].as_object().is_some_and(|l| l.contains_key("topics-node"))
}

fn role_of(s: &Value) -> &'static str {
    if is_runner(s) { " per la CI" } else if is_topics_node(s) { " come nodo di Topics" } else { "" }
}

fn since(s: f64, now_ms: f64) -> String {
    let m = js_round((now_ms / 1000.0 - s) / 60.0).max(0.0);
    if m < 1.0 { "meno di un minuto".into() } else if m < 90.0 { format!("{} min", m as i64) } else { format!("{} h", fixed_it(m / 60.0, 1)) }
}

fn dur(sec: f64) -> String {
    if sec < 60.0 { format!("{} s", js_round(sec).max(1.0) as i64) } else if sec < 5400.0 { format!("{} min", js_round(sec / 60.0) as i64) } else { format!("{} h", fixed_it(sec / 3600.0, 1)) }
}

/// The stretches the node's samples cover: a sample lasts until the next one, at most 3 minutes, else a minute.
pub fn node_spans(samples: &[Value], t1: f64) -> Vec<(f64, f64, &'static str)> {
    let mut list: Vec<(f64, f64)> = samples.iter().filter_map(|x| Some((x["t"].as_f64()?, x["v"].as_f64()?))).collect();
    list.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    (0..list.len())
        .map(|i| {
            let t = list[i].0 / 1000.0;
            let next = list.get(i + 1).map(|n| n.0 / 1000.0);
            (t, t1.min(match next { Some(n) if n - t <= NODE_GAP_S => n, _ => t + 60.0 }), if list[i].1 >= NODE_BUSY_PCT { "lavora" } else { "acceso" })
        })
        .collect()
}

/// The state minute by minute over 24 h: «lavora» beats «acceso»; with no fixed node the rest is «spento» (no server, no
/// cost), with it the rest is «not read» (no stretch), as in the PC's band.
pub fn timeline(h: &Value, runs: &[Value], jobs: &[Value], cancelled: &HashMap<String, f64>, now_ms: f64, node_samples: Option<&Vec<Value>>) -> Vec<Value> {
    let t1 = (now_ms / 1000.0).floor();
    let t0 = t1 - DAY_S;
    let accesi = h["accesi"].as_array().cloned().unwrap_or_default();
    let registro = h["registro"].as_array().cloned().unwrap_or_default();
    let id_of = |s: &Value| s["id"].as_str().map(str::to_string).or_else(|| s["id"].as_i64().map(|i| i.to_string())).unwrap_or_default();
    let live: std::collections::HashSet<String> = accesi.iter().map(id_of).collect();
    let state_of = |s: &Value| if is_runner(s) { "lavora" } else { "acceso" };
    let mut spans: Vec<(f64, f64, &str)> = Vec::new();
    for s in &registro {
        let Some(creato) = s["creato"].as_f64() else { continue };
        let id = id_of(s);
        // the hand-written rows (estimate of the tests) have no real times
        if id.starts_with("prove") {
            continue;
        }
        let end = if live.contains(&id) { t1 } else { s["fine"].as_f64().unwrap_or(creato).max(cancelled.get(&id).copied().unwrap_or(0.0)) };
        spans.push((creato, end, state_of(s)));
    }
    for s in &accesi {
        if !registro.iter().any(|r| id_of(r) == id_of(s)) {
            spans.push((s["creato"].as_f64().unwrap_or(0.0), t1, state_of(s)));
        }
    }
    for r in runs {
        let a = r["at"].as_f64().unwrap_or(0.0) / 1000.0;
        spans.push((a, a + r["seconds"].as_f64().unwrap_or(0.0), "lavora"));
    }
    for j in jobs {
        spans.push((j["at"].as_f64().unwrap_or(0.0) / 1000.0, t1, "lavora"));
    }
    if let Some(s) = node_samples {
        spans.extend(node_spans(s, t1));
    }
    let rank = |s: &str| match s { "spento" => 0, "acceso" => 1, _ => 2 };
    let mut out: Vec<(f64, f64, &str)> = Vec::new();
    let mut a = t0;
    while a < t1 {
        let b = t1.min(a + 60.0);
        let mut st: Option<&str> = if node_samples.is_some() { None } else { Some("spento") };
        for s in &spans {
            if s.0 < b && s.1 > a && st.is_none_or(|c| rank(s.2) > rank(c)) {
                st = Some(s.2);
            }
        }
        if let Some(st) = st {
            match out.last_mut() {
                Some(l) if l.2 == st && l.1 == a => l.1 = b,
                _ => out.push((a, b, st)),
            }
        }
        a += 60.0;
    }
    out.into_iter().map(|(a, b, s)| json!({ "t0": num(a), "t1": num(b), "state": s })).collect()
}

fn node_metrics(node: Option<&Value>) -> Vec<Value> {
    let d = node.map(|n| &n["data"]).filter(|d| d.is_object());
    let mut out = Vec::new();
    for (key, label) in [("cpu", "CPU"), ("mem", "Memoria"), ("disk", "Disco")] {
        let l = LIMITS.iter().find(|l| l.0 == key).unwrap();
        let hist = node.and_then(|n| n["history"][key].as_array().cloned()).unwrap_or_default();
        let pct = d.and_then(|d| d[key].as_f64());
        let peak = if hist.is_empty() { String::new() } else { format!(" · picco 24 h {}%", js_round(hist.iter().filter_map(|x| x["v"].as_f64()).fold(pct.unwrap_or(0.0), f64::max)) as i64) };
        let cores = d.and_then(|d| d["cores"].as_f64()).filter(|c| *c != 0.0);
        let note = match pct {
            None => format!("nessuna lettura adesso{peak}"),
            Some(p) if key == "cpu" && cores.is_some() => format!("{} di {} core{peak}", fixed_it(p / 100.0 * cores.unwrap_or(0.0), 1), cores.unwrap_or(0.0) as i64),
            Some(_) if key == "disk" && d.is_some_and(|d| d["diskFreeGB"].is_number()) => format!("{} liberi", gb(d.and_then(|d| d["diskFreeGB"].as_f64()).unwrap_or(0.0))),
            Some(_) => format!("adesso{peak}"),
        };
        let level = pct.map_or(0, |p| if p >= l.3 { 2 } else if p >= l.2 { 1 } else { 0 });
        out.push(json!({ "key": key, "name": label, "pct": pct.map(num), "level": level, "limit": num(l.2), "note": note, "history": hist, "window": 86400 }));
    }
    out
}

fn gb(g: f64) -> String {
    if g >= 100.0 { format!("{} GB", js_round(g) as i64) } else { format!("{} GB", fixed_it(g, 1)) }
}

const MONTHS: [&str; 12] = ["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"];

/// The cloud server card. `h` = the reading of cloud-server-state (None = not read), `node` = the fixed node's copy.
#[allow(clippy::too_many_arguments)]
pub fn machine(h: Option<&Value>, jobs: &[Value], runs: &[Value], cancelled: &HashMap<String, f64>, now_ms: u64, error: Option<&str>, node: Option<&Value>) -> Value {
    use chrono::{Datelike, TimeZone, Timelike};
    let (name, now) = ("Server Hetzner", now_ms as f64);
    let nm = node_metrics(node);
    let node_up = node.is_some_and(|n| n["data"].is_object());
    let data = node.map(|n| &n["data"]);
    let node_procs = if node_up { top_procs(&data.and_then(|d| d["procs"].as_array().cloned()).unwrap_or_default()) } else { vec![] };
    let procs_total = if node_up { data.map(|d| d["procsTotal"].clone()).unwrap_or(Value::Null) } else { Value::Null };
    let node_line = node.filter(|_| !node_up).map(|n| format!("Il nodo fisso non risponde: {}", n["error"].as_str().filter(|e| !e.is_empty()).unwrap_or("lettura non riuscita")));
    let node_level = nm.iter().filter(|m| m["key"] != "disk").filter_map(|m| m["level"].as_i64()).fold(0, i64::max);
    let Some(h) = h else {
        return json!({ "id": "hetzner", "name": name, "os": "Linux", "local": false, "on": node_up, "kind": "cloud", "state": if node_up { "acceso" } else { "non risponde" }, "level": node_level.max(1),
            "caption": format!("stato non letto{}", error.map(|e| format!(": {}", e.chars().take(80).collect::<String>())).unwrap_or_default()),
            "lines": node_line.into_iter().collect::<Vec<_>>(), "metrics": nm, "foot": null, "procs": node_procs, "procsTotal": procs_total, "offload": jobs.len(), "load": null,
            "spend": null, "servers": [], "actions": [] });
    };
    let accesi = h["accesi"].as_array().cloned().unwrap_or_default();
    let (spesa, tetto, avviso) = (h["spesa"].as_f64().unwrap_or(0.0), h["tetto"].as_f64().unwrap_or(0.0), h["avviso"].as_f64().unwrap_or(0.0));
    // h.stop is not the cap: cloud-server-state always says true since the CI stopped creating pay-per-use servers
    let over = spesa >= tetto;
    let level = if over { 2 } else if spesa >= avviso { 1 } else { 0 };
    let pct = (js_round(spesa / tetto * 100.0) as i64).min(100);
    let metrics = json!({ "key": "spend", "name": "Spesa", "pct": pct, "level": level, "limit": js_round(avviso / tetto * 100.0) as i64, "value": format!("{}/{} €", fixed_it(spesa, 2), js_round(tetto) as i64),
        "note": if over { "oltre il tetto: si torna su GitHub/PC".to_string() } else { format!("server a consumo questo mese, tetto {} €", js_round(tetto) as i64) }, "history": [] });
    let mut lines: Vec<String> = node_line.into_iter().collect();
    if over {
        lines.push("Oltre il tetto: si torna su GitHub/PC".into());
    }
    for j in jobs {
        lines.push(format!("{}, da {}", cap(&job_text(j)), since(j["at"].as_f64().unwrap_or(0.0) / 1000.0, now)));
    }
    for s in &accesi {
        lines.push(format!("{} acceso da {}{} · {} €/h", s["tipo"].as_str().unwrap_or(""), since(s["creato"].as_f64().unwrap_or(0.0), now), role_of(s), fixed_it(s["eurOra"].as_f64().unwrap_or(0.0), 2)));
    }
    let last = runs.iter().fold(None::<&Value>, |a, b| match a { Some(a) if a["at"].as_f64() >= b["at"].as_f64() => Some(a), _ => Some(b) });
    if let Some(l) = last {
        let d = chrono::Local.timestamp_millis_opt(l["at"].as_f64().unwrap_or(0.0) as i64).single();
        if let Some(d) = d {
            let today = chrono::Local.timestamp_millis_opt(now_ms as i64).single().is_some_and(|n| n.date_naive() == d.date_naive());
            let when = if today { "oggi".to_string() } else { format!("{} {}", d.day(), MONTHS[d.month0() as usize]) };
            lines.push(format!("Ultimo lavoro: {}, {when} alle {:02}:{:02}, {}{}", job_text(l), d.hour(), d.minute(), dur(l["seconds"].as_f64().unwrap_or(0.0)), if l["rc"] == 0 { "" } else { ", fallito" }));
        }
    }
    let runners = accesi.iter().filter(|s| is_runner(s)).count();
    // the fixed node is always on: it works when the CPU passes 15% (the same threshold the PC stays awake on)
    let node_busy = node_up && data.and_then(|d| d["cpu"].as_f64()).unwrap_or(0.0) >= NODE_BUSY_PCT;
    let state = if !jobs.is_empty() || runners > 0 || node_busy { "lavora".to_string() } else if !accesi.is_empty() { format!("{} acces{}", accesi.len(), if accesi.len() == 1 { "o" } else { "i" }) } else if node_up { "acceso".into() } else { "spento".into() };
    let caption = if node_up {
        let cores = data.and_then(|d| d["cores"].as_i64()).filter(|c| *c != 0).map(|c| c.to_string()).unwrap_or_else(|| "?".into());
        format!("{} · {cores} core · sempre acceso", node.and_then(|n| n["name"].as_str()).filter(|n| !n.is_empty()).unwrap_or("nodo fisso"))
    } else if !accesi.is_empty() {
        format!("si cancella dopo 20 min senza lavoro, al più {} h", h["maxOre"].as_i64().filter(|m| *m != 0).unwrap_or(3))
    } else {
        "si accende da solo con offload e la CI".into()
    };
    let mut actions = Vec::new();
    if accesi.iter().any(|s| s["labels"].as_object().is_some_and(|l| l.contains_key("offload") || l.contains_key("gh-runner") || l.contains_key("topics-node"))) {
        actions.push(json!({ "id": "spegni", "label": "Spegni tutti", "method": "POST", "url": "/api/hetzner/spegni",
            "confirm": format!("Cancellare {}? Un lavoro in corso si interrompe. Solo quelli di offload, della CI e i nodi di Topics.", if accesi.len() == 1 { "il server acceso".to_string() } else { format!("i {} server accesi", accesi.len()) }) }));
    }
    let samples = node.and_then(|n| n["history"].as_object()).map(|hh| hh.get("cpu").and_then(|c| c.as_array().cloned()).unwrap_or_default());
    let mut all_metrics = nm;
    all_metrics.push(metrics);
    json!({ "id": "hetzner", "name": name, "os": "Linux", "local": false, "on": node_up || !accesi.is_empty() || !jobs.is_empty(), "kind": "cloud", "state": state, "level": level.max(node_level), "caption": caption,
        "lines": lines, "metrics": all_metrics, "foot": null, "procs": node_procs, "procsTotal": procs_total, "offload": jobs.len(), "load": null,
        "timeline": { "window": 86400, "segments": timeline(h, runs, jobs, cancelled, now, samples.as_ref()) },
        "spend": { "eur": h["spesa"], "cap": h["tetto"], "warn": h["avviso"], "over": over, "month": h["mese"] },
        "servers": accesi.iter().map(|s| json!({ "id": s["id"], "name": s["nome"], "type": s["tipo"], "since": s["creato"], "eurHour": s["eurOra"], "ci": is_runner(s), "topicsNode": is_topics_node(s) })).collect::<Vec<_>>(),
        "actions": actions })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dead_socket_goes_live_one_stays() {
        let d = std::env::temp_dir().join(format!("pn-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let live = std::os::unix::net::UnixListener::bind(d.join("pn-live")).unwrap();
        drop(std::os::unix::net::UnixListener::bind(d.join("pn-dead")).unwrap());
        std::fs::write(d.join("other"), "x").unwrap();
        clear_dead_sockets(&d);
        assert!(d.join("pn-live").exists() && d.join("other").exists() && !d.join("pn-dead").exists());
        drop(live);
        let _ = std::fs::remove_dir_all(&d);
    }

    const PROBE: &str = "cpu  100 0 100 800 0 0 0 0 0 0\ncpu  200 0 200 1600 0 0 0 0 0 0\nT 11 50.5,22 10.0,\nN 4\nMemTotal:       8000000 kB\nMemAvailable:   2000000 kB\nD /dev/sda1 1000000 600000 400000 60% /\nP 11 524288 node args-of-node --x\nP 22 1024 MainThread /usr/bin/bun run app.ts\nP 1 99 systemd init\nP 11 524288 node dup\nA 120 2097152\n";

    #[test]
    fn parses_a_probe_round() {
        let d = parse_node_probe(PROBE);
        // idle share: (1600-800) / (2000-1000)... the second line is cumulative: dt = 2000 - 1000, idle +800
        assert_eq!((d["cpu"].clone(), d["mem"].clone(), d["disk"].clone(), d["cores"].clone()), (json!(20), json!(75), json!(60), json!(4)));
        assert_eq!(d["diskFreeGB"].as_f64().unwrap(), 400000.0 / 1_048_576.0);
        assert_eq!(d["procs"].as_array().unwrap().len(), 2, "pid 1 and the duplicate are out");
        assert_eq!(d["procs"][0], json!({ "name": "node", "cpu_pct": 50.5, "mem_mb": 512, "cmd": "args-of-node --x" }));
        assert_eq!(d["procs"][1]["name"], "bun", "the thread name gives way to the executable");
        assert_eq!(d["procsTotal"], json!({ "n": 120, "memMB": 2048 }));
        let none = parse_node_probe("N 2\n");
        assert_eq!((none["cpu"].clone(), none["mem"].clone(), none["procsTotal"].clone()), (Value::Null, Value::Null, Value::Null));
        assert!(probe_script().contains("top -bn2") && probe_script().ends_with("print \"A\", n+0, s+0}'"));
    }

    #[test]
    fn finds_the_fixed_node_in_the_pool() {
        let dir = std::env::temp_dir().join(format!("reads-pool-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("state.json"), r#"{"slots":{"a":{"ip":"192.0.2.1","name":"x"},"b":{"fixed":true,"ip":"192.0.2.9","name":"fisso","server_id":77}}}"#).unwrap();
        let (name, ip, known) = permanent_node(&dir).unwrap();
        assert_eq!((name.as_str(), ip.as_str()), ("fisso", "192.0.2.9"));
        assert!(known.ends_with("known/192.0.2.9-77"));
        assert!(permanent_node(&dir.join("nope")).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn card_with_a_runner_and_the_fixed_node() {
        let now = 1_000_000_000u64;
        let h = json!({ "spesa": 3.2, "tetto": 20.0, "avviso": 15.0, "mese": "2026-11", "accesi": [{ "id": 7, "nome": "gh-runner-1", "tipo": "cx22", "creato": now as f64 / 1000.0 - 3600.0, "eurOra": 0.01, "labels": { "gh-runner": "1" } }], "registro": [] });
        let node = json!({ "at": now, "name": "fisso", "data": parse_node_probe(PROBE), "error": null, "history": { "cpu": [{ "t": now - 60_000, "v": 20 }], "mem": [], "disk": [] } });
        let m = machine(Some(&h), &[], &[], &HashMap::new(), now, None, Some(&node));
        assert_eq!((m["os"].clone(), m["kind"].clone(), m["state"].clone(), m["level"].clone(), m["on"].clone()), (json!("Linux"), json!("cloud"), json!("lavora"), json!(0), json!(true)));
        assert_eq!(m["caption"], "fisso · 4 core · sempre acceso");
        assert_eq!(m["lines"], json!(["cx22 acceso da 60 min per la CI · 0,01 €/h"]));
        let keys: Vec<&str> = m["metrics"].as_array().unwrap().iter().map(|x| x["key"].as_str().unwrap()).collect();
        assert_eq!(keys, vec!["cpu", "mem", "disk", "spend"]);
        assert_eq!(m["metrics"][0]["note"], "0,8 di 4 core · picco 24 h 20%");
        assert_eq!(m["metrics"][3]["value"], "3,20/20 €");
        assert_eq!(m["spend"], json!({ "eur": 3.2, "cap": 20.0, "warn": 15.0, "over": false, "month": "2026-11" }));
        assert_eq!(m["servers"][0], json!({ "id": 7, "name": "gh-runner-1", "type": "cx22", "since": now as f64 / 1000.0 - 3600.0, "eurHour": 0.01, "ci": true, "topicsNode": false }));
        assert_eq!(m["actions"][0]["confirm"].as_str().unwrap().starts_with("Cancellare il server acceso?"), true);
        assert_eq!(m["timeline"]["window"], 86400);
        // a read that failed: the card says so and keeps the node
        let m = machine(None, &[], &[], &HashMap::new(), now, Some("cloud-server-state non risponde"), None);
        assert_eq!((m["state"].clone(), m["level"].clone(), m["caption"].clone(), m["spend"].clone()), (json!("non risponde"), json!(1), json!("stato non letto: cloud-server-state non risponde"), Value::Null));
    }

    #[test]
    fn timeline_with_and_without_the_fixed_node() {
        let now = 1_000_000_000_000f64;
        let t1 = (now / 1000.0).floor();
        let h = json!({ "accesi": [], "registro": [{ "id": 5, "nome": "offload-x", "creato": t1 - 600.0, "fine": t1 - 300.0 }, { "id": "prove-1", "nome": "x", "creato": t1 - 100.0, "fine": t1 }] });
        // no fixed node: everything outside the stretches is «spento»
        let tl = timeline(&h, &[], &[], &HashMap::new(), now, None);
        assert_eq!(tl.first().unwrap()["state"], "spento");
        assert!(tl.iter().any(|s| s["state"] == "acceso" && s["t1"].as_f64().unwrap() - s["t0"].as_f64().unwrap() == 300.0));
        // a cancellation older than the registry's end extends the stretch
        let mut c = HashMap::new();
        c.insert("5".to_string(), t1 - 120.0);
        let tl = timeline(&h, &[], &[], &c, now, None);
        assert!(tl.iter().any(|s| s["state"] == "acceso" && s["t1"].as_f64().unwrap() - s["t0"].as_f64().unwrap() == 480.0));
        // with the node: unread minutes make no stretch; a busy sample is «lavora»
        let samples = vec![json!({ "t": (t1 - 600.0) * 1000.0, "v": 40 })];
        let tl = timeline(&json!({ "accesi": [], "registro": [] }), &[], &[], &HashMap::new(), now, Some(&samples));
        assert_eq!(tl, vec![json!({ "t0": (t1 - 600.0) as i64, "t1": (t1 - 540.0) as i64, "state": "lavora" })]);
    }

    #[test]
    fn logs_and_runs() {
        let now = 1_700_000_000_000u64;
        let local = chrono::Local::now();
        let fresh = local.format("%Y-%m-%d %H:%M:%S").to_string();
        let log = format!("2020-01-01 00:00:00 cancellato offload-1 id=1: x\n{fresh} cancellato offload-2 id=42: y\n{fresh} avviato id=43\n");
        let c = cancelled(&log, chrono::Utc::now().timestamp_millis() as u64);
        assert_eq!(c.len(), 1);
        assert!(c.contains_key("42"));
        let r = runs("{\"where\":\"pc\",\"at\":1}\n{\"where\":\"hetzner\",\"at\":1699999999000,\"seconds\":5}\nbroken \"hetzner\"\n", now);
        assert_eq!(r.len(), 1);
        assert_eq!(since(0.0, 90.0 * 60_000.0), "1,5 h");
        assert_eq!(dur(30.0), "30 s");
        assert_eq!(dur(120.0), "2 min");
    }
}
