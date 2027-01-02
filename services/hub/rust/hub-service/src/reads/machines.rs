//! The machines card list (`/api/machines`): this Mac and the home PC as one uniform object each (the cloud server is in
//! `hetzner`). Same texts, levels and thresholds as `machines.mjs`; the tray draws the same card for every machine.
use super::macstate::{LIMITS, View, al_pct};
use super::{cap, fixed_it, js_round, num};
use regex::Regex;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::OnceLock;

const DAY: f64 = 86400.0;
/// pc-state reads once a minute: two readings further apart than this are not joined into one stretch.
const STATE_GAP: f64 = 180.0;
const STATES: [&str; 4] = ["dorme", "chiuso", "acceso", "lavora"];
pub const PROCS_MAX: usize = 30;

fn re(cell: &'static OnceLock<Regex>, p: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(p).expect("regex"))
}

fn gb(g: f64) -> String {
    if g >= 100.0 { format!("{} GB", js_round(g) as i64) } else { format!("{} GB", fixed_it(g, 1)) }
}

/// The heaviest processes, the same for every machine: {name, cpu_pct (100 = one core, null = not measured), mem_mb, cmd?},
/// at most 30, CPU first then memory.
pub fn top_procs(list: &[Value]) -> Vec<Value> {
    let mut v: Vec<(Option<f64>, i64, Value)> = list
        .iter()
        .filter(|p| p["name"].as_str().is_some_and(|n| !n.is_empty()))
        .map(|p| {
            let cpu = p["cpu_pct"].as_f64().map(|c| js_round(c * 10.0) / 10.0);
            let mem = js_round(p["mem_mb"].as_f64().unwrap_or(0.0)) as i64;
            let mut o = json!({ "name": p["name"], "cpu_pct": cpu.map(num), "mem_mb": mem });
            if let Some(c) = p["cmd"].as_str().filter(|c| !c.is_empty()) {
                o["cmd"] = json!(c);
            }
            (cpu, mem, o)
        })
        .collect();
    v.sort_by(|a, b| b.0.unwrap_or(-1.0).partial_cmp(&a.0.unwrap_or(-1.0)).unwrap_or(std::cmp::Ordering::Equal).then(b.1.cmp(&a.1)));
    v.into_iter().take(PROCS_MAX).map(|x| x.2).collect()
}

/// The Mac's processes from the census of `/api/mac/procs` (already in memory order). The list here leaves the CPU out.
pub fn mac_procs(census: Option<&Value>) -> Vec<Value> {
    let units = census.and_then(|c| c["units"].as_array()).cloned().unwrap_or_default();
    top_procs(&units.iter().take(PROCS_MAX).map(|u| json!({ "name": u["name"], "cpu_pct": null, "mem_mb": u["memMB"] })).collect::<Vec<_>>())
}

/// The total of all the processes from the same census: how many and how much memory (footprint). Null without one.
pub fn mac_procs_total(census: Option<&Value>) -> Value {
    let units = census.and_then(|c| c["units"].as_array()).cloned().unwrap_or_default();
    let with_n: Vec<&Value> = units.iter().filter(|u| u["n"].as_f64().is_some()).collect();
    if with_n.is_empty() {
        return Value::Null;
    }
    json!({ "n": num(with_n.iter().map(|u| u["n"].as_f64().unwrap_or(0.0)).sum()), "memMB": num(js_round(units.iter().map(|u| u["memMB"].as_f64().unwrap_or(0.0)).sum())) })
}

