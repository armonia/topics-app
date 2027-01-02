//! `server/usage/store.ts`: the day files and the running summary under
//! `<base>/data/usage`. One writer: the process that owns the store.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde_json::{json, Map, Value};

use super::js::{self, num};

pub const ORPHAN_TMP_AGE_MS: f64 = 60_000.0;

/// A temp file is orphaned when it is ours, or provably old.
pub fn is_orphan_tmp(name: &str, my_pid: u32, now: f64) -> bool {
    let Some(marker) = name.find(".tmp.") else { return false };
    let mut parts = name[marker + 5..].split('.');
    let digits = |s: Option<&str>| s.filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())).and_then(|s| s.parse::<f64>().ok());
    let pid = digits(parts.next());
    let stamp = digits(parts.next());
    if pid == Some(f64::from(my_pid)) {
        return true;
    }
    stamp.is_some_and(|stamp| now - stamp >= ORPHAN_TMP_AGE_MS)
}

/// `writeFileAtomic` of `scripts/lib/state/atomic-write.ts`.
pub(crate) fn write_atomic(path: &Path, data: &str) -> std::io::Result<()> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let tmp = PathBuf::from(format!(
        "{}.tmp.{}.{}.{}",
        path.display(),
        std::process::id(),
        js::now_ms(),
        SEQ.fetch_add(1, Ordering::Relaxed) + 1
    ));
    let written = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .and_then(|mut file| file.write_all(data.as_bytes()))
        .and_then(|()| std::fs::rename(&tmp, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

/// `JSON.stringify(value, null, 2)`.
fn pretty(value: &Value, depth: usize, out: &mut String) {
    let pad = |out: &mut String, depth: usize| {
        out.push('\n');
        out.extend(std::iter::repeat_n(' ', depth * 2));
    };
    match value {
        Value::Array(items) if !items.is_empty() => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                pad(out, depth + 1);
                pretty(item, depth + 1, out);
            }
            pad(out, depth);
            out.push(']');
        }
        Value::Object(map) if !map.is_empty() => {
            let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by_key(|(k, _)| index(k).map_or((1, 0), |n| (0, n)));
            out.push('{');
            for (i, (key, item)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                pad(out, depth + 1);
                out.push_str(&Value::from(key.as_str()).to_string());
                out.push_str(": ");
                pretty(item, depth + 1, out);
            }
            pad(out, depth);
            out.push('}');
        }
        other => out.push_str(&topics_server_core::js::stringify(other)),
    }
}

/// What JavaScript adds: a missing field is NaN (written `null`), `null` is 0.
fn addend(v: Option<&Value>) -> f64 {
    v.map_or(f64::NAN, js::to_number)
}

fn add(target: &mut Value, key: &str, amount: f64) {
    if let Some(map) = target.as_object_mut() {
        let sum = addend(map.get(key)) + amount;
        map.insert(key.to_string(), num(sum));
    }
}

fn empty_summary() -> Value {
    json!({ "daily": {}, "byModel": {}, "byTopic": {}, "totalCostUsd": 0, "totalTokens": 0, "totalRequests": 0 })
}

/// The empty line of a day, a model or a topic.
fn bucket(label: &str, name: &str) -> Value {
    let mut map = Map::new();
    map.insert(label.into(), name.into());
    for key in ["totalTokens", "inputTokens", "outputTokens", "costUsd", "requestCount"] {
        map.insert(key.into(), 0.into());
    }
    Value::Object(map)
}

fn text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => topics_server_core::js::stringify(other),
    }
}

fn add_record(line: &mut Value, record: &Value) {
    for (key, field) in [("totalTokens", "totalTokens"), ("inputTokens", "inputTokens"), ("outputTokens", "outputTokens"), ("costUsd", "costUsd")] {
        add(line, key, addend(record.get(field)));
    }
}

