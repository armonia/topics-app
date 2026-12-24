//! `lib/loop-lag-sampler.ts`, `lib/loop-lag-profile.ts`, `lib/heap-census.ts`,
//! `lib/loop-watchdog.ts`: what a stalled or bloated server leaves in its log.
//!
//! The readings that only Bun can take (JSC's sampling profiler and heap
//! statistics) stay outside: the functions here take their results as input.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use topics_server_core::js::iso_time;

use super::util::{js_round, to_fixed2};

pub const TICK_MS: i64 = 500;
pub const THRESHOLD_MS: f64 = 1000.0;
pub const PROFILE_LINES_PER_HOUR: u32 = 60;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LagSample {
    #[serde(rename = "footprintMB")]
    pub footprint_mb: Option<f64>,
    #[serde(rename = "compressedMB")]
    pub compressed_mb: Option<f64>,
    #[serde(rename = "residentMB")]
    pub resident_mb: Option<f64>,
    pub disk_faults: Option<f64>,
    pub load1: f64,
    pub cpu_ms: Option<f64>,
    pub runnable_ms: Option<f64>,
}

/// The line a stall leaves, or `None` when the loop kept its schedule.
pub fn loop_lag_line(now: i64, lag_ms: f64, threshold_ms: f64, sample: &LagSample, previous: &LagSample) -> Option<String> {
    if lag_ms <= threshold_ms {
        return None;
    }
    let grew = |v: Option<f64>, before: Option<f64>| Some(v? - before?);
    let mb = |v: Option<f64>| v.map_or("?".into(), |v| topics_server_core::js::number(js_round(v)));
    let ms = |v: Option<f64>| v.map_or("?".into(), |v| format!("+{}ms", js_round(v.max(0.0))));
    let cpu = grew(sample.cpu_ms, previous.cpu_ms);
    let runnable = grew(sample.runnable_ms, previous.runnable_ms);
    let faults = grew(sample.disk_faults, previous.disk_faults).map_or("?".into(), |d| format!("+{}", topics_server_core::js::number(d)));
    Some(format!(
        "{} [LAG] loop stopped {}ms footprint={}MB compressed={}MB resident={}MB disk-faults={faults} load1={} cpu={} queued={}",
        iso_time(now),
        js_round(lag_ms),
        mb(sample.footprint_mb),
        mb(sample.compressed_mb),
        mb(sample.resident_mb),
        to_fixed2(sample.load1),
        ms(cpu),
        ms(cpu.zip(runnable).map(|(c, r)| r - c)),
    ))
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StallFrame {
    pub name: Option<String>,
    #[serde(rename = "sourceURL")]
    pub source_url: Option<String>,
    pub line: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct StallTrace {
    pub frames: Vec<StallFrame>,
}

const UNKNOWN_LINE: u64 = 4_294_967_295;

fn frame_label(f: &StallFrame, root: &str) -> String {
    let name = f.name.as_deref().filter(|n| !n.is_empty()).unwrap_or("(anonymous)");
    let Some(mut file) = f.source_url.as_deref().filter(|u| !u.is_empty()) else { return name.to_owned() };
    if !root.is_empty() {
        if let Some(rest) = file.strip_prefix(root) {
            file = rest.trim_start_matches('/');
        }
    }
    let line = f.line.filter(|l| *l != 0 && *l != UNKNOWN_LINE).map_or(String::new(), |l| format!(":{l}"));
    format!("{name}@{file}{line}")
}

/// Counts in first-seen order, so ties sort as a JavaScript Map does.
#[derive(Default)]
struct Counts(Vec<(String, u64)>, HashMap<String, usize>);

impl Counts {
    fn add(&mut self, label: &str) {
        let i = *self.1.entry(label.to_owned()).or_insert_with(|| {
            self.0.push((label.to_owned(), 0));
            self.0.len() - 1
        });
        self.0[i].1 += 1;
    }

    fn top(mut self, total: usize, n: usize) -> String {
        self.0.sort_by(|a, b| b.1.cmp(&a.1));
        self.0.iter().take(n).map(|(label, c)| format!("{label} {}%", js_round(*c as f64 * 100.0 / total as f64))).collect::<Vec<_>>().join(", ")
    }
}

/// Where the samples of a stall were (self) and what they were under (inclusive).
pub fn stall_profile_line(traces: &[StallTrace], root: &str, top_n: usize) -> Option<String> {
    let with_frames: Vec<&StallTrace> = traces.iter().filter(|t| !t.frames.is_empty()).collect();
    if with_frames.is_empty() {
        return None;
    }
    let (mut own, mut under) = (Counts::default(), Counts::default());
    for t in &with_frames {
        own.add(&frame_label(&t.frames[0], root));
        let mut seen = HashSet::new();
        for f in &t.frames {
            let label = frame_label(f, root);
            if seen.insert(label.clone()) {
                under.add(&label);
            }
        }
    }
    let total = with_frames.len();
    Some(format!("[LAG-PROFILE] samples={total} self: {} | under: {}", own.top(total, top_n), under.top(total, top_n)))
}

/// The sampler's state: the owner calls [`LagSampler::tick`] every [`TICK_MS`].
pub struct LagSampler {
    tick_ms: i64,
    threshold_ms: f64,
    due: i64,
    previous: LagSample,
    hour_start: Option<i64>,
    profile_lines: u32,
}

pub struct Stall {
    pub line: String,
    pub profile: Option<String>,
}

impl LagSampler {
    pub fn new(now: i64, tick_ms: i64, threshold_ms: f64) -> Self {
        Self { tick_ms, threshold_ms, due: now + tick_ms, previous: LagSample::default(), hour_start: None, profile_lines: 0 }
    }

    pub fn tick(&mut self, at: i64, sample: LagSample, traces: &[StallTrace], root: &str) -> Option<Stall> {
        let lag = (at - self.due) as f64;
        self.due = at + self.tick_ms;
        let line = loop_lag_line(at, lag, self.threshold_ms, &sample, &self.previous);
        self.previous = sample;
        let line = line?;
        if self.hour_start.is_none_or(|start| at - start >= 3_600_000) {
            self.hour_start = Some(at);
            self.profile_lines = 0;
        }
        let place = (self.profile_lines < PROFILE_LINES_PER_HOUR).then(|| stall_profile_line(traces, root, 6)).flatten();
        let profile = place.map(|p| {
            self.profile_lines += 1;
            format!("{} {p}", iso_time(at))
        });
        Some(Stall { line, profile })
    }
}

pub const HEAP_STEPS_MB: [f64; 4] = [2048.0, 4096.0, 8192.0, 16384.0];
pub const HEAP_TICK_MS: i64 = 60_000;
pub const HEAP_TOP_TYPES: usize = 12;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeapStats {
    pub heap_size: f64,
    pub extra_memory_size: f64,
    pub object_count: u64,
    pub protected_object_count: u64,
    /// Object type to count; keeps its order, which breaks ties.
    pub object_type_counts: serde_json::Map<String, serde_json::Value>,
}

pub fn heap_census_line(now: i64, step_mb: f64, footprint_mb: f64, stats: &HeapStats, top: usize) -> String {
    let heap = stats.heap_size / 1_048_576.0;
    let extra = stats.extra_memory_size / 1_048_576.0;
    let native = (footprint_mb - heap - extra).max(0.0);
    let mut types: Vec<(&String, f64)> = stats.object_type_counts.iter().map(|(k, v)| (k, v.as_f64().unwrap_or(0.0))).collect();
    types.sort_by(|a, b| b.1.total_cmp(&a.1));
    let top: Vec<String> = types.iter().take(top).map(|(k, v)| format!("{k}:{}", topics_server_core::js::number(*v))).collect();
    format!(
        "{} [heap-census] crossed={}MB footprint={}MB jsHeap={}MB extra={}MB native={}MB objects={} protected={} top={}",
        iso_time(now),
        topics_server_core::js::number(step_mb),
        js_round(footprint_mb),
        js_round(heap),
        js_round(extra),
        js_round(native),
        stats.object_count,
        stats.protected_object_count,
        top.join(",")
    )
}

/// Steps crossed and not logged yet, smallest first.
pub fn steps_crossed(footprint_mb: f64, done: &[f64]) -> Vec<f64> {
    HEAP_STEPS_MB.into_iter().filter(|s| footprint_mb >= *s && !done.contains(s)).collect()
}

/// One tick of the census: the line to log, if a new step was crossed.
pub fn heap_census_tick(done: &mut Vec<f64>, footprint_mb: Option<f64>, now: i64, stats: impl FnOnce() -> Result<HeapStats, String>) -> Option<String> {
    let footprint = footprint_mb?;
    let crossed = steps_crossed(footprint, done);
    let highest = *crossed.last()?;
    done.extend(crossed);
    Some(match stats() {
        Ok(stats) => heap_census_line(now, highest, footprint, &stats, HEAP_TOP_TYPES),
        Err(error) => format!("[heap-census] could not read the heap: {error}"),
    })
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct WatchdogState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_check: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub streak_start: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_restart: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restarted_in_streak: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sample: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooldown_logged: Option<bool>,
}

#[derive(Debug, Clone, Copy)]
pub struct WatchdogConfig {
    pub mute_after_ms: i64,
    pub gap_reset_ms: i64,
    pub cooldown_ms: i64,
    pub health_timeout_ms: i64,
    pub restart_timeout_ms: i64,
    pub after_kick_wait_ms: i64,
    pub after_kill_wait_ms: i64,
    pub poll_ms: i64,
}

impl Default for WatchdogConfig {
    fn default() -> Self {
        Self {
            mute_after_ms: 5 * 60_000,
            gap_reset_ms: 3 * 60_000,
            cooldown_ms: 30 * 60_000,
            health_timeout_ms: 10_000,
            restart_timeout_ms: 120_000,
            after_kick_wait_ms: 90_000,
            after_kill_wait_ms: 60_000,
            poll_ms: 5_000,
        }
    }
}

/// The outside world of the watchdog.
pub trait WatchdogHost {
    fn now(&self) -> i64;
    fn sleep(&mut self, ms: i64);
    /// HTTP status when anything answered, and a note.
    fn request(&mut self, method: &str, path: &str, timeout_ms: i64) -> (Option<u16>, String);
    fn server_pid(&mut self) -> i64;
    fn pid_alive(&mut self, pid: i64) -> bool;
    fn kill9(&mut self, pid: i64);
    fn take_sample(&mut self, pid: i64) -> Option<String>;
    fn force_restart(&mut self) -> i64;
    fn alert(&mut self, sample: Option<&str>);
    fn load_state(&mut self) -> WatchdogState;
    fn save_state(&mut self, state: &WatchdogState);
    fn log(&mut self, line: &str);
}

const HEALTH: &str = "/__daemon/healthz";

fn wait_alive(cfg: &WatchdogConfig, host: &mut dyn WatchdogHost, ms: i64) -> bool {
    let end = host.now() + ms;
    loop {
        if host.request("GET", HEALTH, cfg.health_timeout_ms).0.is_some() {
            return true;
        }
        if host.now() >= end {
            return false;
        }
        host.sleep(cfg.poll_ms);
    }
}

fn seconds(ms: i64) -> String {
    topics_server_core::js::number(ms as f64 / 1000.0)
}

fn recover(cfg: &WatchdogConfig, host: &mut dyn WatchdogHost, state: &mut WatchdogState, pid: i64) {
    state.last_restart = Some(host.now());
    state.restarted_in_streak = Some(true);
    host.save_state(state);
    let (status, info) = host.request("POST", "/__daemon/restart-when-idle", cfg.restart_timeout_ms);
    if let Some(status) = status {
        host.log(&format!("clean restart requested: answer {status} ({info})"));
        return;
    }
    host.log(&format!("clean restart unanswered in {} s ({info}): forced restart", seconds(cfg.restart_timeout_ms)));
    let code = host.force_restart();
    host.log(&format!("forced restart: exit {code}"));
    if wait_alive(cfg, host, cfg.after_kick_wait_ms) {
        host.log("server listening again after the forced restart");
        return;
    }
    if pid != 0 && host.pid_alive(pid) {
        host.kill9(pid);
        host.log(&format!("old process {pid} still alive and mute after the forced restart: SIGKILL"));
        let line = if wait_alive(cfg, host, cfg.after_kill_wait_ms) { "server listening again" } else { "still mute after SIGKILL: read the sample" };
        host.log(line);
    } else {
        host.log("still mute after the forced restart, old pid already gone: read the sample");
    }
}

fn minutes(ms: i64) -> f64 {
    js_round(ms as f64 / 60_000.0)
}

/// One tick. Returns the exit code: 1 only for `dry_run` on a mute server.
pub fn watchdog_tick(cfg: &WatchdogConfig, host: &mut dyn WatchdogHost, dry_run: bool) -> i32 {
    let mut state = host.load_state();
    let now = host.now();
    let (status, info) = host.request("GET", HEALTH, cfg.health_timeout_ms);
    let set = |v: Option<i64>| v.filter(|v| *v != 0);
    if let Some(status) = status {
        if dry_run {
            host.log(&format!("alive: healthz {status} in {info}"));
            return 0;
        }
        if let Some(start) = set(state.streak_start) {
            host.log(&format!("back alive after {} min mute (healthz {status})", minutes(now - start)));
            if state.restarted_in_streak == Some(true) {
                host.alert(state.sample.as_deref());
            }
        }
        host.save_state(&WatchdogState { last_check: Some(now), last_restart: set(state.last_restart), ..Default::default() });
        return 0;
    }
    let gap = now - state.last_check.unwrap_or(0);
    if set(state.streak_start).is_none() || gap > cfg.gap_reset_ms {
        if set(state.streak_start).is_some() && !dry_run {
            host.log(&format!("gap of {} min between two ticks: count reset", minutes(gap)));
        }
        state = WatchdogState { last_restart: set(state.last_restart), streak_start: Some(now), ..Default::default() };
    }
    state.last_check = Some(now);
    let muted = now - state.streak_start.unwrap_or(now);
    let pid = host.server_pid();
    let shown = if pid == 0 { "?".to_owned() } else { pid.to_string() };
    if dry_run {
        host.log(&format!("mute for {} min ({info}), pid {shown}", minutes(muted)));
        return 1;
    }
    host.log(&format!("no answer for {} min ({info}), pid {shown}", minutes(muted)));
    if muted < cfg.mute_after_ms {
        host.save_state(&state);
        return 0;
    }
    if state.sample.as_deref().is_none_or(str::is_empty) && pid != 0 {
        state.sample = host.take_sample(pid);
        host.log(&format!("sample of pid {pid}: {}", state.sample.as_deref().unwrap_or("not taken")));
        host.save_state(&state);
    }
    let since = now - state.last_restart.unwrap_or(0);
    if since < cfg.cooldown_ms {
        if state.cooldown_logged != Some(true) {
            let cap = topics_server_core::js::number(cfg.cooldown_ms as f64 / 60_000.0);
            host.log(&format!("restart skipped: the last one is {} min ago, the cap is one every {cap}", minutes(since)));
            state.cooldown_logged = Some(true);
        }
        host.save_state(&state);
        return 0;
    }
    recover(cfg, host, &mut state, pid);
    state.cooldown_logged = Some(false);
    host.save_state(&state);
    0
}
