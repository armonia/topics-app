//! `lib/memory-history.ts` and `lib/memory-history-read.ts`: the opt-in memory
//! history on disk. A line is a JSON object with the keys Bun writes.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, TryLockError};

use serde_json::{json, Map, Value};

use crate::ports::MemoryReadPorts;

use super::owners::app_family_name;
use super::util::{descending, number_in, re, sort_js, to_number, SPACE};

pub const MEMORY_HISTORY_DIR: &str = "machine-health";
pub const MEMORY_HISTORY_FILE: &str = "memory-history.jsonl";
pub const MEMORY_HISTORY_STEP_MS: i64 = 5 * 60_000;
pub const SUSTAINED_WINDOW_S: f64 = 2.0 * 3600.0;
pub const HISTORY_STALE_S: f64 = 20.0 * 60.0;
pub const MAX_SAMPLE_GAP_S: f64 = 15.0 * 60.0;
pub const SWAP_HIGH_SHARE: f64 = 0.25;
const TOP_GROUPS: usize = 5;
const PRUNE_EVERY_MS: i64 = 3_600_000;
const PS_BIN: &str = "/bin/ps";

pub fn memory_history_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(MEMORY_HISTORY_DIR).join(MEMORY_HISTORY_FILE)
}

/// `sysctl -n kern.memorystatus_vm_pressure_level`.
pub fn parse_pressure_name(text: &str) -> Option<&'static str> {
    match crate::jsx::trim(text) {
        "1" => Some("normal"),
        "2" => Some("warn"),
        "4" => Some("critical"),
        _ => None,
    }
}

/// "Pages wired down" of `vm_stat`, in MB.
pub fn parse_wired_mb(vm_stat: &str) -> Option<f64> {
    let page = number_in(r"page size of ([0-9]+) bytes", vm_stat)?;
    let wired = number_in(r"Pages wired down:\s+([0-9]+)", vm_stat)?;
    Some(crate::jsx::round(wired * page / 1e6))
}

/// `/proc/meminfo`: total, available and swap used, in MB.
pub fn parse_linux_meminfo(text: &str) -> Value {
    let kb = |name: &str| number_in(&format!(r"(?mR)^{name}:\s+([0-9]+)"), text);
    let mb = |v: Option<f64>| v.map(|v| crate::jsx::round(v / 1024.0));
    let used = kb("SwapTotal").zip(kb("SwapFree")).map(|(total, free)| total - free);
    json!({ "memTotalMB": mb(kb("MemTotal")), "availableMB": mb(kb("MemAvailable")), "swapUsedMB": mb(used) })
}

/// `pswpin` of `/proc/vmstat`.
pub fn parse_linux_swapins(text: &str) -> Option<f64> {
    number_in(r"(?mR)^pswpin\s+([0-9]+)", text)
}

/// `ps -Ao pcpu=,rss=,command=` summed per app group.
pub fn top_app_groups(ps_text: &str, n: usize) -> (Value, Value) {
    let pattern = format!(r"^[{SPACE}]*([0-9.]+)[{SPACE}]+([0-9]+)[{SPACE}]+([^{SPACE}][^\n\r\u{{2028}}\u{{2029}}]*)$");
    let pattern = re(&pattern);
    let mut all: Vec<(String, f64, f64)> = Vec::new();
    for line in ps_text.split('\n') {
        let Some(m) = pattern.as_ref().and_then(|p| p.captures(line)) else { continue };
        let name = app_family_name(&m[3]);
        let at = all.iter().position(|g| g.0 == name).unwrap_or_else(|| {
            all.push((name, 0.0, 0.0));
            all.len() - 1
        });
        all[at].1 += to_number(&m[2]);
        all[at].2 += to_number(&m[1]);
    }
    // As in Bun, the second ranking starts from the order of the first.
    sort_js(&mut all, |a, b| descending(a.1, b.1));
    let top_mem = all.iter().take(n).map(|g| json!({ "name": g.0, "mb": crate::jsx::round(g.1 / 1024.0) })).collect();
    sort_js(&mut all, |a, b| descending(a.2, b.2));
    let top_cpu = all.iter().take(n).map(|g| json!({ "name": g.0, "pct": crate::jsx::round(g.2 * 10.0) / 10.0 })).collect();
    (Value::Array(top_mem), Value::Array(top_cpu))
}

/// The line to append: the reading plus the swap-ins since the previous line.
pub fn build_sample(mut reading: Map<String, Value>, t_s: i64, previous: Option<&Value>) -> Value {
    let now = reading.get("swapins").and_then(Value::as_f64);
    let before = previous.and_then(|p| p.get("swapins")).and_then(Value::as_f64);
    let delta = now.zip(before).filter(|(now, before)| now >= before).map(|(now, before)| now - before);
    reading.insert("t".into(), t_s.into());
    reading.insert("swapinsDelta".into(), json!(delta));
    Value::Object(reading)
}

fn t_of(sample: &Value) -> f64 {
    sample["t"].as_f64().unwrap_or(0.0)
}