/// This Mac, from its measures.
pub fn mac_machine(s: &View, name: &str, procs: &[Value], procs_total: Value) -> Value {
    let e = &s.effort;
    let hist = |key: &str| s.history.get(key).and_then(|h| h.as_array()).cloned().unwrap_or_default();
    let mut metrics: Vec<Value> = Vec::new();
    for p in e.parts.iter().filter(|p| p.pct.is_some()) {
        let pct = p.pct.unwrap_or(0) as f64;
        let h = hist(p.key);
        let peak = h.iter().filter_map(|x| x["v"].as_f64()).fold(pct, f64::max);
        let mut note = format!("picco {}%", js_round(peak) as i64);
        match p.key {
            "cpu" => note = if p.load.unwrap_or(0.0) >= 1.0 { "lavori in coda".into() } else { format!("{} di {} core", fixed_it(pct / 100.0 * s.cores as f64, 1), s.cores) },
            // the used RAM is always nearly full on macOS and says nothing: the pressure does
            "mem" => note = "pressione del sistema".into(),
            "gpu" => note = format!("picco 24 h {}%", js_round(peak) as i64),
            "disk" => {
                if let Some((free, _)) = s.disk {
                    note = format!("{} liberi", gb(free));
                }
            }
            _ => {}
        }
        let limit = LIMITS.iter().find(|l| l.0 == p.key).map(|l| num(l.2)).unwrap_or(Value::Null);
        metrics.push(json!({ "key": p.key, "name": if p.key == "mem" { "Memoria".to_string() } else { cap(p.name) }, "pct": p.pct, "level": p.level, "limit": limit, "note": note, "history": h }));
    }
    // the swap as a measure of its own, right after memory: red when almost full and the Mac reads back from disk
    if let (Some(total), used) = (s.swap_total_gb.filter(|t| *t > 0.0), s.swap_used_gb.unwrap_or(0.0)) {
        let pct = js_round(used / total * 100.0) as i64;
        let level = if pct > 80 { 2 } else if pct >= 65 { 1 } else { 0 };
        let i = metrics.iter().position(|m| m["key"] == "mem");
        let total_s = if total.fract() == 0.0 { format!("{}", total as i64) } else { fixed_it(total, 1) };
        let m = json!({ "key": "swap", "name": "Swap", "pct": pct, "level": level, "limit": 80, "value": format!("{}/{} GB", fixed_it(used, 1), total_s),
            "note": if s.swap_sustained { "il Mac rilegge dal disco: tutto rallenta" } else { "memoria scaricata su disco" }, "history": [] });
        metrics.insert(i.map_or(metrics.len(), |i| i + 1), m);
    }
    let mut lines: Vec<String> = Vec::new();
    // only the reason: who weighs most is already in the main menu and in the process list
    if e.level > 0 && !e.why.is_empty() {
        lines.push(cap(&e.why));
    }
    if !s.paused.is_empty() {
        lines.push(format!("In pausa finché respira: {}", s.paused.join(", ")));
    }
    let mut foot = Value::Null;
    if let Some(m) = &s.mem {
        let g = |k: &str| gb(m[k].as_f64().unwrap_or(0.0));
        let second = [e.part("mem").and_then(|p| p.pct).map(|p| format!("pressione {p}%")), e.part("gpu").and_then(|p| p.pct).map(|p| format!("GPU {p}% adesso"))].into_iter().flatten().collect::<Vec<_>>().join(" · ");
        let base = format!("RAM: app {} · wired {} · compressa {} · cache {} · libera {}", g("appGB"), g("wiredGB"), g("compressedGB"), g("cachedGB"), g("freeGB"));
        foot = json!(if second.is_empty() { base } else { format!("{base}\n{second}") });
    }
    // red also when memory is: swap over 80% or pressure in warning
    let swap_m = metrics.iter().find(|m| m["key"] == "swap").cloned();
    let mem_m = metrics.iter().find(|m| m["key"] == "mem").cloned();
    let swap_red = swap_m.as_ref().is_some_and(|m| m["level"] == 2);
    let mem_level = (if swap_red { 2 } else { 0 }).max(if mem_m.as_ref().and_then(|m| m["level"].as_i64()).unwrap_or(0) >= 1 { 2 } else { 0 });
    let (mut state, mut level) = (e.label.to_string(), e.level);
    if mem_level > level {
        level = mem_level;
        state = if swap_red { format!("swap {}", al_pct(swap_m.as_ref().and_then(|m| m["pct"].as_f64()).unwrap_or(0.0))) } else { "memoria sotto pressione".to_string() };
    }
    json!({ "id": "local", "name": name, "os": "macOS", "local": true, "on": true, "state": state, "level": level, "caption": format!("{} core · ultime 24 h", s.cores), "lines": lines,
        "metrics": metrics, "foot": foot, "procs": top_procs(procs), "procsTotal": procs_total, "offload": 0, "load": e.load_pct })
}

// ---- the PC: the free text of pc-state in words ----

const APPS: [(&str, &str); 14] = [
    ("node", "Node"), ("python", "Python"), ("python3", "Python"), ("chrome", "Chrome"), ("msedge", "Edge"), ("code", "VS Code"), ("ollama", "Ollama"),
    ("pwsh", "PowerShell"), ("powershell", "PowerShell"), ("sshd", "il collegamento dal Mac"), ("llama-server", "un modello locale"), ("obs64", "OBS"), ("blender", "Blender"),
    ("unrealeditor", "Unreal Engine"),
];

pub fn app_name(n: &str) -> String {
    let b = n.rsplit(['\\', '/']).next().unwrap_or(n);
    let b = if b.len() > 4 && b[b.len() - 4..].eq_ignore_ascii_case(".exe") { &b[..b.len() - 4] } else { b };
    APPS.iter().find(|(k, _)| *k == b.to_lowercase()).map(|(_, v)| v.to_string()).unwrap_or_else(|| b.to_string())
}

