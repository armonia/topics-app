//! The gauges of this machine (`machine-metrics.ts`). What the OS does not say
//! is `null`, never zero.

use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;

use super::health::js_round;
use super::{host, re};
use crate::ports::machine::HostGauges;

const REBOOT_FLAG: &str = "/var/run/reboot-required";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineMetrics {
    pub cpu_pct: Option<f64>,
    pub mem_pct: Option<f64>,
    #[serde(rename = "memUsedGB")]
    pub mem_used_gb: Option<f64>,
    #[serde(rename = "memTotalGB")]
    pub mem_total_gb: f64,
    pub disk_pct: Option<f64>,
    pub net_in_bps: Option<f64>,
    pub net_out_bps: Option<f64>,
    pub uptime_sec: i64,
    pub reboot_required: Option<bool>,
    pub cores: usize,
    pub load1: Option<f64>,
}

/// Received and sent bytes over the real interfaces of a `/proc/net/dev` text.
pub fn parse_proc_net_dev(text: &str) -> Option<(f64, f64)> {
    let mut found = None;
    for line in text.split('\n') {
        let Some(c) = re!(r"^\s*([^:\s]+):\s*([0-9]+)(?:\s+[0-9]+){7}\s+([0-9]+)").captures(line) else { continue };
        if &c[1] == "lo" {
            continue;
        }
        let (rx, tx) = found.unwrap_or((0.0, 0.0));
        found = Some((rx + c[2].parse().unwrap_or(0.0), tx + c[3].parse().unwrap_or(0.0)));
    }
    found
}

/// A node's memory in use from its process list; the readout is another machine's JSON.
pub fn mem_pct_from_readout(readout: &Value) -> Option<f64> {
    let total = readout.get("memTotalMB")?.as_f64().filter(|t| *t > 0.0)?;
    let procs = readout.get("procs")?.as_array()?;
    let values: Vec<f64> = procs.iter().chain(readout.get("rest")).filter_map(|p| p.get("memMB")?.as_f64()).collect();
    if values.is_empty() {
        return None;
    }
    Some((js_round(values.iter().sum::<f64>() / total * 1000.0) / 10.0).min(100.0))
}

pub fn parse_proc_memory_pct(text: &str) -> Option<f64> {
    let kb = |name: &str| -> Option<f64> {
        text.split('\n').find_map(|line| {
            let rest = line.strip_prefix(name)?.strip_prefix(':')?;
            let digits: String = rest.trim_start().chars().take_while(char::is_ascii_digit).collect();
            (rest.starts_with(char::is_whitespace)).then(|| digits.parse().ok()).flatten()
        })
    };
    let (total, available) = (kb("MemTotal")?, kb("MemAvailable")?);
    (total > 0.0).then(|| js_round(((1.0 - available / total) * 100.0).clamp(0.0, 100.0)))
}

/// `gate`: the dispatcher's own reading (macOS), which wins when present.
pub fn read_mem_pct(gate: Option<f64>, platform: &str, proc_meminfo: impl Fn() -> Option<String>, total: f64, free: f64) -> Option<f64> {
    if gate.is_some() {
        return gate;
    }
    match platform {
        "linux" => parse_proc_memory_pct(&proc_meminfo()?),
        "win32" if total > 0.0 => Some(js_round(((1.0 - free / total) * 100.0).clamp(0.0, 100.0))),
        _ => None,
    }
}

fn net_rates(now: i64) -> (Option<f64>, Option<f64>) {
    static LAST: Mutex<Option<(i64, f64, f64)>> = Mutex::new(None);
    if !cfg!(target_os = "linux") {
        return (None, None);
    }
    let Some((rx, tx)) = std::fs::read_to_string("/proc/net/dev").ok().and_then(|t| parse_proc_net_dev(&t)) else { return (None, None) };
    let prev = LAST.lock().unwrap_or_else(|p| p.into_inner()).replace((now, rx, tx));
    match prev {
        Some((at, prev_rx, prev_tx)) if now - at >= 1000 => {
            let seconds = (now - at) as f64 / 1000.0;
            (Some(((rx - prev_rx) / seconds).max(0.0)), Some(((tx - prev_tx) / seconds).max(0.0)))
        }
        _ => (None, None),
    }
}

pub fn read_local_metrics(now: i64, gauges: &dyn HostGauges) -> MachineMetrics {
    let (cpu_pct, mem_share) = gauges.machine_shares();
    let (total, free) = host::memory_bytes().unwrap_or((0.0, 0.0));
    let total_gb = total / 1e9;
    let mem_pct = read_mem_pct(mem_share, host::platform(), || std::fs::read_to_string("/proc/meminfo").ok(), total, free);
    let (net_in_bps, net_out_bps) = net_rates(now);
    MachineMetrics {
        cpu_pct,
        mem_pct,
        mem_used_gb: mem_pct.map(|p| p / 100.0 * total_gb),
        mem_total_gb: total_gb,
        disk_pct: gauges.worktree_disk_pct(),
        net_in_bps,
        net_out_bps,
        uptime_sec: js_round(host::uptime_seconds()) as i64,
        reboot_required: cfg!(target_os = "linux").then(|| std::path::Path::new(REBOOT_FLAG).exists()),
        cores: super::cpu::machine_cores(),
        load1: host::load_average().map(|l| js_round(l * 100.0) / 100.0),
    }
}
