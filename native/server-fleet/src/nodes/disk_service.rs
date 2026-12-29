//! Measures the disk entries, tells how much room is left, and clears an entry
//! when a person asks or has turned it on (`services/disk-space-service.ts`).
//!
//! NOTHING IS CLEARED UNTIL SOMEONE CHOOSES: with no saved choice every entry is
//! off. Only an entry that passes the one rule of [`crate::nodes::disk_target`]
//! can go, and never while a process holds it or its tool is alive.

use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::api::processes::SpawnOptions;
use crate::nodes::disk_entries::{locate, Located, Locate, Outcome, Places, RunOptions, RunTool, SpaceEntry, CLEAR_TIMEOUT};
use crate::nodes::disk_rust::hold;
use crate::nodes::disk_target::ClearTarget;
use crate::nodes::disk_use::{is_held, is_tool_busy};
use crate::nodes::jsval::{iso_time, parse_time, stringify};
use crate::ports::nodes::{DiskHost, Runner};

const STALE_MS: i64 = 6 * 60 * 60 * 1000;
/// A tool too slow to answer, a cache in use: worth asking again soon.
const RETRY_MS: i64 = 60 * 60 * 1000;
const AUTO_EVERY_MS: i64 = 24 * 60 * 60 * 1000;
const LOG_KEPT: usize = 200;
const LOG_SHOWN: usize = 50;
const HOUR_MS: i64 = 60 * 60 * 1000;
pub const MAX_QUIET_HOURS: u32 = 720;
/// What an entry with several folders is said to have done: the first of these
/// that happened to one of them.
const OUTCOMES: &[&str] = &["cleared", "command-failed", "in-use", "use-unknown", "used-recently", "shown-only"];
const TICK: Duration = Duration::from_secs(2 * 60);
const MEASURE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// The total of `du -sk`, from its last line.
pub fn du_bytes(out: &str, timed_out: bool) -> Option<u64> {
    let line = crate::nodes::jsval::trim(out).split('\n').next_back()?;
    let digits = line.len() - line.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    if timed_out || digits == 0 || !line[digits..].starts_with(char::is_whitespace) {
        return None;
    }
    line[..digits].parse::<u64>().ok().map(|kb| kb.saturating_mul(1024))
}

/// Bytes on disk under `path`; `None` when they cannot be read (always on Windows).
pub async fn disk_usage(runner: &impl Runner, path: &std::path::Path) -> Option<u64> {
    if cfg!(windows) {
        return None;
    }
    let argv = ["nice", "-n", "19", "du", "-skx"].into_iter().map(String::from).chain([path.to_string_lossy().into_owned()]).collect();
    let result = runner.run(argv, SpawnOptions { timeout: MEASURE_TIMEOUT, ..Default::default() }).await;
    du_bytes(&result.stdout, result.timed_out)
}

/// How sizes are read: [`disk_usage`], or a fake.
pub trait Sizer: Send + Sync {
    fn size(&self, path: &std::path::Path) -> impl Future<Output = Option<u64>> + Send;
}

impl<R: Runner> Sizer for R {
    async fn size(&self, path: &std::path::Path) -> Option<u64> {
        disk_usage(self, path).await
    }
}

/// What a person, or the round, asked of one entry. Only `Saved`/`Started` did it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Choice {
    Started,
    Saved,
    Busy,
    Unknown,
    ShownOnly,
    NotSaved,
    NoQuietHours,
}

impl Choice {
    /// The word of a refusal.
    pub fn word(self) -> &'static str {
        match self {
            Self::Started => "started",
            Self::Saved => "saved",
            Self::Busy => "busy",
            Self::Unknown => "unknown",
            Self::ShownOnly => "shown-only",
            Self::NotSaved => "not-saved",
            Self::NoQuietHours => "no-quiet-hours",
        }
    }
}