/// The lines of the file, oldest first; a torn or foreign line is skipped.
pub fn parse_memory_history(text: &str) -> Vec<Value> {
    let mut out: Vec<Value> = text
        .split('\n')
        .filter(|l| !l.is_empty())
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|row| row.get("t").is_some_and(Value::is_number))
        .collect();
    out.sort_by(|a, b| t_of(a).partial_cmp(&t_of(b)).unwrap_or(std::cmp::Ordering::Equal));
    out
}

/// The lines within the last `days` days.
pub fn prune_memory_history(samples: &[Value], now_s: i64, days: f64) -> Vec<Value> {
    let cutoff = now_s as f64 - days * 86_400.0;
    samples.iter().filter(|s| t_of(s) >= cutoff).cloned().collect()
}

fn swap_high(s: &Value) -> bool {
    match (s["swapUsedMB"].as_f64(), s["memTotalMB"].as_f64()) {
        (Some(used), Some(total)) => total > 0.0 && used >= total * SWAP_HIGH_SHARE,
        _ => false,
    }
}

/// The unbroken run of lines with swap high and pages read back, ending at the newest line.
pub fn sustained_swap_seconds(samples: &[Value], now_s: i64) -> f64 {
    let Some(newest) = samples.last() else { return 0.0 };
    if now_s as f64 - t_of(newest) > HISTORY_STALE_S {
        return 0.0;
    }
    let mut first: Option<f64> = None;
    for s in samples.iter().rev() {
        if !swap_high(s) || !s["swapinsDelta"].as_f64().is_some_and(|d| d > 0.0) {
            break;
        }
        if first.is_some_and(|first| first - t_of(s) > MAX_SAMPLE_GAP_S) {
            break;
        }
        first = Some(t_of(s));
    }
    first.map_or(0.0, |first| t_of(newest) - first)
}

pub fn sustained_swap_pressure(samples: &[Value], now_s: i64) -> bool {
    sustained_swap_seconds(samples, now_s) >= SUSTAINED_WINDOW_S
}

/// The `pressure` check of the machine health verdict (`SecurityCheck` of `shared/machine-health.ts`).
pub fn pressure_check(samples: &[Value], now_s: i64) -> Value {
    let check = |status: &str, detail: String, msg: Value| json!({ "key": "pressure", "status": status, "detail": detail, "msgs": [msg] });
    let n = crate::jsx::number;
    let Some(newest) = samples.last() else {
        return check("unknown", "Storia della memoria ancora vuota".into(), json!({ "code": "pressure.empty" })); // allow-italian
    };
    let age_min = ((now_s as f64 - t_of(newest)) / 60.0).floor();
    if age_min * 60.0 > HISTORY_STALE_S {
        let detail = format!("Storia della memoria ferma da {} minuti", n(age_min)); // allow-italian
        return check("unknown", detail, json!({ "code": "pressure.stale", "params": { "minutes": age_min } }));
    }
    // A line with no `swapUsedMB` at all reads "NaN GB", as in Bun.
    let swap_gb = match newest.get("swapUsedMB") {
        Some(Value::Null) => None,
        other => Some(crate::jsx::round(other.and_then(Value::as_f64).unwrap_or(f64::NAN) / 100.0) / 10.0),
    };
    if sustained_swap_pressure(samples, now_s) {
        let hours = (sustained_swap_seconds(samples, now_s) / 3600.0).floor();
        let detail = format!("Swap alto e riletto dal disco da {} ore", n(hours)); // allow-italian
        return check("warn", detail, json!({ "code": "pressure.sustained", "params": { "hours": hours, "gb": swap_gb.unwrap_or(0.0) } }));
    }
    match swap_gb {
        None => check("ok", "Memoria senza pressione prolungata".into(), json!({ "code": "pressure.ok" })), // allow-italian
        Some(gb) => {
            let text = if gb.is_nan() { "NaN".into() } else { n(gb) };
            let detail = format!("Memoria senza pressione prolungata, swap {text} GB"); // allow-italian
            check("ok", detail, json!({ "code": "pressure.okSwap", "params": { "gb": gb } }))
        }
    }
}

