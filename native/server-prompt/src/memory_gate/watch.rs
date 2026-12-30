//! `services/memory-footprint-watch.ts`: the hourly memory reading of the install.

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::ports::{FootprintPorts, PsRow};

use super::util::{re, to_number};

pub const MEMORY_WATCH_EVERY: Duration = Duration::from_secs(60 * 60);
/// The first round runs this long after boot.
pub const MEMORY_WATCH_FIRST: Duration = Duration::from_secs(10 * 60);
pub const DEFAULT_MEMORY_WATCH_MB: f64 = 4096.0;
pub const MEMORY_WATCH_FINGERPRINT: &str = "memory-footprint:topics";
const MEMORY_WATCH_CREATOR: &str = "cron:memory-footprint";
const NOTE_PREFIX: &str = "Memoria di Topics:"; // allow-italian: board comment
pub const MEMORY_WATCH_SUSTAINED_ROUNDS: u32 = 3;

#[derive(Debug, Default, PartialEq, Serialize)]
pub struct FootprintGroups {
    pub server: Vec<i64>,
    pub app: Vec<i64>,
    pub webkit: Vec<i64>,
    pub terminals: Vec<i64>,
}

fn descendants(rows: &[PsRow], root: i64) -> Vec<i64> {
    let mut children: HashMap<i64, Vec<i64>> = HashMap::new();
    for r in rows {
        children.entry(r.ppid).or_default().push(r.pid);
    }
    let (mut out, mut stack, mut seen) = (Vec::new(), vec![root], HashSet::new());
    while let Some(pid) = stack.pop() {
        if seen.insert(pid) {
            out.push(pid);
            stack.extend(children.get(&pid).into_iter().flatten());
        }
    }
    out
}

