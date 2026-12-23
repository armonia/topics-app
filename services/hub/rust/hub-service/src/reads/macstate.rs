//! The Mac as the machines card needs it: load, memory, swap, GPU, disk, the single «effort» indicator and the 24 h
//! history of its four measures. Same formulas and thresholds as `mac.mjs` and `macwatch.mjs`. The agents' trees and the
//! heaviest processes (`/api/mac`) are not here: they need the project resolution of the Node modules.
use super::{js_round, num};
use crate::shed::{Mac, swap_verdict};
use serde_json::{Value, json};

/// [busy, sotto sforzo] per component, in percent. The disk only counts when it fills up.
pub const LIMITS: [(&str, &str, f64, f64); 4] = [("cpu", "CPU", 85.0, 97.0), ("mem", "memoria", 80.0, 92.0), ("gpu", "GPU", 80.0, 95.0), ("disk", "disco", 85.0, 95.0)];
pub const MAX_LOAD_PER_CORE: f64 = 1.5;
const KEEP_S: u64 = 86400;

/// What `vm_stat` and the swap say, with the fields the RAM breakdown needs.
#[derive(Debug, Clone, Default)]
pub struct Vm {
    pub page_size: f64,
    pub free: Option<f64>,
    pub inactive: Option<f64>,
    pub speculative: Option<f64>,
    pub active: Option<f64>,
    pub wired: Option<f64>,
    pub purgeable: Option<f64>,
    pub file: Option<f64>,
    pub compressor: Option<f64>,
    pub swapins: Option<f64>,
    pub swap_used_mb: Option<f64>,
    pub swap_total_mb: Option<f64>,
}

pub fn parse_vm(vm_stat: &str, swapusage: &str) -> Vm {
    let n = |label: &str| vm_stat.lines().find_map(|l| l.strip_prefix(label)?.strip_prefix(':')).and_then(|r| r.trim().trim_end_matches('.').parse::<f64>().ok());
    let swap = |key: &str| swapusage.split(&format!("{key} = ")).nth(1).and_then(|r| r.split('M').next()).and_then(|x| x.trim().parse::<f64>().ok());
    Vm {
        page_size: vm_stat.split("page size of ").nth(1).and_then(|r| r.split_whitespace().next()).and_then(|x| x.parse().ok()).unwrap_or(16384.0),
        free: n("Pages free"),
        inactive: n("Pages inactive"),
        speculative: n("Pages speculative"),
        active: n("Pages active"),
        wired: n("Pages wired down"),
        purgeable: n("Pages purgeable"),
        file: n("File-backed pages"),
        compressor: n("Pages occupied by compressor"),
        swapins: n("Swapins"),
        swap_used_mb: swap("used"),
        swap_total_mb: swap("total"),
    }
}

/// RAM as Activity Monitor counts it: used = app + wired + compressed, the file cache is not «used». GB are 2^30.
pub fn mem_breakdown(v: &Vm, total_bytes: f64) -> Option<Value> {
    let (a, i, s, w, c) = (v.active?, v.inactive?, v.speculative?, v.wired?, v.compressor?);
    let g = |pages: f64| pages * v.page_size / 2f64.powi(30);
    let cached = g(v.purgeable.unwrap_or(0.0) + v.file.unwrap_or(0.0));
    let used = g(a + i + s + w + c) - cached;
    let (wired, compressed, total) = (g(w), g(c), total_bytes / 2f64.powi(30));
    Some(json!({ "totalGB": num(total), "usedGB": num(used), "appGB": num((used - wired - compressed).max(0.0)), "wiredGB": num(wired), "compressedGB": num(compressed),
        "cachedGB": num(cached), "freeGB": num((total - used - cached).max(0.0)) }))
}

/// The measures without sudo: CPU busy percent (since the previous call), GPU, memory pressure, disk.
#[derive(Debug, Clone, Default)]
pub struct Extras {
    pub cpu_pct: Option<f64>,
    pub gpu_pct: Option<f64>,
    pub mem_pressure_pct: Option<f64>,
    pub disk_used_pct: Option<f64>,
    pub disk_free_gb: Option<f64>,
    pub disk_total_gb: Option<f64>,
}