pub fn pc_why(why: &str) -> Vec<String> {
    static ORF: OnceLock<Regex> = OnceLock::new();
    static SSH: OnceLock<Regex> = OnceLock::new();
    static PROC: OnceLock<Regex> = OnceLock::new();
    static GPU: OnceLock<Regex> = OnceLock::new();
    static POWER: OnceLock<Regex> = OnceLock::new();
    static SLEEP: OnceLock<Regex> = OnceLock::new();
    static IDLE: OnceLock<Regex> = OnceLock::new();
    static START: OnceLock<Regex> = OnceLock::new();
    static SPLIT1: OnceLock<Regex> = OnceLock::new();
    static SPLIT2: OnceLock<Regex> = OnceLock::new();
    static TAG: OnceLock<Regex> = OnceLock::new();
    static PAREN: OnceLock<Regex> = OnceLock::new();
    let mut out = Vec::new();
    if let Some(m) = re(&ORF, r"ultimo orfano chiuso alle (\d\d:\d\d): (\S+)").captures(why) {
        out.push(format!("Chiuso {} rimasto appeso, alle {}", app_name(&m[2]), &m[1]));
    }
    // the measures at the tail (« | misure: …») are in the bars, not reasons
    let head = re(&SPLIT1, r"\s*\|\s*misure:").split(why).next().unwrap_or("");
    for part in re(&SPLIT2, r";\s*").split(head) {
        if let Some(m) = re(&SSH, r"^ssh attivo \((\d+) session").captures(part) {
            out.push(if &m[1] == "1" { "Collegato dal Mac".to_string() } else { format!("Collegato dal Mac ({} connessioni)", &m[1]) });
        } else if part.starts_with("stream porta") {
            out.push("Sta trasmettendo lo schermo".into());
        } else if let Some(m) = re(&PROC, r"^processo\s+(\S+)\s+a\s+([\d.,]+)\s+core").captures(part) {
            out.push(format!("Il programma più pesante è {}, {} core", app_name(&m[1]), m[2].replacen('.', ",", 1)));
        } else if let Some(m) = re(&GPU, r"^gpu\s+\d+%\s+da\s+(\S+)").captures(part) {
            out.push(format!("La GPU la usa {}", app_name(&m[1])));
        } else if let Some(m) = re(&POWER, r"^richiesta di alimentazione:\s*(.*)").captures(part) {
            let raw = re(&PAREN, r"\s*\(.*$").replace(&m[1], "").trim().to_string();
            let bare = re(&TAG, r"^\[\w+\]\s*").replace(&raw, "").to_string();
            let who = if raw.to_uppercase().starts_with("[DRIVER]") { format!("Il driver {bare}") } else { app_name(&bare) };
            out.push(format!("{} lo tiene sveglio", cap(if who.is_empty() { "Un programma" } else { &who })));
        } else if let Some(m) = re(&SLEEP, r"^sospensione \(inattivo da (\d+) min").captures(part) {
            out.push(format!("Si sta addormentando: senza lavoro da {} minuti", &m[1]));
        } else if let Some(m) = re(&IDLE, r"^inattivo da (\d+) min \(soglia (\d+)").captures(part) {
            let (a, b): (i64, i64) = (m[1].parse().unwrap_or(0), m[2].parse().unwrap_or(0));
            out.push(format!("Senza lavoro da {a} minuti: dorme fra {}", (b - a).max(1)));
        } else if let Some(m) = re(&START, r"^inattivo: inizio conteggio \(soglia (\d+)").captures(part) {
            out.push(format!("Senza lavoro da poco: dorme dopo {} minuti", &m[1]));
        }
    }
    out
}

/// The measures «now» from the line of wf-autosleep: cpu, gpu, mem, disk in percent and the free GB of the disk.
pub fn pc_measures(why: &str) -> serde_json::Map<String, Value> {
    static CUT: OnceLock<Regex> = OnceLock::new();
    static FREE: OnceLock<Regex> = OnceLock::new();
    let s = re(&CUT, r";\s*processi:").split(why).next().unwrap_or("");
    let src = s.find("misure:").map_or(s, |i| &s[i..]);
    let mut out = serde_json::Map::new();
    for (key, word) in [("cpu", "cpu"), ("gpu", "gpu"), ("mem", "mem"), ("disk", "disco")] {
        if let Some(m) = Regex::new(&format!(r"(?i)\b{word}\s+(\d+)%")).ok().and_then(|r| r.captures(src)) {
            out.insert(key.into(), json!(m[1].parse::<i64>().unwrap_or(0)));
        }
    }
    if let Some(m) = re(&FREE, r"(?i)\(([\d.,]+)\s*GB liberi\)").captures(src) {
        if let Ok(f) = m[1].replacen(',', ".", 1).parse::<f64>() {
            out.insert("diskFreeGB".into(), num(f));
        }
    }
    out
}