/// Which pids belong to which group.
pub fn classify_topics_processes(rows: &[PsRow], roots: &[(String, i64)], responsible: &dyn Fn(i64) -> Option<i64>) -> FootprintGroups {
    let shell = re(r"/Topics[^/]*\.app/Contents/MacOS/");
    let webkit_name = re(r"com\.apple\.WebKit\.");
    let is = |pattern: &Option<regex::Regex>, r: &PsRow| pattern.as_ref().is_some_and(|p| p.is_match(&r.command));
    let terminals = roots.iter().filter(|r| r.0 == "pty-bridge").flat_map(|r| descendants(rows, r.1)).collect();
    let server = roots.iter().filter(|r| r.0 != "pty-bridge").map(|r| r.1).collect();
    let app: Vec<i64> = rows.iter().filter(|r| is(&shell, r) && !is(&webkit_name, r)).map(|r| r.pid).collect();
    let app_set: HashSet<i64> = app.iter().copied().collect();
    let webkit = rows
        .iter()
        .filter(|r| is(&webkit_name, r) && app_set.contains(&responsible(r.pid).unwrap_or(-1)))
        .map(|r| r.pid)
        .collect();
    FootprintGroups { server, app, webkit, terminals }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FootprintSample {
    pub at: String,
    #[serde(rename = "totalMB")]
    pub total_mb: f64,
    #[serde(rename = "serverMB")]
    pub server_mb: f64,
    #[serde(rename = "appMB")]
    pub app_mb: f64,
    #[serde(rename = "webkitMB")]
    pub webkit_mb: f64,
    #[serde(rename = "terminalsMB")]
    pub terminals_mb: f64,
    #[serde(rename = "webkitMaxMB")]
    pub webkit_max_mb: f64,
    pub processes: u64,
}

fn mb(kb: f64) -> f64 {
    crate::jsx::round(kb / 1024.0)
}

pub fn sample_of(groups: &FootprintGroups, footprint_kb: &dyn Fn(i64) -> Option<f64>, at_ms: i64) -> FootprintSample {
    let sum = |pids: &[i64]| pids.iter().map(|p| footprint_kb(*p).unwrap_or(0.0)).fold(0.0, |a, b| a + b);
    let (server, app, webkit, terminals) = (sum(&groups.server), sum(&groups.app), sum(&groups.webkit), sum(&groups.terminals));
    let webkit_max = groups.webkit.iter().map(|p| footprint_kb(*p).unwrap_or(0.0)).fold(0.0, f64::max);
    FootprintSample {
        at: crate::jsx::iso_time(at_ms),
        total_mb: mb(server + app + webkit + terminals),
        server_mb: mb(server),
        app_mb: mb(app),
        webkit_mb: mb(webkit),
        terminals_mb: mb(terminals),
        webkit_max_mb: mb(webkit_max),
        processes: (groups.server.len() + groups.app.len() + groups.webkit.len() + groups.terminals.len()) as u64,
    }
}

/// `None` where the kernel cannot give the footprint.
pub fn measure_topics_footprint(ports: &dyn FootprintPorts, now_ms: i64) -> Option<FootprintSample> {
    if ports.platform() != "darwin" {
        return None;
    }
    let rows = ports.snapshot();
    let groups = classify_topics_processes(&rows, &ports.fleet_roots(&rows), &|pid| ports.responsible_pid(pid));
    Some(sample_of(&groups, &|pid| ports.proc_footprint_kb(pid), now_ms))
}

/// `value` is `TOPICS_MEMORY_WATCH_MB`.
pub fn memory_watch_threshold_mb(value: Option<&str>) -> f64 {
    let v = value.map_or(f64::NAN, to_number);
    if v.is_finite() && v > 0.0 {
        v
    } else {
        DEFAULT_MEMORY_WATCH_MB
    }
}

pub fn memory_watch_log_path(topics_home: &Path) -> PathBuf {
    topics_home.join("logs").join("memory-footprint.jsonl")
}

fn describe(s: &FootprintSample, threshold: f64) -> String {
    let n = crate::jsx::number;
    format!(
        "{NOTE_PREFIX} {} MB alle {}, soglia {} MB. Server {} MB, app {} MB, WebKit {} MB (il processo più pesante {} MB), terminali {} MB.", // allow-italian: board comment
        n(s.total_mb), s.at, n(threshold), n(s.server_mb), n(s.app_mb), n(s.webkit_mb), n(s.webkit_max_mb), n(s.terminals_mb),
    )
}

/// One round: one line always, the single card only over a sustained threshold.
/// `streak` counts the readings over it and lives with the caller.
pub fn run_memory_watch(
    ports: &dyn FootprintPorts,
    sample: Option<FootprintSample>,
    threshold: f64,
    append: &mut dyn FnMut(&str) -> std::io::Result<()>,
    streak: &mut u32,
) -> Result<&'static str, String> {
    let Some(sample) = sample else { return Ok("skipped") };
    let mut line = serde_json::to_value(&sample).map_err(|e| e.to_string())?;
    line["thresholdMB"] = json!(threshold);
    append(&format!("{}\n", crate::jsx::stringify(&line))).map_err(|e| e.to_string())?;
    if sample.total_mb <= threshold {
        *streak = 0;
        return Ok("below");
    }
    *streak += 1;
    if *streak < MEMORY_WATCH_SUSTAINED_ROUNDS {
        return Ok("below");
    }
    let Some(board) = ports.investigation_board_id().filter(|b| !b.is_empty()) else {
        *streak = 0;
        return Ok("off");
    };
    let note = describe(&sample, threshold);
    if let Some(open) = ports.find_open_twin(&board, MEMORY_WATCH_FINGERPRINT)? {
        ports.add_comment(json!({
            "taskId": open, "author": "system", "kind": "service", "quiet": true,
            "projectId": board, "content": note, "replaces": NOTE_PREFIX,
        }))?;
        return Ok("updated");
    }
    let n = crate::jsx::number;
    let card = ports.create_task(json!({
        "projectId": board, "status": "backlog", "createdBy": MEMORY_WATCH_CREATOR, "fingerprint": MEMORY_WATCH_FINGERPRINT,
        "text": format!("Topics pesa {} MB, oltre la soglia di {} MB", n(sample.total_mb), n(threshold)), // allow-italian
        "description": format!("{note}\n\nUna riga ogni ora in ~/.topics/logs/memory-footprint.jsonl. Soglia: TOPICS_MEMORY_WATCH_MB."), // allow-italian
    }))?;
    ports.emit(card);
    Ok("created")
}

/// Appends one line to the hourly log.
pub fn append_log(path: &Path, line: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::OpenOptions::new().create(true).append(true).open(path)?.write_all(line.as_bytes())
}

/// `startMemoryWatch`: a thread of its own, the first round ten minutes after
/// boot, then every hour.
pub fn start_memory_watch(ports: impl FootprintPorts + Send + 'static) {
    std::thread::Builder::new().name("memory-watch".into()).spawn(move || {
        let path = memory_watch_log_path(&topics_server_core::dirs::topics_home());
        let mut streak = 0;
        std::thread::sleep(MEMORY_WATCH_FIRST);
        loop {
            let sample = measure_topics_footprint(&ports, crate::jsx::now_ms());
            let threshold = memory_watch_threshold_mb(std::env::var("TOPICS_MEMORY_WATCH_MB").ok().as_deref());
            let mut append = |line: &str| append_log(&path, line);
            if let Err(error) = run_memory_watch(&ports, sample, threshold, &mut append, &mut streak) {
                eprintln!("[memory-watch] round failed: {error}");
            }
            std::thread::sleep(MEMORY_WATCH_EVERY);
        }
    }).expect("a thread starts");
}