pub fn parse_gpu(ioreg: &str) -> Option<f64> {
    let key = "\"Device Utilization %\"=";
    ioreg.match_indices(key).filter_map(|(i, _)| {
        let d: String = ioreg[i + key.len()..].chars().take_while(|c| c.is_ascii_digit()).collect();
        d.parse::<f64>().ok()
    }).fold(None, |m: Option<f64>, x| Some(m.map_or(x, |y| y.max(x))))
}

/// The disk of the data volume (macOS), or the root where there is none, in decimal GB like the Finder.
pub fn disk() -> Option<(f64, f64, f64)> {
    for p in ["/System/Volumes/Data\0", "/\0"] {
        // SAFETY: statvfs fills a zeroed struct from a NUL-terminated path.
        let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statvfs(p.as_ptr() as *const libc::c_char, &mut st) } == 0 && st.f_blocks > 0 {
            let (bs, blocks, avail) = (st.f_frsize as f64, st.f_blocks as f64, st.f_bavail as f64);
            return Some((100.0 * (1.0 - avail / blocks), avail * bs / 1e9, blocks * bs / 1e9));
        }
    }
    None
}

/// Busy and total CPU ticks of all the cores (macOS); other systems report nothing.
#[cfg(target_os = "macos")]
pub fn cpu_ticks() -> Option<(f64, f64)> {
    let mut count: libc::natural_t = 0;
    let mut info: libc::processor_info_array_t = std::ptr::null_mut();
    let mut len: libc::mach_msg_type_number_t = 0;
    // SAFETY: host_processor_info allocates `info`; it is released with vm_deallocate below.
    unsafe {
        #[allow(deprecated)]
        let host = libc::mach_host_self();
        if libc::host_processor_info(host, libc::PROCESSOR_CPU_LOAD_INFO, &mut count, &mut info, &mut len) != 0 || info.is_null() {
            return None;
        }
        let ticks = std::slice::from_raw_parts(info as *const u32, count as usize * libc::CPU_STATE_MAX as usize);
        let (mut busy, mut all) = (0f64, 0f64);
        for c in ticks.chunks(libc::CPU_STATE_MAX as usize) {
            let (u, s, i, n) = (c[libc::CPU_STATE_USER as usize] as f64, c[libc::CPU_STATE_SYSTEM as usize] as f64, c[libc::CPU_STATE_IDLE as usize] as f64, c[libc::CPU_STATE_NICE as usize] as f64);
            busy += u + s + n;
            all += u + s + n + i;
        }
        #[allow(deprecated)]
        let task = libc::mach_task_self_;
        libc::vm_deallocate(task, info as libc::vm_address_t, len as libc::vm_size_t * std::mem::size_of::<libc::integer_t>());
        Some((busy, all))
    }
}

#[cfg(not(target_os = "macos"))]
pub fn cpu_ticks() -> Option<(f64, f64)> {
    None
}

/// The per-core thresholds say the level; `v` is a percent or nothing.
fn level_of(key: &str, v: Option<f64>) -> i64 {
    let Some(v) = v else { return 0 };
    let l = LIMITS.iter().find(|l| l.0 == key).unwrap();
    if v >= l.3 { 2 } else if v >= l.2 { 1 } else { 0 }
}

/// «al 40%» but «all'85%»: before a number read with a vowel (uno, otto, undici, ottanta…) the apostrophe goes.
pub fn al_pct(n: f64) -> String {
    let s = format!("{}", js_round(n) as i64);
    let vowel = matches!(s.as_str(), "1" | "8" | "11") || (s.len() == 2 && s.starts_with('8'));
    format!("{}{s}%", if vowel { "all'" } else { "al " })
}