/// Adds `record` to the model, topic and total lines of the summary.
fn add_to_groups(summary: &mut Value, record: &Value) -> Result<(), String> {
    let model = record.get("model").map_or_else(|| "undefined".into(), text);
    let topic = record.get("topicId").filter(|t| js::truthy(t)).map_or_else(|| "unknown".into(), text);
    for (group, label, name) in [("byModel", "model", model), ("byTopic", "topicId", topic)] {
        let map = summary[group].as_object_mut().ok_or("usage summary has no groups")?;
        let line = map.entry(name.clone()).or_insert_with(|| bucket(label, &name));
        add_record(line, record);
        add(line, "requestCount", 1.0);
    }
    add(summary, "totalCostUsd", addend(record.get("costUsd")));
    add(summary, "totalTokens", addend(record.get("totalTokens")));
    add(summary, "totalRequests", 1.0);
    Ok(())
}

pub struct UsageStore {
    dir: PathBuf,
    /// One append at a time (Bun's write queue).
    queue: Mutex<()>,
}

impl UsageStore {
    /// Creates the folder and removes the temp files of dead writers.
    pub fn new(base_dir: &Path) -> std::io::Result<Self> {
        let dir = base_dir.join("data").join("usage");
        std::fs::create_dir_all(&dir)?;
        let now = js::now_ms();
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_orphan_tmp(&name, std::process::id(), now) && std::fs::remove_file(entry.path()).is_ok() {
                eprintln!("[usage] Cleaned up orphaned tmp file: {name}");
            }
        }
        Ok(Self { dir, queue: Mutex::new(()) })
    }

    fn day_file(&self, date: &str) -> PathBuf {
        self.dir.join(format!("{date}.json"))
    }

    fn summary_file(&self) -> PathBuf {
        self.dir.join("summary.json")
    }

    fn save(path: &Path, value: &Value) -> Result<(), String> {
        let mut out = String::new();
        pretty(value, 0, &mut out);
        write_atomic(path, &out).map_err(|e| e.to_string())
    }

    fn load_day(&self, date: &str) -> Value {
        let path = self.day_file(date);
        let Ok(raw) = std::fs::read(&path) else { return Value::Array(Vec::new()) };
        js::parse_json(&String::from_utf8_lossy(&raw)).unwrap_or_else(|| {
            eprintln!("[usage] Corrupted usage file {}; treating as empty: that day's records are lost", path.display());
            Value::Array(Vec::new())
        })
    }

    fn load_summary(&self) -> Value {
        std::fs::read(self.summary_file())
            .ok()
            .and_then(|raw| js::parse_json(&String::from_utf8_lossy(&raw)))
            .unwrap_or_else(empty_summary)
    }

    /// Appends a record (as Bun's `UsageRecord`) to today's file and the summary.
    pub fn append(&self, record: &Value) -> Result<(), String> {
        let _turn = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        let today = js::iso(js::now_ms())[..10].to_string();
        let mut records = self.load_day(&today);
        records.as_array_mut().ok_or("the day file does not hold a list")?.push(record.clone());
        Self::save(&self.day_file(&today), &records)?;

        let mut summary = self.load_summary();
        let stamp = record.get("timestamp").map_or(f64::NAN, js::to_number);
        if !(stamp.is_finite() && stamp.abs() <= 8.64e15) {
            return Err("Invalid Date".into());
        }
        let date = js::iso(stamp)[..10].to_string();
        let daily = summary["daily"].as_object_mut().ok_or("usage summary has no days")?;
        let line = daily.entry(date.clone()).or_insert_with(|| bucket("date", &date));
        add_record(line, record);
        add(line, "requestCount", 1.0);
        add_to_groups(&mut summary, record)?;
        Self::save(&self.summary_file(), &summary)
    }

    /// The summary recomputed from every day file.
    pub fn rebuild_summary(&self) -> Result<Value, String> {
        let _turn = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        let mut summary = empty_summary();
        'files: for entry in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".json") || name == "summary.json" || name.contains(".tmp.") {
                continue;
            }
            let date = name.replacen(".json", "", 1);
            let records = self.load_day(&date);
            let Some(records) = records.as_array() else { break };
            if records.is_empty() {
                continue;
            }
            let mut day = bucket("date", &date);
            day["requestCount"] = records.len().into();
            for record in records {
                if record.is_null() {
                    break 'files;
                }
                add_record(&mut day, record);
                add_to_groups(&mut summary, record)?;
            }
            summary["daily"][&date] = day;
        }
        Self::save(&self.summary_file(), &summary)?;
        Ok(summary)
    }
}