/// The heaviest processes in the tail of the line («; processi: node 210% 512MB / Code 3% 800MB»).
pub fn pc_procs(why: &str) -> Vec<Value> {
    static TAIL: OnceLock<Regex> = OnceLock::new();
    static ITEM: OnceLock<Regex> = OnceLock::new();
    static SEP: OnceLock<Regex> = OnceLock::new();
    static OLD: OnceLock<Regex> = OnceLock::new();
    match re(&TAIL, r"processi:\s*(.*)$").captures(why) {
        None => {
            // before 16/11 the line carried only the heaviest one: better than an empty table
            let list: Vec<Value> = Regex::new(r"(?i)processo\s+(\S+)\s+a\s+([\d.,]+)\s+core").unwrap().captures_iter(why)
                .map(|x| json!({ "name": &x[1], "cpu_pct": x[2].replacen(',', ".", 1).parse::<f64>().unwrap_or(0.0) * 100.0, "mem_mb": 0 })).collect();
            let _ = &OLD;
            top_procs(&list)
        }
        Some(m) => {
            let list: Vec<Value> = re(&SEP, r"\s+/\s+").split(&m[1])
                .filter_map(|it| re(&ITEM, r"^(.+?)\s+(\d+)%\s+(\d+)\s*MB$").captures(it.trim()).map(|x| json!({ "name": &x[1], "cpu_pct": x[2].parse::<f64>().unwrap_or(0.0), "mem_mb": x[3].parse::<f64>().unwrap_or(0.0) })))
                .collect();
            top_procs(&list)
        }
    }
}

/// The work in words, never the command: what was given to offload (`what`), else what the command looks like.
pub fn job_text(j: &Value) -> String {
    if let Some(w) = j["what"].as_str().filter(|w| !w.is_empty()) {
        return w.to_string();
    }
    let c = j["cmd"].as_str().unwrap_or("").trim().to_string();
    let d = j["dir"].as_str().unwrap_or("");
    let has = |p: &str| Regex::new(p).map(|r| r.is_match(&c)).unwrap_or(false);
    let what = if has(r"(?i)playwright|e2e") { Some("i test nel browser") }
        else if has(r"(?i)\btest\b|vitest|jest|pytest") { Some("i test") }
        else if has(r"(?i)\bbuild\b|tsc\b|cargo build|make\b") { Some("la build") }
        else if has(r"(?i)\b(npm|pnpm|yarn|bun) (i|install|ci)\b") { Some("l'installazione delle dipendenze") }
        else if has(r"(?i)\blint\b|eslint|biome") { Some("il controllo del codice") }
        else { None };
    match what {
        Some(w) => format!("{w}{}", if d.is_empty() { String::new() } else { format!(" di {d}") }),
        None => format!("un lavoro{}", if d.is_empty() { String::new() } else { format!(" in {d}") }),
    }
}

/// The jobs `offload` runs on the PC right now: one file per run in `<running dir>`, written before the command and removed
/// after. A file whose pid is dead (kill -9) does not count.
pub fn offload_jobs(dir: &Path) -> Vec<Value> {
    let mut jobs: Vec<Value> = std::fs::read_dir(dir).map(|rd| rd.filter_map(|e| e.ok()).map(|e| e.path()).collect::<Vec<_>>()).unwrap_or_default()
        .into_iter()
        .filter(|p| p.extension().is_some_and(|e| e == "json"))
        .filter_map(|p| serde_json::from_str::<Value>(&std::fs::read_to_string(p).ok()?).ok())
        .filter(|j| j["pid"].as_f64().is_some_and(|p| pid_alive(p as i32)))
        .collect();
    jobs.sort_by(|a, b| a["at"].as_f64().unwrap_or(0.0).partial_cmp(&b["at"].as_f64().unwrap_or(0.0)).unwrap_or(std::cmp::Ordering::Equal));
    jobs
}

fn pid_alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc::kill(pid, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) }
}

// ---- the 24 h history of the PC (written by the scheduled round of the channels service; here only read) ----

pub struct PcRows(pub Vec<Value>);

impl PcRows {
    pub fn load(file: &Path, now_ms: u64) -> PcRows {
        let t0 = now_ms as f64 / 1000.0 - DAY;
        let rows = std::fs::read_to_string(file).unwrap_or_default().lines().filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .filter(|r| r["t"].as_f64().is_some_and(|t| t >= t0) && (r["s"].as_str().is_some_and(|s| STATES.contains(&s)) || ["cpu", "gpu", "mem", "disk"].iter().any(|k| r[*k].as_f64().is_some())))
            .collect();
        PcRows(rows)
    }

