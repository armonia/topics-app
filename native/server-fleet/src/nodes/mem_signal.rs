//! One memory signal with a history (`services/mem-signal.ts`): the lowest
//! reading of the last two minutes, and whether the machine is still adding
//! memory debt while it reads pages back from disk. Thresholds are those of Bun.

use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::nodes::jsval::{iso_time, now_ms, to_fixed};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MemSample {
    #[serde(rename = "availGB")]
    pub avail_gb: Option<f64>,
    pub swapins: Option<f64>,
    pub compressor_pages: Option<f64>,
    pub page_size: Option<f64>,
    #[serde(rename = "swapUsedMB")]
    pub swap_used_mb: Option<f64>,
    #[serde(rename = "swapTotalMB")]
    pub swap_total_mb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pressure_level: Option<f64>,
    #[serde(rename = "freeMB", skip_serializing_if = "Option::is_none")]
    pub free_mb: Option<f64>,
    pub load1: Option<f64>,
    /// Epoch ms when the probe answered.
    pub at: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HeldMemory {
    /// False off macOS: memory never blocks.
    pub measurable: bool,
    #[serde(rename = "latestGB")]
    pub latest_gb: Option<f64>,
    #[serde(rename = "heldGB")]
    pub held_gb: Option<f64>,
    #[serde(rename = "coveredMs")]
    pub covered_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SwapVerdict {
    pub sustained: bool,
    #[serde(rename = "pagesReadBackPerS")]
    pub pages_read_back_per_s: Option<f64>,
    #[serde(rename = "debtGBPerMin")]
    pub debt_gb_per_min: Option<f64>,
    #[serde(rename = "swapPct")]
    pub swap_pct: Option<f64>,
    #[serde(rename = "coveredMs")]
    pub covered_ms: f64,
}

pub const MEM_WINDOW_MS: f64 = 120_000.0;
pub const MEM_SAMPLE_GAP_MS: f64 = 30_000.0;
pub const SWAP_WINDOW_MS: f64 = 60_000.0;
pub const PAGES_READ_BACK_PER_S: f64 = 10.0;
pub const DEBT_GB_PER_MIN: f64 = 0.5;
pub const SWAP_CEILING_SHARE: f64 = 0.9;
pub const PAGES_READ_BACK_HARD_PER_S: f64 = 200.0;
const KEEP_MS: f64 = 180_000.0;

/// The newest contiguous run of samples ending now.
fn newest_run(samples: &[MemSample], now: f64, ok: impl Fn(&MemSample) -> bool) -> &[MemSample] {
    let mut start = samples.len();
    for (i, s) in samples.iter().enumerate().rev() {
        if !ok(s) {
            break;
        }
        let next = if start < samples.len() { samples[start].at } else { now };
        if next - s.at > MEM_SAMPLE_GAP_MS {
            break;
        }
        start = i;
    }
    // A sample that fails `ok` ends the run, so what is left is contiguous.
    let end = if start < samples.len() { samples.len() } else { start };
    &samples[start..end]
}

pub fn held_memory(samples: &[MemSample], now: f64, measurable: bool) -> HeldMemory {
    let mut held = HeldMemory { measurable, latest_gb: None, held_gb: None, covered_ms: 0.0 };
    if !measurable {
        return held;
    }
    let run = newest_run(samples, now, |s| s.avail_gb.is_some());
    let (Some(first), Some(last)) = (run.first(), run.last()) else { return held };
    held.covered_ms = (now - first.at).max(0.0);
    held.latest_gb = last.avail_gb;
    if let Some(boundary) = run.iter().rposition(|s| s.at <= now - MEM_WINDOW_MS) {
        held.held_gb = run[boundary..].iter().filter_map(|s| s.avail_gb).reduce(f64::min);
    }
    held
}

pub fn swap_verdict(samples: &[MemSample], now: f64) -> SwapVerdict {
    let run = newest_run(samples, now, |_| true);
    let last = run.last();
    // Used and total from the same reading: macOS grows the swap file meanwhile.
    let swap_pct = last.and_then(|l| match (l.swap_used_mb, l.swap_total_mb) {
        (Some(used), Some(total)) if total > 0.0 => Some(used / total),
        _ => None,
    });
    let none = SwapVerdict {
        sustained: false,
        pages_read_back_per_s: None,
        debt_gb_per_min: None,
        swap_pct,
        covered_ms: run.first().map_or(0.0, |f| now - f.at),
    };
    // A healthy Mac is never "sustained".
    let Some(last) = last else { return none };
    if last.pressure_level.is_some_and(|p| p < 2.0) && last.swap_used_mb.is_some_and(|u| u <= 0.0) {
        return none;
    }
    let Some(base_at) = run.iter().rposition(|s| s.at <= now - SWAP_WINDOW_MS) else { return none };
    let base = &run[base_at];
    if base_at == run.len() - 1 {
        return none;
    }
    let seconds = (last.at - base.at) / 1000.0;
    if seconds <= 0.0 {
        return none;
    }
    let (Some(swapins0), Some(swapins1), Some(pages0), Some(pages1), Some(used0), Some(used1), Some(page_size)) =
        (base.swapins, last.swapins, base.compressor_pages, last.compressor_pages, base.swap_used_mb, last.swap_used_mb, last.page_size)
    else {
        return none;
    };
    // A counter that went down is a reboot, not a rate.
    if swapins1 < swapins0 {
        return none;
    }
    let pages = (swapins1 - swapins0) / seconds;
    let debt_gb = (pages1 - pages0) * page_size / 1e9 + (used1 - used0) / 1000.0;
    let debt = debt_gb * 60.0 / seconds;
    let at_ceiling = swap_pct.is_some_and(|p| p >= SWAP_CEILING_SHARE);
    // Persistence, for the ceiling door only: the rate of the window before this one.
    let held_rate = run.iter().rev().find(|s| s.at <= base.at - SWAP_WINDOW_MS).and_then(|before| {
        let from = before.swapins?;
        (swapins0 >= from).then(|| (swapins0 - from) / ((base.at - before.at) / 1000.0).max(1.0))
    });
    SwapVerdict {
        sustained: (pages >= PAGES_READ_BACK_PER_S && debt >= DEBT_GB_PER_MIN)
            || (pages >= PAGES_READ_BACK_HARD_PER_S && debt >= 0.0)
            || (pages >= PAGES_READ_BACK_PER_S && at_ceiling && held_rate.is_some_and(|r| r >= PAGES_READ_BACK_PER_S)),
        pages_read_back_per_s: Some(pages),
        debt_gb_per_min: Some(debt),
        swap_pct,
        covered_ms: none.covered_ms,
    }
}

/// Where the window survives a restart.
pub trait MemSampleStore: Send + Sync {
    fn read(&self) -> std::io::Result<Option<String>>;
    fn write(&self, text: &str) -> std::io::Result<()>;
}

/// One small JSON file under the state dir, tmp + rename.
pub struct FileMemSampleStore(pub PathBuf);

impl MemSampleStore for FileMemSampleStore {
    fn read(&self) -> std::io::Result<Option<String>> {
        match std::fs::read(&self.0) {
            Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn write(&self, text: &str) -> std::io::Result<()> {
        if let Some(parent) = self.0.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut tmp = self.0.clone().into_os_string();
        tmp.push(".tmp");
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, &self.0)
    }
}

/// The samples left by the previous process: not too old, not in the future.
fn load_samples(store: Option<&dyn MemSampleStore>, now: f64) -> Vec<Map<String, Value>> {
    let Some(Ok(Some(raw))) = store.map(MemSampleStore::read) else { return Vec::new() };
    let Ok(Value::Object(mut file)) = serde_json::from_str::<Value>(&raw) else { return Vec::new() };
    let Some(Value::Array(samples)) = file.remove("samples") else { return Vec::new() };
    let mut kept: Vec<Map<String, Value>> = samples
        .into_iter()
        .filter_map(|s| match s {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .filter(|s| s.get("at").and_then(Value::as_f64).is_some_and(|at| at <= now && at >= now - KEEP_MS))
        .collect();
    kept.sort_by(|a, b| a["at"].as_f64().partial_cmp(&b["at"].as_f64()).unwrap_or(std::cmp::Ordering::Equal));
    kept
}

fn typed(raw: &Map<String, Value>) -> MemSample {
    let n = |k: &str| raw.get(k).and_then(Value::as_f64);
    MemSample {
        avail_gb: n("availGB"),
        swapins: n("swapins"),
        compressor_pages: n("compressorPages"),
        page_size: n("pageSize"),
        swap_used_mb: n("swapUsedMB"),
        swap_total_mb: n("swapTotalMB"),
        pressure_level: n("pressureLevel"),
        free_mb: n("freeMB"),
        load1: n("load1"),
        at: n("at").unwrap_or(0.0),
    }
}

type Clock = Arc<dyn Fn() -> f64 + Send + Sync>;
/// The samples as read, and as written back.
type Window = (Vec<MemSample>, Vec<Map<String, Value>>);

/// The list of samples, fed on the dispatcher's 10 s beat.
pub struct MemSignal {
    now: Clock,
    measurable: bool,
    store: Option<Arc<dyn MemSampleStore>>,
    samples: Mutex<Window>,
    in_flight: tokio::sync::Mutex<()>,
}

impl MemSignal {
    pub fn new(measurable: bool, store: Option<Arc<dyn MemSampleStore>>, now: Option<Clock>) -> Self {
        let now: Clock = now.unwrap_or_else(|| Arc::new(|| now_ms() as f64));
        let raw = load_samples(store.as_deref(), now());
        let samples = raw.iter().map(typed).collect();
        Self { now, measurable, store, samples: Mutex::new((samples, raw)), in_flight: tokio::sync::Mutex::new(()) }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Window> {
        self.samples.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Single flight: under thrash a probe takes seconds. A failed probe pushes nothing.
    pub async fn sample<F: Future<Output = Option<MemSample>>>(&self, probe: impl FnOnce() -> F) {
        let Ok(_one) = self.in_flight.try_lock() else {
            // Wait for the probe under way instead of starting another.
            let _ = self.in_flight.lock().await;
            return;
        };
        let Some(mut got) = probe().await else { return };
        got.at = (self.now)();
        let mut list = self.lock();
        let raw = match serde_json::to_value(&got) {
            Ok(Value::Object(map)) => map,
            _ => return,
        };
        let at = got.at;
        list.0.push(got);
        list.1.push(raw);
        while list.0.first().is_some_and(|s| s.at < at - KEEP_MS) {
            list.0.remove(0);
            list.1.remove(0);
        }
        if let Some(store) = &self.store {
            let samples = list.1.iter().cloned().map(Value::Object).collect::<Vec<_>>();
            let text = crate::nodes::jsval::stringify(&serde_json::json!({ "v": 1, "samples": samples }));
            // A store that cannot write must not stop the beat.
            let _ = store.write(&text);
        }
    }

    pub fn held(&self) -> HeldMemory {
        held_memory(&self.lock().0, (self.now)(), self.measurable)
    }

    pub fn swap(&self) -> SwapVerdict {
        swap_verdict(&self.lock().0, (self.now)())
    }

    pub fn latest_avail_gb(&self) -> Option<f64> {
        self.held().latest_gb
    }

    pub fn samples(&self) -> Vec<MemSample> {
        self.lock().0.clone()
    }
}

fn swap_field(out: &str, pattern: &str) -> Option<f64> {
    let found = Regex::new(pattern).ok()?.captures(out)?.get(1)?.as_str();
    found.parse::<f64>().ok().filter(|n| n.is_finite())
}

/// `used = N M` of `sysctl -n vm.swapusage`.
pub fn parse_swap_used_mb(out: &str) -> Option<f64> {
    swap_field(out, r"used = ([0-9.]+)M")
}

/// `total = N M` of the same line; zero is a real answer.
pub fn parse_swap_total_mb(out: &str) -> Option<f64> {
    swap_field(out, r"total = ([0-9.]+)M")
}

fn fixed(n: Option<f64>) -> String {
    n.filter(|n| n.is_finite()).map_or_else(|| "?".into(), |n| to_fixed(n, 1))
}

/// `+0.7`, `-1.9`, `?`.
pub fn signed(n: Option<f64>, digits: usize) -> String {
    match n.filter(|n| n.is_finite()) {
        None => "?".into(),
        Some(n) => format!("{}{}", if n >= 0.0 { "+" } else { "" }, to_fixed(n, digits)),
    }
}

fn share(v: &SwapVerdict) -> String {
    v.swap_pct.map_or_else(|| "?".into(), |p| format!("{}%", to_fixed(p * 100.0, 1)))
}

/// The signs of a sustained verdict, for the English log lines.
pub fn swap_signs(v: &SwapVerdict) -> String {
    format!(
        "swapins {}/s, memory debt {} GB/min, swap file {} full",
        fixed(v.pages_read_back_per_s),
        signed(v.debt_gb_per_min, 1),
        share(v)
    )
}

/// The same verdict for the notes on a card, which the board writes in Italian.
pub fn swap_reason_it(v: &SwapVerdict) -> String {
    let pages = fixed(v.pages_read_back_per_s);
    let debt = signed(v.debt_gb_per_min, 1);
    if v.debt_gb_per_min.is_some_and(|d| d >= DEBT_GB_PER_MIN) {
        format!("il Mac è in swap da un minuto ({pages} pagine/s rilette dal disco, debito di memoria {debt} GB/min)")
    } else {
        format!("il Mac ha il file di swap pieno al {} e rilegge {pages} pagine/s dal disco (debito {debt} GB/min)", share(v))
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalLine {
    pub at: i64,
    pub held: HeldMemory,
    pub swap: SwapVerdict,
    pub latest: Option<MemSample>,
    pub in_flight: u32,
    pub check_runs: u32,
    #[serde(rename = "heaviestCheckGB")]
    pub heaviest_check_gb: Option<f64>,
    #[serde(default)]
    pub frozen_trees: Option<u32>,
    #[serde(rename = "frozenGB", default)]
    pub frozen_gb: Option<f64>,
}

/// The instrument line, every 60 s. `owners` is `memoryOwnersLogField` of who
/// holds memory outside Topics, which the context slice formats.
pub fn format_memory_signal_line(i: &SignalLine, owners: &str) -> String {
    let l = i.latest.as_ref();
    let compressor = l.and_then(|l| match (l.compressor_pages, l.page_size) {
        (Some(pages), Some(size)) if size != 0.0 => Some(pages * size / 1e9),
        _ => None,
    });
    let gb = |n: Option<f64>| n.map(|n| n / 1000.0);
    [
        format!("{} [memsig]", iso_time(i.at)),
        format!("avail={}", fixed(i.held.latest_gb)),
        format!("held2m={}", fixed(i.held.held_gb)),
        format!("cover={}s", (i.held.covered_ms / 1000.0 + 0.5).floor()),
        format!("swapin/s={}", fixed(i.swap.pages_read_back_per_s)),
        format!("debt/min={}", signed(i.swap.debt_gb_per_min, 1)),
        format!("comprGB={}", fixed(compressor)),
        format!("swapUsedGB={}", fixed(gb(l.and_then(|l| l.swap_used_mb)))),
        format!("swapTotalGB={}", fixed(gb(l.and_then(|l| l.swap_total_mb)))),
        format!("swapPct={}", fixed(i.swap.swap_pct.map(|p| p * 100.0))),
        format!("load1={}", fixed(l.and_then(|l| l.load1))),
        format!("swap={}", if i.swap.sustained { "sustained" } else { "calm" }),
        format!("inFlight={}", i.in_flight),
        format!("checkRuns={}", i.check_runs),
        format!("heaviestCheckGB={}", fixed(i.heaviest_check_gb)),
        format!("frozen={}", i.frozen_trees.unwrap_or(0)),
        format!("frozenGB={}", fixed(Some(i.frozen_gb.unwrap_or(0.0)))),
        format!("altri={owners}"),
    ]
    .join(" ")
}