/// `readMemory`: one reading of this machine; a source that fails leaves `null`.
pub fn read_memory(deps: &dyn MemoryReadPorts) -> Map<String, Value> {
    let l = deps.loadavg();
    let load: Vec<f64> = (0..3).map(|i| crate::jsx::round(l.get(i).copied().unwrap_or(0.0) * 100.0) / 100.0).collect();
    let total = crate::jsx::round(deps.total_mem_bytes() / 1e6);
    let mem_total = (total != 0.0 && !total.is_nan()).then_some(total);
    let mut out = Map::new();
    for key in ["pressure", "memTotalMB", "availableMB", "wiredMB", "compressedMB", "swapUsedMB", "swapins"] {
        out.insert(key.into(), Value::Null);
    }
    out.insert("memTotalMB".into(), json!(mem_total));
    out.insert("load".into(), json!(load));
    out.insert("topMem".into(), json!([]));
    out.insert("topCpu".into(), json!([]));
    let text = |argv: &[&str]| deps.run(argv).filter(|r| !r.missing && !r.timed_out && r.code == Some(0)).map(|r| r.stdout);
    let groups = |out: &mut Map<String, Value>, ps: Option<String>| {
        if let Some(ps) = ps.filter(|p| !p.is_empty()) {
            let (mem, cpu) = top_app_groups(&ps, TOP_GROUPS);
            out.insert("topMem".into(), mem);
            out.insert("topCpu".into(), cpu);
        }
    };
    match deps.platform() {
        "darwin" => {
            let (vm_bin, sysctl) = (deps.vm_stat_bin(), deps.sysctl_bin());
            let vm = text(&[&vm_bin]).filter(|t| !t.is_empty());
            let swap = text(&[&sysctl, "-n", "vm.swapusage"]).filter(|t| !t.is_empty());
            let level = text(&[&sysctl, "-n", "kern.memorystatus_vm_pressure_level"]).filter(|t| !t.is_empty());
            let ps = text(&[PS_BIN, "-Ao", "pcpu=,rss=,command="]);
            let parsed = vm.as_deref().map(|vm| deps.parse_vm_stat(vm)).unwrap_or_default();
            let compressed = parsed
                .compressor_pages
                .zip(parsed.page_size.filter(|p| *p != 0.0 && !p.is_nan()))
                .map(|(pages, size)| crate::jsx::round(pages * size / 1e6));
            out.insert("pressure".into(), json!(level.as_deref().and_then(parse_pressure_name)));
            out.insert("availableMB".into(), json!(parsed.avail_gb.map(|g| crate::jsx::round(g * 1000.0))));
            out.insert("wiredMB".into(), json!(vm.as_deref().and_then(parse_wired_mb)));
            out.insert("compressedMB".into(), json!(compressed));
            out.insert("swapUsedMB".into(), json!(swap.as_deref().and_then(|s| deps.parse_swap_used_mb(s))));
            out.insert("swapins".into(), json!(parsed.swapins));
            groups(&mut out, ps);
        }
        "linux" => {
            let meminfo = deps.read_file("/proc/meminfo").filter(|t| !t.is_empty());
            let vmstat = deps.read_file("/proc/vmstat").filter(|t| !t.is_empty());
            let ps = text(&["ps", "-Ao", "pcpu=,rss=,command="]);
            let mem = meminfo.map(|m| parse_linux_meminfo(&m)).unwrap_or(Value::Null);
            if !mem["memTotalMB"].is_null() {
                out.insert("memTotalMB".into(), mem["memTotalMB"].clone());
            }
            out.insert("availableMB".into(), mem["availableMB"].clone());
            out.insert("swapUsedMB".into(), mem["swapUsedMB"].clone());
            out.insert("swapins".into(), json!(vmstat.as_deref().and_then(parse_linux_swapins)));
            groups(&mut out, ps);
        }
        _ => {}
    }
    out
}

fn read_all(path: &Path) -> Vec<Value> {
    std::fs::read(path).map(|bytes| parse_memory_history(&String::from_utf8_lossy(&bytes))).unwrap_or_default()
}

#[derive(Default)]
struct SamplerState {
    /// `None`: the file was not read yet.
    previous: Option<Option<Value>>,
    last_prune_ms: i64,
}

/// The sampler of `createMemoryHistory`.
#[derive(Default)]
pub struct MemoryHistory {
    path: PathBuf,
    state: Mutex<SamplerState>,
}

impl MemoryHistory {
    pub fn new(path: PathBuf) -> Self {
        Self { path, state: Mutex::default() }
    }

    fn round(
        &self,
        state: &mut SamplerState,
        days: f64,
        read: impl FnOnce() -> Map<String, Value>,
        now_ms: i64,
    ) -> std::io::Result<()> {
        if days <= 0.0 {
            state.previous = None;
            return Ok(());
        }
        let now_s = now_ms.div_euclid(1000);
        let previous = state.previous.get_or_insert_with(|| read_all(&self.path).pop());
        let sample = build_sample(read(), now_s, previous.as_ref());
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&self.path)?;
        file.write_all(format!("{}\n", crate::jsx::stringify(&sample)).as_bytes())?;
        state.previous = Some(Some(sample));
        if now_ms - state.last_prune_ms >= PRUNE_EVERY_MS {
            state.last_prune_ms = now_ms;
            let all = read_all(&self.path);
            let kept = prune_memory_history(&all, now_s, days);
            if kept.len() < all.len() {
                let mut tmp = self.path.clone().into_os_string();
                tmp.push(format!(".{}.tmp", std::process::id()));
                let text: String = kept.iter().map(|s| format!("{}\n", crate::jsx::stringify(s))).collect();
                std::fs::write(&tmp, text)?;
                std::fs::rename(&tmp, &self.path)?;
            }
        }
        Ok(())
    }

    /// One round, blocking. A call during another one does nothing but wait for it.
    pub fn tick(&self, days: f64, read: impl FnOnce() -> Map<String, Value>, now_ms: i64) {
        let mut state = match self.state.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => {
                drop(self.state.lock());
                return;
            }
        };
        if let Err(error) = self.round(&mut state, days, read, now_ms) {
            eprintln!("[memory-history] round skipped: {error}");
        }
    }
}
