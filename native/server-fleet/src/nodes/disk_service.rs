//! Measures the disk entries and tells how much room is left
//! (`services/disk-space-service.ts`). It removes nothing.

use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::api::processes::SpawnOptions;
use crate::nodes::disk_entries::{blocked_here, locate, Places, RunTool, SpaceEntry};
use crate::nodes::jsval::{iso_time, parse_time, stringify};
use crate::ports::nodes::{DiskHost, Runner};

const STALE_MS: i64 = 6 * 60 * 60 * 1000;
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

pub struct DiskSpaceService<T, S, H> {
    file: PathBuf,
    pub entries: Vec<SpaceEntry>,
    places: Places,
    tools: T,
    sizer: S,
    host: H,
    measures: Mutex<Map<String, Value>>,
    /// Held while a reading is under way: two never overlap.
    busy: tokio::sync::Mutex<()>,
}

impl<T: RunTool, S: Sizer, H: DiskHost> DiskSpaceService<T, S, H> {
    pub fn new(data_dir: PathBuf, entries: Vec<SpaceEntry>, places: Places, tools: T, sizer: S, host: H) -> Self {
        let file = data_dir.join("disk-space.json");
        let measures = std::fs::read(&file)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|mut v| v.get_mut("measures").and_then(Value::as_object_mut).map(std::mem::take))
            .unwrap_or_default();
        Self { file, entries, places, tools, sizer, host, measures: Mutex::new(measures), busy: tokio::sync::Mutex::new(()) }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Map<String, Value>> {
        self.measures.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn save(&self, measures: &Map<String, Value>) {
        let write = || -> std::io::Result<()> {
            if let Some(parent) = self.file.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let tmp = self.file.with_extension("json.tmp");
            std::fs::write(&tmp, stringify(&json!({ "measures": measures })))?;
            std::fs::rename(&tmp, &self.file)
        };
        if let Err(error) = write() {
            eprintln!("[disk-space] readings not saved: {error}");
        }
    }

    fn read_at(measures: &Map<String, Value>, id: &str) -> i64 {
        measures.get(id).and_then(|m| m["measuredAt"].as_str()).and_then(parse_time).unwrap_or(0)
    }

    fn oldest_first(&self) -> Vec<SpaceEntry> {
        let measures = self.lock();
        let mut entries = self.entries.clone();
        entries.sort_by_key(|e| Self::read_at(&measures, e.id));
        entries
    }

    async fn measure(&self, entry: &SpaceEntry) {
        let mut bytes = Some(0u64);
        let temp = self.host.temp_folders();
        let paths = locate(entry, &self.places, &self.tools, &temp).await;
        let shown_only = entry.shown_only.or_else(|| blocked_here(entry, &paths));
        for path in &paths {
            bytes = match (bytes, self.sizer.size(path).await) {
                (Some(total), Some(size)) => Some(total.saturating_add(size)),
                _ => None,
            };
        }
        let mut measures = self.lock();
        measures.insert(
            entry.id.to_string(),
            json!({ "bytes": bytes, "present": !paths.is_empty(), "shownOnly": shown_only, "measuredAt": iso_time(self.host.now_ms()) }),
        );
        self.save(&measures);
    }

    /// One reading: the entry read longest ago, when it is stale.
    pub async fn measure_next(&self) {
        let Ok(_busy) = self.busy.try_lock() else { return };
        let Some(next) = self.oldest_first().into_iter().next() else { return };
        if self.host.now_ms() - Self::read_at(&self.lock(), next.id) < STALE_MS {
            return;
        }
        self.measure(&next).await;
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
        let measures = self.lock();
        let entries: Vec<Value> = self
            .entries
            .iter()
            .filter(|e| measures.get(e.id).map(|m| &m["present"]) != Some(&Value::Bool(false)))
            .map(|e| {
                let m = measures.get(e.id);
                let field = |k: &str| m.map(|m| m[k].clone()).unwrap_or(Value::Null);
                let shown_only = e.shown_only.map(Value::from).unwrap_or_else(|| field("shownOnly"));
                let command = if crate::nodes::jsval::truthy(Some(&shown_only)) { None } else { e.command.map(|c| c.join(" ")) };
                json!({
                    "id": e.id, "label": e.label, "kind": e.kind, "effect": e.effect, "regenerates": e.regenerates,
                    "command": command, "shownOnly": shown_only, "managedBy": e.managed_by,
                    "bytes": field("bytes"), "measuredAt": field("measuredAt"),
                })
            })
            .collect();
        json!({
            "volume": disk.as_ref().map(|d| json!({ "freeBytes": (d.free_gb * 1e9 + 0.5).floor(), "usedPercent": d.pct })),
            "lowBelowBytes": low_below * 1e9,
            "low": disk.as_ref().is_some_and(|d| d.free_gb < low_below),
            "measuring": self.busy.try_lock().is_err(),
            "entries": entries,
        })
    }
}

impl<T: RunTool + 'static, S: Sizer + 'static, H: DiskHost + 'static> DiskSpaceService<T, S, H> {
    /// One stale entry every couple of minutes, on the principal machine only.
    /// The task stops when the returned handle is aborted.
    pub fn start(self: Arc<Self>) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut beat = tokio::time::interval(TICK);
            beat.tick().await;
            loop {
                beat.tick().await;
                if self.host.is_primary() != Some(false) {
                    self.measure_next().await;
                }
            }
        })
    }
}