#[derive(Debug, Clone)]
pub struct Part {
    pub key: &'static str,
    pub name: &'static str,
    pub pct: Option<i64>,
    pub level: i64,
    pub load: Option<f64>,
    pub by_load: bool,
}

#[derive(Debug, Clone)]
pub struct Effort {
    pub level: i64,
    pub label: &'static str,
    pub driver: &'static str,
    pub why: String,
    pub score: i64,
    pub load_pct: i64,
    pub parts: Vec<Part>,
}

impl Effort {
    pub fn part(&self, key: &str) -> Option<&Part> {
        self.parts.iter().find(|p| p.key == key)
    }
}

/// `effort()` of mac.mjs: one indicator instead of CPU, RAM, GPU and disk apart.
pub fn effort(load_per_core: Option<f64>, sustained: bool, x: &Extras) -> Effort {
    let values = [x.cpu_pct, x.mem_pressure_pct, x.gpu_pct, x.disk_used_pct];
    let load = load_per_core.unwrap_or(0.0);
    let load_level = if load >= MAX_LOAD_PER_CORE { 2 } else if load >= 1.0 { 1 } else { 0 };
    struct Row {
        part: Part,
        ratio: f64,
    }
    let rows: Vec<Row> = LIMITS
        .iter()
        .zip(values)
        .map(|(l, v)| {
            let own = if l.0 == "mem" && sustained { 2 } else { level_of(l.0, v) };
            let level = if l.0 == "cpu" { own.max(load_level) } else { own };
            let ratio = (v.map_or(0.0, |v| v / l.3)).max(if l.0 == "cpu" { load / MAX_LOAD_PER_CORE } else { 0.0 });
            let cpu = l.0 == "cpu";
            Row { part: Part { key: l.0, name: l.1, pct: v.map(|v| js_round(v) as i64), level, load: cpu.then(|| js_round(load * 10.0) / 10.0), by_load: cpu && load_level > level_of("cpu", v) }, ratio }
        })
        .collect();
    // the worst: level first, then how close to its limit; ties keep the order cpu, mem, gpu, disk
    let mut worst = &rows[0];
    for r in &rows[1..] {
        if r.part.level > worst.part.level || (r.part.level == worst.part.level && r.ratio > worst.ratio) {
            worst = r;
        }
    }
    let level = worst.part.level;
    let label = ["tranquillo", "impegnato", "sotto sforzo"][level as usize];
    let why = if level == 0 {
        String::new()
    } else if worst.part.key == "mem" && sustained {
        "memoria piena, il Mac rilegge dalla swap".to_string()
    } else if worst.part.key == "cpu" && load_level >= level_of("cpu", values[0]) {
        "CPU intasata: troppi lavori aspettano il loro turno".to_string()
    } else {
        format!("{} {}", worst.part.name, al_pct(worst.part.pct.unwrap_or(0) as f64))
    };
    // the dial's global load: the work measure closest to its limit, the disk never (full is not load)
    let work = rows.iter().filter(|r| r.part.key != "disk").map(|r| if r.part.key == "mem" && sustained { r.ratio.max(1.0) } else { r.ratio }).fold(0.0, f64::max);
    Effort {
        level,
        label,
        driver: worst.part.key,
        why,
        score: (js_round(worst.ratio * 100.0) as i64).min(100),
        load_pct: (js_round(work * 100.0) as i64).min(100),
        parts: rows.into_iter().map(|r| r.part).collect(),
    }
}

/// One point a minute of the four measures, 24 h, for the cards' charts. In memory: after a restart it starts empty.
#[derive(Default)]
pub struct History {
    ring: Vec<(u64, [Option<i64>; 4])>,
}

impl History {
    pub fn push(&mut self, t: u64, e: &Effort) {
        if self.ring.last().is_none_or(|l| t - l.0 >= 60) {
            self.ring.push((t, ["cpu", "mem", "gpu", "disk"].map(|k| e.part(k).and_then(|p| p.pct))));
            while self.ring.first().is_some_and(|f| t - f.0 > KEEP_S) {
                self.ring.remove(0);
            }
        }
    }