    /// One series per measure, at most 120 points over 24 h, grouped by time: a slice with no reading makes no point,
    /// so the gap reaches the chart whole. In each slice the peak.
    pub fn series(&self, now_ms: u64) -> Value {
        let t1 = (now_ms as f64 / 1000.0).floor();
        let t0 = t1 - DAY;
        let step = DAY / 120.0;
        let mut out = serde_json::Map::new();
        for key in ["cpu", "gpu", "mem", "disk"] {
            let mut buckets: std::collections::BTreeMap<i64, (f64, f64)> = Default::default();
            for r in &self.0 {
                let (Some(t), Some(v)) = (r["t"].as_f64(), r[key].as_f64()) else { continue };
                if !(t >= t0 && t <= t1 + 5.0) {
                    continue;
                }
                let b = ((t - t0) / step).floor() as i64;
                buckets.entry(b).and_modify(|c| *c = (c.0.max(t), c.1.max(v))).or_insert((t, v));
            }
            out.insert(key.into(), Value::Array(buckets.values().map(|(t, v)| json!({ "t": num(*t), "v": num(*v) })).collect()));
        }
        Value::Object(out)
    }

    /// The state minute by minute as stretches [{t0, t1, state}] over the last 24 h.
    pub fn timeline(&self, now_ms: u64) -> Vec<Value> {
        let t1 = (now_ms as f64 / 1000.0).floor();
        let t0 = t1 - DAY;
        let mut list: Vec<(f64, String)> = self.0.iter().filter_map(|r| Some((r["t"].as_f64()?, r["s"].as_str().filter(|s| STATES.contains(s))?.to_string())))
            .filter(|(t, _)| *t >= t0 - STATE_GAP && *t <= t1 + 5.0).collect();
        list.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        let mut out: Vec<(f64, f64, String)> = Vec::new();
        for (i, (t, s)) in list.iter().enumerate() {
            let next = list.get(i + 1);
            let a = t0.max(*t);
            let b = t1.min(match next { Some(n) if n.0 - t <= STATE_GAP => n.0, _ => t + 60.0 });
            if b <= a {
                continue;
            }
            match out.last_mut() {
                Some(l) if l.2 == *s && l.1 >= a => l.1 = b,
                _ => out.push((a, b, s.clone())),
            }
        }
        out.into_iter().map(|(a, b, s)| json!({ "t0": num(a), "t1": num(b), "state": s })).collect()
    }
}