#[derive(Default)]
struct Saved {
    measures: Map<String, Value>,
    /// The ids a person turned on. An unreadable file means none.
    auto: Vec<String>,
    log: Vec<Value>,
    /// The quiet hours a person chose, by entry.
    quiet: Map<String, Value>,
}

impl Saved {
    fn read(file: &std::path::Path) -> Self {
        let Some(mut saved) = std::fs::read(file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { return Self::default() };
        let measures = saved.get_mut("measures").and_then(Value::as_object_mut).map(std::mem::take).unwrap_or_default();
        let auto = saved["auto"].as_array().map(|a| a.iter().filter_map(|id| id.as_str().map(str::to_string)).collect()).unwrap_or_default();
        let log = saved.get_mut("log").and_then(Value::as_array_mut).map(std::mem::take).unwrap_or_default();
        let quiet = saved.get_mut("quiet").and_then(Value::as_object_mut).map(std::mem::take).unwrap_or_default();
        Self { measures, auto, log, quiet }
    }

    fn last(&self, id: &str) -> Option<&Value> {
        self.log.iter().rfind(|r| r["id"] == id)
    }

    /// A saved number out of range is as good as none: the entry's own value.
    fn quiet_hours(&self, entry: &SpaceEntry) -> Option<u32> {
        let chosen = self.quiet.get(entry.id).and_then(Value::as_f64).filter(|h| h.fract() == 0.0 && *h >= 1.0 && *h <= MAX_QUIET_HOURS as f64);
        entry.quiet_hours.map(|own| chosen.map_or(own, |h| h as u32))
    }

    fn can_clear(&self, entry: &SpaceEntry) -> bool {
        let found = self.measures.get(entry.id).is_some_and(|m| crate::nodes::jsval::truthy(Some(&m["shownOnly"])));
        entry.regenerates && entry.command.is_some() && entry.shown_only.is_none() && !found
    }
}

pub struct DiskSpaceService<T, S, H> {
    file: PathBuf,
    pub entries: Vec<SpaceEntry>,
    places: Places,
    tools: T,
    sizer: S,
    host: H,
    saved: Mutex<Saved>,
    /// Held while a reading or a clearing is under way: two never overlap.
    busy: Arc<tokio::sync::Mutex<()>>,
}

impl<T: RunTool, S: Sizer, H: DiskHost> DiskSpaceService<T, S, H> {
    pub fn new(data_dir: PathBuf, mut entries: Vec<SpaceEntry>, places: Places, tools: T, sizer: S, host: H) -> Self {
        let file = data_dir.join("disk-space.json");
        let saved = Mutex::new(Saved::read(&file));
        entries.retain(|e| e.locate != Locate::RustBuilds || places.rust.is_some());
        Self { file, entries, places, tools, sizer, host, saved, busy: Arc::default() }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Saved> {
        self.saved.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// False when it could not be written. A full disk is when clearing matters
    /// most: a reading or a line lost must not stop it.
    fn save(&self, saved: &Saved) -> bool {
        let write = || -> std::io::Result<()> {
            if let Some(parent) = self.file.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let tmp = self.file.with_extension("json.tmp");
            std::fs::write(&tmp, stringify(&json!({ "measures": saved.measures, "auto": saved.auto, "log": saved.log, "quiet": saved.quiet })))?;
            std::fs::rename(&tmp, &self.file)
        };
        write().inspect_err(|error| eprintln!("[disk-space] state not saved: {error}")).is_ok()
    }

    fn read_at(measures: &Map<String, Value>, id: &str) -> i64 {
        measures.get(id).and_then(|m| m["measuredAt"].as_str()).and_then(parse_time).unwrap_or(0)
    }

    fn oldest_first(&self) -> Vec<SpaceEntry> {
        let saved = self.lock();
        let mut entries = self.entries.clone();
        entries.sort_by_key(|e| Self::read_at(&saved.measures, e.id));
        entries
    }

    async fn locate(&self, entry: &SpaceEntry) -> Located {
        let temp = self.host.temp_folders();
        locate(entry, &self.places, &self.tools, &temp).await
    }

    async fn measure(&self, entry: &SpaceEntry) -> Located {
        let found = self.locate(entry).await;
        let mut bytes = (found != Located::Silent).then_some(0u64);
        let mut shown_only = entry.shown_only;
        if let Located::Found { paths, targets, why, .. } = &found {
            if paths.is_empty() {
                bytes = None;
            }
            if targets.is_empty() {
                shown_only = shown_only.or(*why).or(Some("not-recognized"));
            }
            for path in paths {
                bytes = match (bytes, self.sizer.size(path).await) {
                    (Some(total), Some(size)) => Some(total.saturating_add(size)),
                    _ => None,
                };
            }
        }
        let measure = json!({ "bytes": bytes, "present": found != Located::Absent, "shownOnly": shown_only, "measuredAt": iso_time(self.host.now_ms()) });
        let mut saved = self.lock();
        saved.measures.insert(entry.id.to_string(), measure);
        self.save(&saved);
        found
    }

    /// One folder: its tool's lock when it has one, then who uses it, then the
    /// command.
    async fn clear_folder(&self, entry: &SpaceEntry, target: &ClearTarget) -> &'static str {
        let held = if target.cargo_lock {
            let quiet = self.lock().quiet_hours(entry).unwrap_or(0);
            match hold(&target.dir, i64::from(quiet) * HOUR_MS, self.host.now_ms()) {
                Ok(held) => Some(held),
                Err(left) => return left,
            }
        } else {
            None
        };
        let Some(mut machine) = self.host.read_use().await else { return "use-unknown" };
        // The locks are open in this very process.
        if let Some(held) = &held {
            machine.held_paths.retain(|path| !held.files.contains(path));
        }
        if (held.is_none() && is_tool_busy(entry.id, &machine)) || is_held(&target.dir.to_string_lossy(), &machine) {
            return "in-use";
        }
        let argv: Vec<&str> = target.argv.iter().map(String::as_str).collect();
        let options = RunOptions { timeout: Some(CLEAR_TIMEOUT), env: target.env.clone(), low_priority: true };
        match self.tools.run(&argv, options).await.outcome {
            Outcome::Ok => "cleared",
            _ => "command-failed",
        }
    }

    /// The last look before the command: each folder must still be one just
    /// measured. With several folders, also how many ended each way.
    async fn clear_entry(&self, entry: &SpaceEntry, measured: &Located) -> (&'static str, Option<Map<String, Value>>) {
        if !entry.regenerates || entry.command.is_none() || entry.shown_only.is_some() {
            return ("shown-only", None);
        }
        let found = self.locate(entry).await;
        if found == Located::Silent || *measured == Located::Silent {
            return ("tool-silent", None);
        }
        let (Located::Found { targets, refused, .. }, Located::Found { targets: before, .. }) = (&found, measured) else { return ("not-here", None) };
        let mut counts: Vec<(&'static str, u64)> = Vec::new();
        let mut count = |result: &'static str, n: u64| match counts.iter_mut().find(|(r, _)| *r == result) {
            Some((_, total)) => *total += n,
            None => counts.push((result, n)),
        };
        if let Some(refused) = refused.filter(|n| *n > 0) {
            count("shown-only", refused as u64);
        }
        for target in targets {
            let one = if before.iter().any(|t| t.dir == target.dir) { self.clear_folder(entry, target).await } else { "shown-only" };
            count(one, 1);
        }
        let result = OUTCOMES.iter().copied().find(|o| counts.iter().any(|(r, _)| r == o)).unwrap_or("shown-only");
        let folders = refused.map(|_| counts.into_iter().map(|(r, n)| (r.to_string(), Value::from(n))).collect());
        (result, folders)
    }

    fn bytes_of(&self, id: &str) -> Option<u64> {
        self.lock().measures.get(id).and_then(|m| m["bytes"].as_u64())
    }

    async fn clear(&self, entry: &SpaceEntry, by: &str) {
        let measured = self.measure(entry).await;
        let before = self.bytes_of(entry.id);
        let (result, folders) = self.clear_entry(entry, &measured).await;
        // A command that failed halfway may have freed something: only an
        // entry left alone skips the second reading.
        let failed_one = folders.as_ref().is_some_and(|f| f.contains_key("command-failed"));
        let touched = matches!(result, "cleared" | "command-failed") || failed_one;
        if touched {
            self.measure(entry).await;
        }
        let freed = match (touched, before, self.bytes_of(entry.id)) {
            (false, ..) => Some(0),
            (true, Some(before), Some(after)) => Some(before.saturating_sub(after)),
            _ => None,
        };
        let mut line = json!({ "id": entry.id, "at": iso_time(self.host.now_ms()), "by": by, "result": result });
        if let Some(folders) = folders {
            line["folders"] = Value::Object(folders);
        }
        line["freedBytes"] = json!(freed);
        let mut saved = self.lock();
        saved.log.push(line);
        let extra = saved.log.len().saturating_sub(LOG_KEPT);
        saved.log.drain(..extra);
        self.save(&saved);
        let amount = freed.map_or_else(|| "freed not measured".into(), |b| format!("{:.0} MB freed", b as f64 / 1_048_576.0));
        println!("[disk-space] {}: {result}, {amount}", entry.id);
    }

    /// The person's choice for one entry. Turning one on clears it within
    /// minutes, at the next tick, then once a day. A choice that cannot be
    /// written is refused, and one turned off stays off until the restart anyway.
    pub fn set_auto(&self, id: &str, on: bool) -> Choice {
        let Some(entry) = self.entries.iter().find(|e| e.id == id) else { return Choice::Unknown };
        let mut saved = self.lock();
        if on && !saved.can_clear(entry) {
            return Choice::ShownOnly;
        }
        let others: Vec<String> = saved.auto.iter().filter(|x| *x != id).cloned().collect();
        saved.auto = others.clone();
        if on {
            saved.auto.push(id.to_string());
        }
        if self.save(&saved) {
            return Choice::Saved;
        }
        if on {
            saved.auto = others;
        }
        Choice::NotSaved
    }

    /// The hours without use an entry waits for. Refused where the entry has
    /// none, or out of range.
    pub fn set_quiet_hours(&self, id: &str, hours: u32) -> Choice {
        let Some(entry) = self.entries.iter().find(|e| e.id == id) else { return Choice::Unknown };
        if entry.quiet_hours.is_none() || !(1..=MAX_QUIET_HOURS).contains(&hours) {
            return Choice::NoQuietHours;
        }
        let mut saved = self.lock();
        let before = saved.quiet.clone();
        saved.quiet.insert(id.to_string(), Value::from(hours));
        if self.save(&saved) {
            return Choice::Saved;
        }
        saved.quiet = before;
        Choice::NotSaved
    }

    /// The chosen entry cleared longest ago, when a day has passed. One left in
    /// use is asked again an hour later.
    pub async fn auto_next(&self) -> bool {
        let Ok(_busy) = self.busy.try_lock() else { return false };
        let next = {
            let saved = self.lock();
            let due = |id: &str| {
                let Some(last) = saved.last(id) else { return 0 };
                let soon = matches!(last["result"].as_str(), Some("in-use" | "use-unknown" | "used-recently" | "tool-silent"));
                last["at"].as_str().and_then(parse_time).unwrap_or(0) + if soon { RETRY_MS } else { AUTO_EVERY_MS }
            };
            let now = self.host.now_ms();
            self.entries.iter().filter(|e| saved.auto.iter().any(|a| a == e.id) && saved.can_clear(e) && due(e.id) <= now).min_by_key(|e| due(e.id)).copied()
        };
        let Some(next) = next else { return false };
        self.clear(&next, "auto").await;
        true
    }

    /// One reading: the entry read longest ago, among those that are stale. One
    /// with no size is stale sooner.
    pub async fn measure_next(&self) {
        let Ok(_busy) = self.busy.try_lock() else { return };
        let ordered = self.oldest_first();
        let next = {
            let saved = self.lock();
            let now = self.host.now_ms();
            ordered.into_iter().find(|e| {
                let unsized_ = saved.measures.get(e.id).is_some_and(|m| m.get("bytes") == Some(&Value::Null));
                now - Self::read_at(&saved.measures, e.id) >= if unsized_ { RETRY_MS } else { STALE_MS }
            })
        };
        if let Some(next) = next {
            self.measure(&next).await;
        }
    }

    /// Every entry, asked by a person. It does not start twice.
    pub async fn measure_all(&self) {
        let Ok(_busy) = self.busy.try_lock() else { return };
        for entry in self.oldest_first() {
            self.measure(&entry).await;
        }
    }

    pub fn state(&self) -> Value {
        let disk = self.host.volume(&self.places.home);
        let low_below = self.host.low_below_gb();
        let saved = self.lock();
        let entries: Vec<Value> = self
            .entries
            .iter()
            // Only a tool that is not installed leaves the list: one just cleared keeps its switch.
            .filter(|e| saved.measures.get(e.id).map(|m| &m["present"]) != Some(&Value::Bool(false)))
            .map(|e| {
                let m = saved.measures.get(e.id);
                let field = |k: &str| m.map(|m| m[k].clone()).unwrap_or(Value::Null);
                let shown_only = e.shown_only.map(Value::from).unwrap_or_else(|| field("shownOnly"));
                let command = if crate::nodes::jsval::truthy(Some(&shown_only)) { None } else { e.command.map(|c| c.join(" ")) };
                json!({
                    "id": e.id, "label": e.label, "kind": e.kind, "effect": e.effect, "regenerates": e.regenerates,
                    "command": command, "shownOnly": shown_only, "managedBy": e.managed_by,
                    "quietHours": saved.quiet_hours(e), "limit": e.limit,
                    "bytes": field("bytes"), "measuredAt": field("measuredAt"),
                    "auto": saved.auto.iter().any(|a| a == e.id) && saved.can_clear(e),
                    "lastClear": saved.last(e.id),
                })
            })
            .collect();
        let log: Vec<&Value> = saved.log.iter().rev().take(LOG_SHOWN).collect();
        json!({
            "volume": disk.as_ref().map(|d| json!({ "freeBytes": (d.free_gb * 1e9 + 0.5).floor(), "usedPercent": d.pct })),
            "lowBelowBytes": low_below * 1e9,
            "low": disk.as_ref().is_some_and(|d| d.free_gb < low_below),
            "measuring": self.busy.try_lock().is_err(),
            "log": log,
            "entries": entries,
        })
    }
}

impl<T: RunTool + 'static, S: Sizer + 'static, H: DiskHost + 'static> DiskSpaceService<T, S, H> {
    /// "Free now". `Unknown` and `ShownOnly` start nothing; `Busy` asks to try
    /// again. The work runs in its own task.
    pub fn clear_now(self: &Arc<Self>, id: &str) -> Choice {
        let Some(entry) = self.entries.iter().find(|e| e.id == id).copied() else { return Choice::Unknown };
        if !self.lock().can_clear(&entry) {
            return Choice::ShownOnly;
        }
        let Ok(held) = self.busy.clone().try_lock_owned() else { return Choice::Busy };
        let me = self.clone();
        tokio::spawn(async move {
            me.clear(&entry, "person").await;
            drop(held);
        });
        Choice::Started
    }

    /// Every couple of minutes one chosen entry that is due, or else one stale
    /// reading, on the principal machine only. The task stops when the returned
    /// handle is aborted.
    pub fn start(self: Arc<Self>) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut beat = tokio::time::interval(TICK);
            beat.tick().await;
            loop {
                beat.tick().await;
                if self.host.is_primary() != Some(false) && !self.auto_next().await {
                    self.measure_next().await;
                }
            }
        })
    }
}