    /// `macHistory`: at most 120 points a series, the peak of each slice (the chart shows when the Mac suffered).
    pub fn series(&self) -> Value {
        if self.ring.is_empty() {
            return json!({});
        }
        let span = self.ring.len().div_ceil(120).max(1);
        let mut out = serde_json::Map::new();
        for (k, key) in ["cpu", "mem", "gpu", "disk"].iter().enumerate() {
            let mut pts = Vec::new();
            for chunk in self.ring.chunks(span) {
                let slice: Vec<&(u64, [Option<i64>; 4])> = chunk.iter().filter(|x| x.1[k].is_some()).collect();
                if let Some(last) = slice.last() {
                    pts.push(json!({ "t": last.0, "v": slice.iter().filter_map(|x| x.1[k]).max() }));
                }
            }
            out.insert(key.to_string(), Value::Array(pts));
        }
        Value::Object(out)
    }
}

/// The swap verdict over the samples kept: sustained = pages read back from disk with a growing memory debt.
pub fn sustained(samples: &[Mac], now_ms: f64) -> bool {
    swap_verdict(samples, now_ms).sustained
}

pub fn to_sample(v: &Vm, at: f64, cores: f64, load1: f64) -> Mac {
    Mac {
        at,
        cores,
        load1,
        load_per_core: load1 / cores,
        avail_gb: v.free.map(|f| (f + v.inactive.unwrap_or(0.0) + v.speculative.unwrap_or(0.0)) * v.page_size / 1e9),
        page_size: v.page_size,
        swapins: v.swapins,
        compressor_pages: v.compressor,
        swap_used_mb: v.swap_used_mb,
        swap_total_mb: v.swap_total_mb,
    }
}

/// Everything the machines card reads of the Mac, from one measure.
pub struct View {
    pub cores: u32,
    pub effort: Effort,
    pub history: Value,
    pub swap_used_gb: Option<f64>,
    pub swap_total_gb: Option<f64>,
    pub swap_sustained: bool,
    pub mem: Option<Value>,
    pub disk: Option<(f64, f64)>,
    pub paused: Vec<String>,
}

/// Registry of the brake (`paused.json`): the label of each stopped job, with what it was doing.
pub fn paused_labels(registry: &Value) -> Vec<String> {
    registry["paused"].as_array().map(|a| {
        a.iter().map(|e| {
            let label = e["label"].as_str().unwrap_or("");
            match e["what"].as_str().filter(|w| !w.is_empty()) {
                Some(w) => format!("{label} ({w})"),
                None => label.to_string(),
            }
        }).collect()
    }).unwrap_or_default()
}

pub fn ticks_to_pct(prev: Option<(f64, f64)>, now: Option<(f64, f64)>) -> Option<f64> {
    let (p, n) = (prev?, now?);
    (n.1 > p.1).then(|| 100.0 * (n.0 - p.0) / (n.1 - p.1))
}

#[cfg(test)]
mod tests {
    use super::*;

    const VM: &str = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                 5000.\nPages active:              10000.\nPages inactive:             3000.\nPages speculative:           500.\nPages wired down:           4000.\nPages purgeable:             200.\nFile-backed pages:          1800.\nPages occupied by compressor: 2000.\nSwapins:                      42.\n";

    #[test]
    fn breakdown_matches_the_node_formula() {
        let v = parse_vm(VM, "total = 10240.00M  used = 9057.19M  free = 1182.81M  (encrypted)");
        assert_eq!((v.swap_used_mb, v.swap_total_mb), (Some(9057.19), Some(10240.0)));
        let m = mem_breakdown(&v, 32.0 * 2f64.powi(30)).unwrap();
        let g = |p: f64| p * 16384.0 / 2f64.powi(30);
        let cached = g(2000.0);
        let used = g(10000.0 + 3000.0 + 500.0 + 4000.0 + 2000.0) - cached;
        assert!((m["usedGB"].as_f64().unwrap() - used).abs() < 1e-9);
        assert!((m["wiredGB"].as_f64().unwrap() - g(4000.0)).abs() < 1e-9);
        assert!((m["freeGB"].as_f64().unwrap() - (32.0 - used - cached)).abs() < 1e-9);
        assert!(mem_breakdown(&Vm { active: None, ..v }, 1.0).is_none());
    }