/// The PC, from pc-state: `{pc: dorme|acceso|lavora|…, perche, mac, soglia, avviso}`.
pub fn pc_machine(p: &Value, name: &str, jobs: &[Value], now_ms: u64, history: &Value, timeline: &[Value]) -> Option<Value> {
    let state_word = p["pc"].as_str().filter(|s| !s.is_empty())?;
    let why = p["perche"].as_str().unwrap_or("");
    let measured = pc_measures(why);
    let mut metrics = Vec::new();
    for (key, label) in [("cpu", "CPU"), ("mem", "Memoria"), ("gpu", "GPU"), ("disk", "Disco")] {
        let l = LIMITS.iter().find(|l| l.0 == key).unwrap();
        let hist = history.get(key).and_then(|h| h.as_array()).cloned().unwrap_or_default();
        let pct = measured.get(key).and_then(|v| v.as_f64());
        if pct.is_none() && hist.is_empty() {
            continue;
        }
        let peak = if hist.is_empty() { String::new() } else { format!(" · picco 24 h {}%", js_round(hist.iter().filter_map(|h| h["v"].as_f64()).fold(pct.unwrap_or(0.0), f64::max)) as i64) };
        let note = match pct {
            None => format!("nessuna lettura adesso{peak}"),
            Some(_) if key == "disk" && measured.contains_key("diskFreeGB") => format!("{} liberi", gb(measured["diskFreeGB"].as_f64().unwrap_or(0.0))),
            Some(_) => format!("adesso{peak}"),
        };
        let level = pct.map_or(0, |p| if p >= l.3 { 2 } else if p >= l.2 { 1 } else { 0 });
        metrics.push(json!({ "key": key, "name": label, "pct": pct.map(num), "level": level, "limit": num(l.2), "note": note, "history": hist, "window": 86400 }));
    }
    // a sleeping PC has no processes now
    let procs = if ["dorme", "chiuso", "sconosciuto"].contains(&state_word) { vec![] } else { pc_procs(why) };
    let mut lines: Vec<String> = Vec::new();
    for j in jobs {
        let mins = js_round((now_ms as f64 - j["at"].as_f64().unwrap_or(0.0)) / 60000.0).max(0.0) as i64;
        let who = match (j["title"].as_str().filter(|t| !t.is_empty()), j["who"].as_str().filter(|w| !w.is_empty())) {
            (Some(t), _) => format!("«{t}»"),
            (None, Some(w)) if w != "terminale" => w.to_string(),
            _ => "un terminale".to_string(),
        };
        let since = if mins < 1 { "meno di un minuto".to_string() } else if mins == 1 { "1 minuto".to_string() } else { format!("{mins} minuti") };
        lines.push(format!("{} per {who}, da {since}", cap(&job_text(j))));
    }
    if state_word != "dorme" && state_word != "chiuso" {
        lines.extend(pc_why(why));
    }
    let avviso = p["avviso"].as_bool().unwrap_or(false);
    if avviso {
        lines.push(format!("Il Mac è carico ({} per core, soglia {}) e il PC dorme: test e build pesanti lo svegliano da soli", fixed_it(p["mac"].as_f64().unwrap_or(0.0), 1), fixed_it(p["soglia"].as_f64().unwrap_or(0.0), 1)));
    }
    // a full disk has its red band but does not mean the PC struggles
    let level = if avviso { 1 } else { metrics.iter().filter(|m| m["key"] != "disk").filter_map(|m| m["level"].as_i64()).fold(0, i64::max) };
    let caption = match state_word {
        "dorme" => "si sveglia da sola con offload",
        "chiuso" => "il firewall di Windows blocca ssh: serve un comando sul PC",
        "sconosciuto" => "stato non letto",
        _ => "dorme dopo 20 min senza lavoro",
    };
    let words = [("dorme", "dorme"), ("chiuso", "acceso, ssh chiuso"), ("acceso", "acceso"), ("lavora", "lavora"), ("sconosciuto", "non risponde")];
    let state = if !jobs.is_empty() { "lavora".to_string() } else { words.iter().find(|w| w.0 == state_word).map(|w| w.1.to_string()).unwrap_or_else(|| state_word.to_string()) };
    let mut out = json!({ "id": "pc", "name": name, "os": "Windows", "local": false, "on": !jobs.is_empty() || !["dorme", "sconosciuto"].contains(&state_word), "state": state, "level": level,
        "caption": caption, "lines": lines, "metrics": metrics, "foot": null, "procs": procs, "procsTotal": null, "offload": jobs.len(), "load": null });
    if !timeline.is_empty() {
        out["timeline"] = json!({ "window": 86400, "segments": timeline });
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reads::macstate::{Extras, effort};

    fn view(cpu: f64, load: f64, swap: Option<(f64, f64)>, sustained: bool) -> View {
        View { cores: 12, effort: effort(Some(load), sustained, &Extras { cpu_pct: Some(cpu), mem_pressure_pct: Some(40.0), gpu_pct: Some(10.0), disk_used_pct: Some(92.0), ..Default::default() }),
            history: json!({ "cpu": [{ "t": 1, "v": 92 }] }), swap_used_gb: swap.map(|s| s.0), swap_total_gb: swap.map(|s| s.1), swap_sustained: sustained, mem: Some(json!({ "appGB": 6.8, "wiredGB": 10.09, "compressedGB": 10.5, "cachedGB": 3.6, "freeGB": 0.92 })),
            disk: Some((78.68, 994.6)), paused: vec![] }
    }

    #[test]
    fn mac_card_with_queue_swap_and_foot() {
        let m = mac_machine(&view(55.0, 2.4, Some((8.8, 10.0)), true), "Il Mio Mac", &[], Value::Null);
        assert_eq!((m["id"].clone(), m["name"].clone(), m["os"].clone(), m["state"].clone(), m["level"].clone(), m["load"].clone()), (json!("local"), json!("Il Mio Mac"), json!("macOS"), json!("sotto sforzo"), json!(2), json!(100)));
        assert_eq!(m["caption"], "12 core · ultime 24 h");
        assert_eq!(m["lines"], json!(["CPU intasata: troppi lavori aspettano il loro turno"]));
        let keys: Vec<&str> = m["metrics"].as_array().unwrap().iter().map(|x| x["key"].as_str().unwrap()).collect();
        assert_eq!(keys, vec!["cpu", "mem", "swap", "gpu", "disk"], "swap right after memory");
        let by = |k: &str| m["metrics"].as_array().unwrap().iter().find(|x| x["key"] == k).unwrap().clone();
        assert_eq!(by("cpu")["note"], "lavori in coda");
        assert_eq!(by("cpu")["history"], json!([{ "t": 1, "v": 92 }]));
        assert_eq!((by("mem")["name"].clone(), by("mem")["note"].clone()), (json!("Memoria"), json!("pressione del sistema")));
        assert_eq!((by("swap")["value"].clone(), by("swap")["level"].clone(), by("swap")["note"].clone()), (json!("8,8/10 GB"), json!(2), json!("il Mac rilegge dal disco: tutto rallenta")));
        assert_eq!((by("disk")["note"].clone(), by("gpu")["note"].clone()), (json!("78,7 GB liberi"), json!("picco 24 h 10%")));
        assert_eq!(m["foot"], "RAM: app 6,8 GB · wired 10,1 GB · compressa 10,5 GB · cache 3,6 GB · libera 0,9 GB\npressione 40% · GPU 10% adesso");
        assert_eq!((m["offload"].clone(), m["on"].clone(), m["procsTotal"].clone()), (json!(0), json!(true), Value::Null));
    }

    #[test]
    fn mac_state_follows_the_swap_when_the_load_is_calm() {
        let mut v = view(20.0, 0.2, Some((9.4, 10.0)), false);
        v.paused = vec!["job (test)".into()];
        let m = mac_machine(&v, "Mac", &[], Value::Null);
        assert_eq!((m["state"].clone(), m["level"].clone()), (json!("swap al 94%"), json!(2)));
        assert_eq!(m["lines"], json!(["Disco al 92%", "In pausa finché respira: job (test)"]));
        let calm = mac_machine(&view(20.0, 0.2, None, false), "Mac", &[], Value::Null);
        assert_eq!((calm["state"].clone(), calm["level"].clone()), (json!("impegnato"), json!(1)));
        assert!(calm["metrics"].as_array().unwrap().iter().all(|x| x["key"] != "swap"));
    }

    #[test]
    fn procs_sort_cut_and_totals() {
        let list: Vec<Value> = (0..40).map(|i| json!({ "name": format!("p{i}"), "cpu_pct": null, "mem_mb": i })).collect();
        let t = top_procs(&list);
        assert_eq!(t.len(), 30);
        assert_eq!(t[0]["name"], "p39");
        let t = top_procs(&[json!({ "name": "a", "cpu_pct": 5.04, "mem_mb": 1.4 }), json!({ "name": "b", "cpu_pct": null, "mem_mb": 900 }), json!({ "name": "", "mem_mb": 1 }), json!({ "name": "c", "cpu_pct": 5.04, "mem_mb": 30, "cmd": "x" })]);
        assert_eq!(t.iter().map(|x| x["name"].as_str().unwrap()).collect::<Vec<_>>(), vec!["c", "a", "b"]);
        assert_eq!(t[0]["cmd"], "x");
        assert_eq!(t[1]["cpu_pct"], 5);
        let census = json!({ "units": [{ "name": "Topics", "memMB": 300, "n": 4 }, { "name": "X", "memMB": 20.4, "n": 2 }] });
        assert_eq!(mac_procs(Some(&census))[0], json!({ "name": "Topics", "cpu_pct": null, "mem_mb": 300 }));
        assert_eq!(mac_procs_total(Some(&census)), json!({ "n": 6, "memMB": 320 }));
        assert_eq!(mac_procs_total(None), Value::Null);
        assert_eq!(mac_procs_total(Some(&json!({ "units": [{ "name": "a", "memMB": 1 }] }))), Value::Null);
    }

    #[test]
    fn pc_free_text_in_words() {
        let why = "ssh attivo (2 sessioni); processo UnrealEditor a 1,1 core; gpu 80% da obs64.exe; richiesta di alimentazione: [DRIVER] NVIDIA Audio (HDAUDIO\\x); inattivo da 5 min (soglia 20) | misure: cpu 17%; gpu 0%; mem 77%; disco 92% (79 GB liberi)";
        assert_eq!(pc_why(why), vec!["Collegato dal Mac (2 connessioni)", "Il programma più pesante è Unreal Engine, 1,1 core", "La GPU la usa OBS", "Il driver NVIDIA Audio lo tiene sveglio", "Senza lavoro da 5 minuti: dorme fra 15"]);
        assert_eq!(pc_why("ultimo orfano chiuso alle 03:10: node.exe ; ssh attivo (1 session)"), vec!["Chiuso Node rimasto appeso, alle 03:10", "Collegato dal Mac"]);
        let m = pc_measures(why);
        assert_eq!((m["cpu"].clone(), m["gpu"].clone(), m["mem"].clone(), m["disk"].clone(), m["diskFreeGB"].clone()), (json!(17), json!(0), json!(77), json!(92), json!(79)));
        let procs = pc_procs("ssh attivo (1 session); processi: node 210% 512MB / Code 3% 800MB");
        assert_eq!(procs, vec![json!({ "name": "node", "cpu_pct": 210, "mem_mb": 512 }), json!({ "name": "Code", "cpu_pct": 3, "mem_mb": 800 })]);
        assert_eq!(pc_procs("processo node a 2,1 core"), vec![json!({ "name": "node", "cpu_pct": 210, "mem_mb": 0 })]);
    }

    #[test]
    fn pc_card_levels_jobs_and_timeline() {
        let p = json!({ "pc": "lavora", "perche": "ssh attivo (2 sessioni); processo UnrealEditor a 1,1 core | misure: cpu 17%; gpu 0%; mem 77%; disco 92% (79 GB liberi)", "mac": 2.38, "soglia": 1.5, "avviso": false });
        let hist = json!({ "cpu": [{ "t": 5, "v": 60 }] });
        let c = pc_machine(&p, "PC", &[], 1_000_000, &hist, &[json!({ "t0": 1, "t1": 2, "state": "acceso" })]).unwrap();
        assert_eq!((c["state"].clone(), c["level"].clone(), c["caption"].clone(), c["on"].clone(), c["offload"].clone()), (json!("lavora"), json!(0), json!("dorme dopo 20 min senza lavoro"), json!(true), json!(0)));
        let cpu = &c["metrics"][0];
        assert_eq!((cpu["pct"].clone(), cpu["note"].clone(), cpu["window"].clone()), (json!(17), json!("adesso · picco 24 h 60%"), json!(86400)));
        assert_eq!(c["metrics"][3]["note"], "79,0 GB liberi");
        assert_eq!(c["timeline"], json!({ "window": 86400, "segments": [{ "t0": 1, "t1": 2, "state": "acceso" }] }));
        // asleep with a hot Mac: the warning line and level 1, no processes
        let s = json!({ "pc": "dorme", "perche": "", "mac": 2.0, "soglia": 1.5, "avviso": true });
        let c = pc_machine(&s, "PC", &[], 1, &json!({}), &[]).unwrap();
        assert_eq!((c["level"].clone(), c["state"].clone(), c["procs"].clone(), c["on"].clone()), (json!(1), json!("dorme"), json!([]), json!(false)));
        assert_eq!(c["lines"][0], "Il Mac è carico (2,0 per core, soglia 1,5) e il PC dorme: test e build pesanti lo svegliano da soli");
        assert!(c.get("timeline").is_none());
        // an offload job makes it «lavora» and comes first among the lines
        let j = json!({ "at": 0, "pid": 1, "cmd": "npm run test", "dir": "app", "who": "terminale" });
        let c = pc_machine(&s, "PC", &[j.clone()], 125_000, &json!({}), &[]).unwrap();
        assert_eq!((c["state"].clone(), c["lines"][0].clone()), (json!("lavora"), json!("I test di app per un terminale, da 2 minuti")));
        assert_eq!(job_text(&json!({ "cmd": "x", "dir": "" })), "un lavoro");
        assert!(pc_machine(&json!({}), "PC", &[], 1, &json!({}), &[]).is_none());
    }

    #[test]
    fn pc_rows_series_and_timeline() {
        let now = 1_000_000_000u64;
        let t = now / 1000;
        let rows = PcRows(vec![
            json!({ "t": t - 600, "s": "acceso", "cpu": 20 }), json!({ "t": t - 540, "s": "acceso", "cpu": 70 }), json!({ "t": t - 480, "s": "lavora" }),
            json!({ "t": t - 100, "s": "dorme" }),
        ]);
        let s = rows.series(now);
        assert_eq!(s["cpu"].as_array().unwrap().len(), 1, "same 12-minute slice: one peak");
        assert_eq!(s["cpu"][0], json!({ "t": t - 540, "v": 70 }));
        assert_eq!(s["gpu"], json!([]));
        let tl = rows.timeline(now);
        assert_eq!(tl[0], json!({ "t0": t - 600, "t1": t - 480, "state": "acceso" }));
        assert_eq!(tl[1]["state"], "lavora");
        assert_eq!(tl.last().unwrap()["state"], "dorme");
    }

    #[test]
    fn offload_jobs_skip_dead_pids() {
        let dir = std::env::temp_dir().join(format!("reads-jobs-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let me = std::process::id();
        std::fs::write(dir.join("a.json"), format!(r#"{{"pid":{me},"at":5,"cmd":"x"}}"#)).unwrap();
        std::fs::write(dir.join("b.json"), format!(r#"{{"pid":{me},"at":2,"cmd":"y"}}"#)).unwrap();
        std::fs::write(dir.join("dead.json"), r#"{"pid":999999,"at":1}"#).unwrap();
        std::fs::write(dir.join("half.json"), "{rotto").unwrap();
        let j = offload_jobs(&dir);
        assert_eq!(j.iter().map(|x| x["at"].as_i64().unwrap()).collect::<Vec<_>>(), vec![2, 5]);
        assert!(offload_jobs(&dir.join("nope")).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