    #[test]
    fn effort_levels_and_words() {
        // quiet
        let e = effort(Some(0.3), false, &Extras { cpu_pct: Some(10.0), mem_pressure_pct: Some(20.0), gpu_pct: Some(5.0), disk_used_pct: Some(50.0), ..Default::default() });
        assert_eq!((e.level, e.label, e.why.as_str(), e.load_pct), (0, "tranquillo", "", 22));
        // the queue of jobs alone makes it «sotto sforzo» even with the CPU half idle
        let e = effort(Some(2.4), false, &Extras { cpu_pct: Some(55.0), mem_pressure_pct: Some(40.0), ..Default::default() });
        assert_eq!((e.level, e.driver, e.why.as_str(), e.load_pct, e.score), (2, "cpu", "CPU intasata: troppi lavori aspettano il loro turno", 100, 100));
        assert!(e.part("cpu").unwrap().by_load);
        assert_eq!(e.part("cpu").unwrap().load, Some(2.4));
        // memory pressure with a sustained swap
        let e = effort(Some(0.2), true, &Extras { mem_pressure_pct: Some(50.0), ..Default::default() });
        assert_eq!((e.level, e.why.as_str(), e.load_pct), (2, "memoria piena, il Mac rilegge dalla swap", 100));
        // a full disk does not count as load
        let e = effort(Some(0.1), false, &Extras { disk_used_pct: Some(96.0), ..Default::default() });
        assert_eq!((e.level, e.why.as_str(), e.load_pct), (2, "disco al 96%", 7));
        // one part measured, the others null
        assert_eq!(e.part("gpu").unwrap().pct, None);
    }

    #[test]
    fn apostrophe_before_vowel_numbers() {
        assert_eq!(al_pct(85.0), "all'85%");
        assert_eq!(al_pct(11.0), "all'11%");
        assert_eq!(al_pct(40.0), "al 40%");
        assert_eq!(al_pct(8.0), "all'8%");
        assert_eq!(al_pct(180.0), "al 180%");
    }

    #[test]
    fn history_keeps_peaks_and_one_point_a_minute() {
        let mut h = History::default();
        assert_eq!(h.series(), json!({}));
        let e = |cpu: f64| effort(Some(0.1), false, &Extras { cpu_pct: Some(cpu), ..Default::default() });
        h.push(1000, &e(10.0));
        h.push(1030, &e(90.0)); // under a minute from the last point: ignored
        h.push(1060, &e(30.0));
        let s = h.series();
        assert_eq!(s["cpu"], json!([{ "t": 1000, "v": 10 }, { "t": 1060, "v": 30 }]));
        assert_eq!(s["gpu"], json!([]));
        h.push(1060 + KEEP_S + 100, &e(5.0));
        assert_eq!(h.series()["cpu"].as_array().unwrap().len(), 1, "older than 24 h goes out");
    }

    #[test]
    fn paused_labels_and_gpu_and_ticks() {
        assert_eq!(paused_labels(&json!({ "paused": [{ "label": "a", "what": "test" }, { "label": "b" }] })), vec!["a (test)", "b"]);
        assert_eq!(parse_gpu("\"Device Utilization %\"=12 x \"Device Utilization %\"=40"), Some(40.0));
        assert_eq!(parse_gpu("nothing"), None);
        assert_eq!(ticks_to_pct(Some((10.0, 100.0)), Some((60.0, 200.0))), Some(50.0));
        assert_eq!(ticks_to_pct(None, Some((1.0, 2.0))), None);
        assert!(disk().is_some());
    }
}
